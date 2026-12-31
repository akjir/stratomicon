// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure safe-DOM layout builders for the three built-in declarative view types
 * (`table`, `list`, and `board`) plus pagination controls, composed with `stratomicon-ui`.
 */

import { STRATOMICON_UI } from "../stratomicon-ui/index.js";
import { isInnerInteractiveNode } from "./controller_helpers.js";
import {
    extractHitNavigationTarget,
    extractViewHitFieldValue,
    resolveColumnSortClause,
} from "./query.js";
import { renderDeclarativeFieldValue, resolveBadgeTone } from "./renderers.js";

const FALLBACK_BOARD_GROUP_KEY = "__uncategorized__";
const FALLBACK_BOARD_GROUP_LABEL = "Uncategorized";

/**
 * @typedef {{
 *   activeSort: QuerySort | null,
 *   mutatingEntityIds: Set<string>,
 *   onFieldAction: (hit: QueryResultItem, action: DeclarativeViewActionSpec) => void,
 *   onMoveCardToGroup?: (item: QueryResultItem, targetGroupValue: string) => void,
 *   onNextPage: () => void,
 *   onOpenEntity: (entityId: string, blockId: string | null, openOptions?: { newWindow?: boolean }) => void,
 *   onPreviousPage: () => void,
 *   onToggleSort: (column: DeclarativeViewColumnSpec) => void,
 * }} DeclarativeLayoutCallbacks
 */

/**
 * Renders the grouped `board` layout with configured column ordering, dynamic value columns,
 * and an automatic `Uncategorized` fallback column for missing values.
 * @param {Document} documentObject DOM document factory.
 * @param {DeclarativeViewSpec} viewSpec Declarative view specification.
 * @param {Array<QueryResultItem>} items Filtered query result items.
 * @param {DeclarativeLayoutCallbacks} callbacks Interaction callbacks and state.
 * @returns {HTMLDivElement}
 */
export function renderBoardLayout(documentObject, viewSpec, items, callbacks) {
    const board = documentObject.createElement("div");
    board.className = "dview-board";
    board.setAttribute("data-view-type", "board");
    board.setAttribute("role", "region");
    board.setAttribute("aria-label", viewSpec.title);

    const groupField = typeof viewSpec.groupBy === "string" ? viewSpec.groupBy : "";
    const columns = groupItemsForBoard(items, groupField, viewSpec.groupOrder ?? []);
    const fieldActions = collectSetFieldActions(viewSpec);
    const displayColumns = Array.isArray(viewSpec.columns) ? viewSpec.columns : [];
    const primaryColumn =
        displayColumns.find((col) => col.field === "title") ?? displayColumns[0] ?? null;
    const detailColumns = displayColumns.filter(
        (col) => col !== primaryColumn && col.field !== groupField
    );

    for (const columnGroup of columns) {
        const section = documentObject.createElement("section");
        section.className = "dview-board-column";
        section.setAttribute("data-group-value", columnGroup.key);

        const header = documentObject.createElement("header");
        header.className = "dview-board-column-header";
        const heading = documentObject.createElement("h3");
        heading.className = "dview-board-column-title";
        heading.textContent = columnGroup.label;
        const countBadge = STRATOMICON_UI.components.createBadge(documentObject, {
            label: String(columnGroup.items.length),
            tone: columnGroup.isFallback ? "neutral" : resolveBadgeTone(columnGroup.label),
        });
        header.append(heading, countBadge);

        const cardsContainer = documentObject.createElement("div");
        cardsContainer.className = "dview-board-cards";
        if (columnGroup.items.length === 0) {
            const emptyHint = documentObject.createElement("p");
            emptyHint.className = "dview-board-column-empty";
            emptyHint.textContent = "No items";
            cardsContainer.appendChild(emptyHint);
        } else {
            for (const item of columnGroup.items) {
                cardsContainer.appendChild(
                    buildBoardCard(
                        documentObject,
                        item,
                        columnGroup.key,
                        primaryColumn,
                        detailColumns,
                        fieldActions,
                        callbacks
                    )
                );
            }
        }
        section.append(header, cardsContainer);
        board.appendChild(section);
    }

    return board;
}

