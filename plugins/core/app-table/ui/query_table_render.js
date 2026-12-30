// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM rendering and formatting helpers for `<stratomicon-query-table-block>`.
 */

import { extractQueryCellValue } from "./query_table_model.js";
import { appendRenderedCellText } from "./table_editor_view.js";

const BADGE_TONE_MAP = new Map([
    ["active", "success"],
    ["blocked", "danger"],
    ["complete", "success"],
    ["completed", "success"],
    ["critical", "danger"],
    ["done", "success"],
    ["error", "danger"],
    ["high", "danger"],
    ["in_progress", "warn"],
    ["in-progress", "warn"],
    ["invalid", "danger"],
    ["low", "success"],
    ["medium", "warn"],
    ["open", "accent"],
    ["pending", "warn"],
    ["planned", "accent"],
    ["review", "warn"],
    ["todo", "accent"],
    ["urgent", "danger"],
    ["valid", "success"],
    ["waiting", "warn"],
    ["warning", "warn"],
]);
const BOOLEAN_FALSE_SET = new Set(["0", "false", "no"]);
const BOOLEAN_TRUE_SET = new Set(["1", "true", "yes"]);

/**
 * Creates a compact action button that stops click propagation inside the resting block card.
 * @param {Document} documentObject DOM document factory.
 * @param {{ action: string, disabled?: boolean, icon?: SVGElement | null, label: string, onClick: () => void, title?: string }} spec Button config.
 * @returns {HTMLButtonElement}
 */
export function buildQueryActionButton(documentObject, spec) {
    const btn = documentObject.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-xs btn-ghost query-table-action-btn";
    btn.setAttribute("data-query-action", spec.action);
    btn.disabled = Boolean(spec.disabled);
    if (spec.title) {
        btn.title = spec.title;
    }
    if (spec.icon) {
        btn.appendChild(spec.icon);
    }
    const span = documentObject.createElement("span");
    span.textContent = spec.label;
    btn.appendChild(span);
    btn.addEventListener("click", (event) => {
        event.stopPropagation();
        spec.onClick();
    });
    return btn;
}

/**
 * Extracts a concise Sentence-case message from an unknown thrown value.
 * @param {unknown} error Caught error.
 * @returns {string}
 */
export function formatQueryError(error) {
    if (error && typeof error === "object" && typeof /** @type {any} */ (error).message === "string") {
        const message = /** @type {any} */ (error).message.trim();
        if (message.length > 0) {
            return message;
        }
    }
    return "Unable to execute vault query.";
}

/**
 * Returns true when `error` represents an `index_degraded` (`503`) response.
 * @param {unknown} error Caught error.
 * @returns {boolean}
 */
export function isIndexDegradedError(error) {
    if (!error || typeof error !== "object") {
        return false;
    }
    const record = /** @type {Record<string, unknown>} */ (error);
    return record.code === "index_degraded" || record.status === 503;
}

/**
 * Returns true when `error` indicates a stale, malformed, or out-of-range pagination cursor.
 * @param {unknown} error Caught error.
 * @returns {boolean}
 */
export function isInvalidCursorError(error) {
    if (!error || typeof error !== "object") {
        return false;
    }
    const record = /** @type {Record<string, unknown>} */ (error);
    const code = typeof record.code === "string" ? record.code.trim().toLowerCase() : "";
    if (code === "invalid_cursor" || code === "cursor_invalid" || code === "expired_cursor") {
        return true;
    }
    const message = typeof record.message === "string" ? record.message.toLowerCase() : "";
    if (!message.includes("cursor")) {
        return false;
    }
    return (
        code === "" ||
        code === "invalid_query" ||
        code === "invalid_identifier" ||
        code === "bad_request" ||
        record.status === 400
    );
}

/**
 * Returns true when two `QuerySort` clauses target the same key, field, and block directive.
 * @param {QuerySort | null} left First clause.
 * @param {QuerySort | null} right Second clause.
 * @returns {boolean}
 */
export function isSameSortClause(left, right) {
    if (!left || !right) {
        return false;
    }
    return (
        left.by === right.by &&
        (left.field ?? null) === (right.field ?? null) &&
        (left.blockDirective ?? null) === (right.blockDirective ?? null)
    );
}