/**
 * Renders the compact vertical `list` layout using `STRATOMICON_UI.components.createListRow`.
 * @param {Document} documentObject DOM document factory.
 * @param {DeclarativeViewSpec} viewSpec Declarative view specification.
 * @param {Array<QueryResultItem>} items Filtered query result items.
 * @param {DeclarativeLayoutCallbacks} callbacks Interaction callbacks and state.
 * @returns {HTMLDivElement}
 */
export function renderListLayout(documentObject, viewSpec, items, callbacks) {
    const list = documentObject.createElement("div");
    list.className = "dview-list";
    list.setAttribute("data-view-type", "list");
    list.setAttribute("role", "list");

    const columns = Array.isArray(viewSpec.columns) ? viewSpec.columns : [];
    const primaryColumn = columns.find((col) => col.field === "title") ?? columns[0] ?? null;
    const secondaryColumns = columns.filter((col) => col !== primaryColumn);
    const fieldActions = collectSetFieldActions(viewSpec);
    /** @type {Map<HTMLElement, { blockId: string | null, entityId: string }>} */
    const rowTargets = new Map();
    let hasFocusedTabStop = false;

    for (const item of items) {
        const target = extractHitNavigationTarget(item);
        const titleText = resolvePrimaryTitleText(item, primaryColumn);
        const metaRow = documentObject.createElement("div");
        metaRow.className = "dview-list-meta";
        for (const column of secondaryColumns) {
            const extracted = extractViewHitFieldValue(
                item,
                column.field,
                column.blockDirective ?? null
            );
            if (extracted.rawValues.length === 0) {
                continue;
            }
            const fieldWrap = documentObject.createElement("span");
            fieldWrap.className = "dview-list-meta-item";
            fieldWrap.setAttribute(
                "data-field",
                column.blockDirective ? `${column.blockDirective}.${column.field}` : column.field
            );
            fieldWrap.appendChild(
                renderDeclarativeFieldValue(documentObject, extracted, column.renderer, {
                    onOpenEntity: callbacks.onOpenEntity,
                })
            );
            metaRow.appendChild(fieldWrap);
        }

        const actionsNode = buildFieldActionGroup(documentObject, item, fieldActions, callbacks);
        /** @type {Array<HTMLElement>} */
        const trailingNodes = [];
        if (metaRow.childNodes.length > 0) {
            trailingNodes.push(metaRow);
        }
        if (actionsNode !== null) {
            trailingNodes.push(actionsNode);
        }
        const row = STRATOMICON_UI.components.createListRow(documentObject, {
            className: "dview-list-row",
            onClick: target
                ? (event) =>
                      callbacks.onOpenEntity(target.entityId, target.blockId, {
                          newWindow: Boolean(event?.ctrlKey || event?.metaKey),
                      })
                : undefined,
            title: titleText,
            trailing: trailingNodes.length > 0 ? trailingNodes : null,
        });
        row.setAttribute("role", "listitem");
        if (target !== null) {
            row.tabIndex = hasFocusedTabStop ? -1 : 0;
            hasFocusedTabStop = true;
            row.setAttribute("data-entity-id", target.entityId);
            rowTargets.set(row, target);
            row.addEventListener("keydown", (event) => {
                if (event.target === row && event.key === "Enter") {
                    event.preventDefault();
                    callbacks.onOpenEntity(target.entityId, target.blockId, {
                        newWindow: Boolean(event.ctrlKey || event.metaKey),
                    });
                }
            });
        }
        list.appendChild(row);
    }

    attachKeyboardRowNavigation(list, rowTargets, callbacks);
    return list;
}

/**
 * Renders pagination summary and Previous/Next controls backed by Step 14 QueryResult metadata.
 * @param {Document} documentObject DOM document factory.
 * @param {QueryResult} result Latest Step 14 query result snapshot.
 * @param {boolean} canGoPrevious True when a previous page exists.
 * @param {boolean} disabled True while a refresh request is in flight.
 * @param {DeclarativeLayoutCallbacks} callbacks Interaction callbacks.
 * @returns {HTMLDivElement}
 */
export function renderPaginationBar(documentObject, result, canGoPrevious, disabled, callbacks) {
    const bar = documentObject.createElement("div");
    bar.className = "dview-pagination";
    bar.setAttribute("data-role", "dview-pagination");

    const count = Array.isArray(result.items) ? result.items.length : 0;
    const total = Number.isFinite(result.totalCount) ? result.totalCount : count;
    const offset = Number.isFinite(result.offset) ? result.offset : 0;
    const start = count === 0 ? 0 : offset + 1;
    const end = offset + count;

    const summary = documentObject.createElement("span");
    summary.className = "dview-pagination-summary skit-tabular";
    summary.textContent =
        count === 0 ? `0 of ${total} items` : `Showing ${start} to ${end} of ${total}`;

    const controls = documentObject.createElement("div");
    controls.className = "dview-pagination-controls";

    const prevButton = STRATOMICON_UI.components.createButton(documentObject, {
        disabled: disabled || !canGoPrevious,
        label: "Previous",
        onClick: () => callbacks.onPreviousPage(),
        size: "xs",
        variant: "ghost",
    });
    prevButton.setAttribute("data-action", "dview-prev-page");

    const nextButton = STRATOMICON_UI.components.createButton(documentObject, {
        disabled: disabled || !result.hasMore,
        label: "Next",
        onClick: () => callbacks.onNextPage(),
        size: "xs",
        variant: "ghost",
    });
    nextButton.setAttribute("data-action", "dview-next-page");

    controls.append(prevButton, nextButton);
    bar.append(summary, controls);
    return bar;
}

/**
 * Renders the sortable `table` layout with typed cell renderers and clickable rows.
 * @param {Document} documentObject DOM document factory.
 * @param {DeclarativeViewSpec} viewSpec Declarative view specification.
 * @param {Array<QueryResultItem>} items Filtered query result items.
 * @param {DeclarativeLayoutCallbacks} callbacks Interaction callbacks and state.
 * @returns {HTMLDivElement}
 */
export function renderTableLayout(documentObject, viewSpec, items, callbacks) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "dview-table-wrap";
    wrapper.setAttribute("data-view-type", "table");

    const table = documentObject.createElement("table");
    table.className = "dview-table";

    const columns = Array.isArray(viewSpec.columns) ? viewSpec.columns : [];
    const fieldActions = collectSetFieldActions(viewSpec);

    const thead = documentObject.createElement("thead");
    const headerRow = documentObject.createElement("tr");
    for (const column of columns) {
        headerRow.appendChild(buildTableHeaderCell(documentObject, column, callbacks));
    }
    if (fieldActions.length > 0) {
        const actionsTh = documentObject.createElement("th");
        actionsTh.scope = "col";
        actionsTh.className = "dview-th dview-th-actions";
        actionsTh.textContent = "Actions";
        headerRow.appendChild(actionsTh);
    }
    thead.appendChild(headerRow);

    const tbody = documentObject.createElement("tbody");
    /** @type {Map<HTMLElement, { blockId: string | null, entityId: string }>} */
    const rowTargets = new Map();
    let hasFocusedTabStop = false;
    for (const item of items) {
        const { row, target } = buildTableBodyRow(
            documentObject,
            item,
            columns,
            fieldActions,
            callbacks,
            !hasFocusedTabStop
        );
        if (target !== null) {
            hasFocusedTabStop = true;
            rowTargets.set(row, target);
        }
        tbody.appendChild(row);
    }

    table.append(thead, tbody);
    wrapper.appendChild(table);
    attachKeyboardRowNavigation(wrapper, rowTargets, callbacks);
    return wrapper;
}

/**
 * Attaches roving-tabindex keyboard navigation (`ArrowDown`, `ArrowUp`, `Home`, `End`, `Enter`)
 * across clickable `[data-entity-id]` rows inside a table or list container.
 * @param {HTMLElement} container Enclosing table wrapper or list element.
 * @param {Map<HTMLElement, { blockId: string | null, entityId: string }>} rowTargets Navigation targets keyed by row element.
 * @param {DeclarativeLayoutCallbacks} callbacks Interaction callbacks.
 */