/**
 * Returns true when any projected column of `hit` matches the lowercase quick-filter `needle`.
 * @param {QueryResultItem} hit Query hit.
 * @param {Array<import("./query_table_model.js").QueryTableColumn>} columns Visible columns.
 * @param {string} needle Lowercase search needle.
 * @param {Readonly<NomHandlerViewContext>} nom Host context.
 * @returns {boolean}
 */
export function matchesQuickFilter(hit, columns, needle, nom) {
    for (const column of columns) {
        const raw = extractQueryCellValue(hit, column).text;
        const display =
            typeof nom.inlineToDisplayText === "function" ? nom.inlineToDisplayText(raw) : raw;
        if (display.toLowerCase().includes(needle)) {
            return true;
        }
    }
    return false;
}

/**
 * Renders one query table cell safely into `td` according to `column.renderer`.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<NomHandlerViewContext>} nom Host context.
 * @param {HTMLTableCellElement} td Target cell element.
 * @param {QueryResultItem} hit Row hit item.
 * @param {import("./query_table_model.js").QueryTableColumn} column Column spec.
 * @param {{ blockId: string | null, entityId: string } | null} navTarget Enclosing hit navigation target.
 */
export function renderQueryCell(documentObject, nom, td, hit, column, navTarget) {
    const extracted = extractQueryCellValue(hit, column);
    if (extracted.rawValues.length === 0 || extracted.text.length === 0) {
        const empty = documentObject.createElement("span");
        empty.className = "query-table-empty-cell";
        empty.textContent = "-";
        td.appendChild(empty);
        return;
    }

    if (
        column.renderer === "link" &&
        column.blockDirective === null &&
        column.field === "title" &&
        navTarget !== null
    ) {
        const linkBtn = documentObject.createElement("button");
        linkBtn.type = "button";
        linkBtn.className = "query-table-entity-link";
        linkBtn.textContent = extracted.text;
        linkBtn.setAttribute("data-entity-id", navTarget.entityId);
        linkBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            nom.onNavigateEntity?.(navTarget.entityId, navTarget.blockId);
        });
        td.appendChild(linkBtn);
        return;
    }

    if (column.renderer === "badge") {
        const wrap = documentObject.createElement("span");
        wrap.className = "query-table-badge-group";
        for (const item of extracted.rawValues) {
            const trimmed = item.trim();
            if (trimmed.length === 0) {
                continue;
            }
            const pill = documentObject.createElement("span");
            const tone = BADGE_TONE_MAP.get(trimmed.toLowerCase().replace(/\s+/g, "_")) ?? "neutral";
            pill.className = `query-table-badge query-table-badge-${tone}`;
            pill.textContent = trimmed;
            wrap.appendChild(pill);
        }
        td.appendChild(wrap);
        return;
    }

    if (column.renderer === "boolean") {
        const lower = extracted.rawValues[0].trim().toLowerCase();
        const pill = documentObject.createElement("span");
        if (BOOLEAN_TRUE_SET.has(lower)) {
            pill.className = "query-table-badge query-table-badge-success";
            pill.textContent = "Yes";
        } else if (BOOLEAN_FALSE_SET.has(lower)) {
            pill.className = "query-table-badge query-table-badge-neutral";
            pill.textContent = "No";
        } else {
            pill.textContent = extracted.text;
        }
        td.appendChild(pill);
        return;
    }

    if (column.renderer === "date") {
        const rawDate = extracted.rawValues[0].trim();
        const timeEl = documentObject.createElement("time");
        timeEl.className = "query-table-date skit-tabular";
        timeEl.setAttribute("datetime", rawDate);
        timeEl.title = rawDate;
        timeEl.textContent =
            rawDate.length >= 11 && rawDate.charAt(4) === "-" && rawDate.charAt(7) === "-"
                ? rawDate.slice(0, 10)
                : rawDate;
        td.appendChild(timeEl);
        return;
    }

    if (column.renderer === "number") {
        const num = documentObject.createElement("span");
        num.className = "skit-tabular";
        num.textContent = extracted.rawValues[0].trim();
        td.appendChild(num);
        return;
    }

    if (column.renderer === "text") {
        const span = documentObject.createElement("span");
        span.textContent = extracted.text;
        td.appendChild(span);
        return;
    }

    // Default `inline` (and `link` on custom/block fields containing [[id|label]]): full inline rendering.
    appendRenderedCellText(documentObject, nom, td, extracted.text);
}