function attachKeyboardRowNavigation(container, rowTargets, callbacks) {
    const rows = [...rowTargets.keys()];
    if (rows.length === 0) {
        return;
    }
    const syncRovingTabIndex = (focusedIndex) => {
        for (let index = 0; index < rows.length; index += 1) {
            rows[index].tabIndex = index === focusedIndex ? 0 : -1;
        }
    };

    container.addEventListener("focusin", (event) => {
        const targetElement = /** @type {HTMLElement | null} */ (event.target ?? null);
        const matchedRow = findOwningRow(targetElement, rowTargets, container);
        const matchedIndex = matchedRow ? rows.indexOf(matchedRow) : -1;
        if (matchedIndex >= 0) {
            syncRovingTabIndex(matchedIndex);
        }
    });

    container.addEventListener("keydown", (event) => {
        if (event.defaultPrevented) {
            return;
        }
        const rawTarget = /** @type {HTMLElement | null} */ (event.target ?? null);
        const activeElement = /** @type {HTMLElement | null} */ (
            container.ownerDocument?.activeElement ?? null
        );
        const rawTargetRow = findOwningRow(rawTarget, rowTargets, container);
        const effectiveTarget = rawTargetRow ? rawTarget : activeElement;
        const currentRow = rawTargetRow ?? findOwningRow(activeElement, rowTargets, container);
        if (isEditableFormTag(rawTarget) || isEditableFormTag(effectiveTarget)) {
            return;
        }
        if (event.key === "Enter") {
            if (currentRow && !isInnerInteractiveNode(effectiveTarget, currentRow)) {
                const target = rowTargets.get(currentRow) ?? null;
                if (target !== null) {
                    event.preventDefault();
                    callbacks.onOpenEntity(target.entityId, target.blockId, {
                        newWindow: Boolean(event.ctrlKey || event.metaKey),
                    });
                }
            }
            return;
        }
        const currentIndex = currentRow ? rows.indexOf(currentRow) : -1;
        let nextIndex = -1;
        if (event.key === "ArrowDown") {
            nextIndex = currentIndex < 0 ? 0 : Math.min(rows.length - 1, currentIndex + 1);
        } else if (event.key === "ArrowUp") {
            nextIndex = currentIndex < 0 ? rows.length - 1 : Math.max(0, currentIndex - 1);
        } else if (event.key === "Home") {
            nextIndex = 0;
        } else if (event.key === "End") {
            nextIndex = rows.length - 1;
        }
        if (nextIndex < 0) {
            return;
        }
        event.preventDefault();
        syncRovingTabIndex(nextIndex);
        rows[nextIndex]?.focus?.();
    });
}

/**
 * Builds one board card displaying item title, metadata fields, and optional OCC field buttons.
 * @param {Document} documentObject DOM document factory.
 * @param {QueryResultItem} item Query hit item.
 * @param {string} groupKey Owning board column group key.
 * @param {DeclarativeViewColumnSpec | null} primaryColumn Pre-resolved primary title column.
 * @param {Array<DeclarativeViewColumnSpec>} detailColumns Pre-resolved detail metadata columns.
 * @param {Array<DeclarativeViewActionSpec>} fieldActions Allowlisted `set_entity_field` actions.
 * @param {DeclarativeLayoutCallbacks} callbacks Interaction callbacks.
 * @returns {HTMLElement}
 */
function buildBoardCard(
    documentObject,
    item,
    groupKey,
    primaryColumn,
    detailColumns,
    fieldActions,
    callbacks
) {
    const target = extractHitNavigationTarget(item);
    const titleText = resolvePrimaryTitleText(item, primaryColumn);

    const card = STRATOMICON_UI.components.createCard(documentObject, {
        className: "dview-board-card",
        interactive: target !== null,
        padding: "sm",
    });
    card.setAttribute("data-group-key", groupKey);
    if (target !== null) {
        card.tabIndex = 0;
        card.setAttribute("data-entity-id", target.entityId);
        if (item.kind === "entity" && callbacks.mutatingEntityIds.has(item.id)) {
            card.setAttribute("data-mutating", "true");
        }
        if (typeof callbacks.onMoveCardToGroup === "function" && item.kind === "entity") {
            card.setAttribute("data-draggable-card", "true");
        }
        card.addEventListener("click", (event) => {
            if (isInnerInteractiveNode(event.target, card)) {
                return;
            }
            callbacks.onOpenEntity(target.entityId, target.blockId, {
                newWindow: Boolean(event.ctrlKey || event.metaKey),
            });
        });
        card.addEventListener("keydown", (event) => {
            if (event.target === card && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
                callbacks.onOpenEntity(target.entityId, target.blockId, {
                    newWindow: Boolean(event.ctrlKey || event.metaKey),
                });
            }
        });
    }

    const titleEl = documentObject.createElement("div");
    titleEl.className = "dview-board-card-title";
    titleEl.textContent = titleText;
    card.appendChild(titleEl);

    if (detailColumns.length > 0) {
        const meta = documentObject.createElement("div");
        meta.className = "dview-board-card-fields";
        for (const column of detailColumns) {
            const extracted = extractViewHitFieldValue(
                item,
                column.field,
                column.blockDirective ?? null
            );
            if (extracted.rawValues.length === 0) {
                continue;
            }
            const fieldRow = documentObject.createElement("div");
            fieldRow.className = "dview-board-card-field";
            fieldRow.setAttribute(
                "data-field",
                column.blockDirective ? `${column.blockDirective}.${column.field}` : column.field
            );
            const labelEl = documentObject.createElement("span");
            labelEl.className = "dview-board-card-field-label";
            labelEl.textContent = column.label;
            fieldRow.append(
                labelEl,
                renderDeclarativeFieldValue(documentObject, extracted, column.renderer, {
                    onOpenEntity: callbacks.onOpenEntity,
                })
            );
            meta.appendChild(fieldRow);
        }
        if (meta.childNodes.length > 0) {
            card.appendChild(meta);
        }
    }

    const actionsNode = buildFieldActionGroup(documentObject, item, fieldActions, callbacks);
    if (actionsNode !== null) {
        card.appendChild(actionsNode);
    }
    return card;
}

/**
 * Builds action buttons for `set_entity_field` actions targeting an `EntityQueryHit`.
 * @param {Document} documentObject DOM document factory.
 * @param {QueryResultItem} item Query hit item.
 * @param {Array<DeclarativeViewActionSpec>} fieldActions Allowlisted `set_entity_field` actions.
 * @param {DeclarativeLayoutCallbacks} callbacks Interaction callbacks.
 * @returns {HTMLDivElement | null}
 */
function buildFieldActionGroup(documentObject, item, fieldActions, callbacks) {
    if (fieldActions.length === 0 || item.kind !== "entity") {
        return null;
    }
    const group = documentObject.createElement("div");
    group.className = "dview-row-actions";
    const isMutating = callbacks.mutatingEntityIds.has(item.id);

    for (const action of fieldActions) {
        const currentValue = action.field ? extractViewHitFieldValue(item, action.field).firstValue : null;
        const alreadySet =
            action.value !== null &&
            action.value !== undefined &&
            currentValue === action.value.value;
        const button = STRATOMICON_UI.components.createButton(documentObject, {
            disabled: isMutating || alreadySet,
            label: action.label,
            onClick: (event) => {
                event.stopPropagation();
                callbacks.onFieldAction(item, action);
            },
            size: "xs",
            variant: "ghost",
        });
        button.setAttribute("data-action", "dview-set-field");
        if (typeof action.field === "string") {
            button.setAttribute("data-field", action.field);
        }
        group.appendChild(button);
    }
    return group;
}

/**
 * Builds one clickable table body row with typed cell renderers and optional action buttons.
 * @param {Document} documentObject DOM document factory.
 * @param {QueryResultItem} item Query hit item.
 * @param {Array<DeclarativeViewColumnSpec>} columns Declared table columns.
 * @param {Array<DeclarativeViewActionSpec>} fieldActions Allowlisted `set_entity_field` actions.
 * @param {DeclarativeLayoutCallbacks} callbacks Interaction callbacks.
 * @param {boolean} isInitialTabStop True when this row owns the initial `tabIndex = 0`.
 * @returns {{ row: HTMLTableRowElement, target: { blockId: string | null, entityId: string } | null }}
 */
function buildTableBodyRow(
    documentObject,
    item,
    columns,
    fieldActions,
    callbacks,
    isInitialTabStop
) {
    const tr = documentObject.createElement("tr");
    tr.className = "dview-table-row";
    const target = extractHitNavigationTarget(item);
    if (target !== null) {
        tr.tabIndex = isInitialTabStop ? 0 : -1;
        tr.setAttribute("data-entity-id", target.entityId);
        tr.addEventListener("click", (event) => {
            if (isInnerInteractiveNode(event.target, tr)) {
                return;
            }
            callbacks.onOpenEntity(target.entityId, target.blockId, {
                newWindow: Boolean(event.ctrlKey || event.metaKey),
            });
        });
        tr.addEventListener("keydown", (event) => {
            if (event.target === tr && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
                callbacks.onOpenEntity(target.entityId, target.blockId, {
                    newWindow: Boolean(event.ctrlKey || event.metaKey),
                });
            }
        });
    }

    for (const column of columns) {
        const td = documentObject.createElement("td");
        td.className = "dview-td";
        td.setAttribute(
            "data-field",
            column.blockDirective ? `${column.blockDirective}.${column.field}` : column.field
        );
        const extracted = extractViewHitFieldValue(
            item,
            column.field,
            column.blockDirective ?? null
        );
        td.appendChild(
            renderDeclarativeFieldValue(documentObject, extracted, column.renderer, {
                onOpenEntity: callbacks.onOpenEntity,
            })
        );
        tr.appendChild(td);
    }

    if (fieldActions.length > 0) {
        const td = documentObject.createElement("td");
        td.className = "dview-td dview-td-actions";
        const group = buildFieldActionGroup(documentObject, item, fieldActions, callbacks);
        if (group !== null) {
            td.appendChild(group);
        }
        tr.appendChild(td);
    }
    return { row: tr, target };
}

/**
 * Builds one `<th>` header cell with optional sort button and ARIA sort indicator.
 * @param {Document} documentObject DOM document factory.
 * @param {DeclarativeViewColumnSpec} column Column specification.
 * @param {DeclarativeLayoutCallbacks} callbacks Interaction callbacks and active sort state.
 * @returns {HTMLTableCellElement}
 */
function buildTableHeaderCell(documentObject, column, callbacks) {
    const th = documentObject.createElement("th");
    th.scope = "col";
    th.className = "dview-th";
    const columnKey = column.blockDirective
        ? `${column.blockDirective}.${column.field}`
        : column.field;
    th.setAttribute("data-field", columnKey);

    const candidateSort = resolveColumnSortClause(column, "asc");
    if (candidateSort === null) {
        th.textContent = column.label;
        return th;
    }

    const active = callbacks.activeSort;
    const isSorted =
        active !== null &&
        active.by === candidateSort.by &&
        (candidateSort.by !== "field" ||
            (active.field === candidateSort.field &&
                (active.blockDirective ?? null) === (candidateSort.blockDirective ?? null)));
    const ariaSort = isSorted
        ? active.direction === "desc"
            ? "descending"
            : "ascending"
        : "none";
    th.setAttribute("aria-sort", ariaSort);

    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "dview-sort-button";
    button.setAttribute("data-action", "dview-sort");
    button.setAttribute("data-sort-field", columnKey);

    const labelSpan = documentObject.createElement("span");
    labelSpan.textContent = column.label;
    button.appendChild(labelSpan);

    if (isSorted) {
        const indicator = documentObject.createElement("span");
        indicator.className = "dview-sort-indicator";
        indicator.setAttribute("aria-hidden", "true");
        indicator.textContent = active.direction === "desc" ? "▼" : "▲";
        button.appendChild(indicator);
    }

    button.addEventListener("click", () => callbacks.onToggleSort(column));
    th.appendChild(button);
    return th;
}

/**
 * Returns all allowlisted `set_entity_field` actions declared on `viewSpec`.
 * @param {DeclarativeViewSpec} viewSpec View specification.
 * @returns {Array<DeclarativeViewActionSpec>}
 */
function collectSetFieldActions(viewSpec) {
    const actions = Array.isArray(viewSpec?.actions) ? viewSpec.actions : [];
    return actions.filter((action) => action?.kind === "set_entity_field");
}

/**
 * Walks ancestors from `node` up to `container` and returns the registered row element in `rowTargets`.
 * @param {Node | null} node Starting event target or active element.
 * @param {Map<HTMLElement, { blockId: string | null, entityId: string }>} rowTargets Registered navigation rows.
 * @param {HTMLElement} container Enclosing list or table wrapper.
 * @returns {HTMLElement | null}
 */
function findOwningRow(node, rowTargets, container) {
    let current = node;
    while (current && current !== container) {
        if (rowTargets.has(/** @type {HTMLElement} */ (current))) {
            return /** @type {HTMLElement} */ (current);
        }
        current = current.parentNode;
    }
    return null;
}

/**
 * Groups items into ordered board columns honoring `groupOrder`, dynamic extra values, and fallback.
 * @param {Array<QueryResultItem>} items Query result items.
 * @param {string} groupField Grouping field name.
 * @param {Array<string>} groupOrder Optional explicit ordered group values.
 * @returns {Array<{ isFallback: boolean, items: Array<QueryResultItem>, key: string, label: string }>}
 */
function groupItemsForBoard(items, groupField, groupOrder) {
    /** @type {Map<string, Array<QueryResultItem>>} */
    const buckets = new Map();
    for (const configured of groupOrder) {
        if (typeof configured === "string" && configured.length > 0 && !buckets.has(configured)) {
            buckets.set(configured, []);
        }
    }
    /** @type {Array<QueryResultItem>} */
    const uncategorized = [];
    /** @type {Array<string>} */
    const discoveredExtras = [];

    for (const item of items) {
        const raw = groupField.length > 0 ? extractViewHitFieldValue(item, groupField).firstValue : null;
        const key = typeof raw === "string" ? raw.trim() : "";
        if (key.length === 0) {
            uncategorized.push(item);
            continue;
        }
        let bucket = buckets.get(key);
        if (!bucket) {
            bucket = [];
            buckets.set(key, bucket);
            discoveredExtras.push(key);
        }
        bucket.push(item);
    }

    discoveredExtras.sort((left, right) => left.localeCompare(right));
    /** @type {Array<{ isFallback: boolean, items: Array<QueryResultItem>, key: string, label: string }>} */
    const orderedColumns = [];
    for (const configured of groupOrder) {
        const bucket = buckets.get(configured);
        if (bucket) {
            orderedColumns.push({
                isFallback: false,
                items: bucket,
                key: configured,
                label: configured,
            });
        }
    }
    for (const extraKey of discoveredExtras) {
        orderedColumns.push({
            isFallback: false,
            items: buckets.get(extraKey) ?? [],
            key: extraKey,
            label: extraKey,
        });
    }
    if (uncategorized.length > 0 || orderedColumns.length === 0) {
        orderedColumns.push({
            isFallback: true,
            items: uncategorized,
            key: FALLBACK_BOARD_GROUP_KEY,
            label: FALLBACK_BOARD_GROUP_LABEL,
        });
    }
    return orderedColumns;
}

function isEditableFormTag(element) {
    return (
        element !== null &&
        (element.tagName === "INPUT" ||
            element.tagName === "TEXTAREA" ||
            element.tagName === "SELECT")
    );
}

/**
 * Resolves the primary display title for list rows and board cards.
 * @param {QueryResultItem} item Query hit item.
 * @param {DeclarativeViewColumnSpec | null} primaryColumn Primary column spec.
 * @returns {string}
 */
function resolvePrimaryTitleText(item, primaryColumn) {
    if (primaryColumn) {
        const text = extractViewHitFieldValue(
            item,
            primaryColumn.field,
            primaryColumn.blockDirective ?? null
        ).text;
        if (text.length > 0) {
            return text;
        }
    }
    if (item.kind === "entity" && typeof item.titlePlain === "string" && item.titlePlain.length > 0) {
        return item.titlePlain;
    }
    if (item.kind === "block" && typeof item.entityTitlePlain === "string" && item.entityTitlePlain.length > 0) {
        return item.entityTitlePlain;
    }
    return "Untitled";
}
