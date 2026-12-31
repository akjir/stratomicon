// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM rendering and formatting helpers for `<stratomicon-query-table-block>`.
 */

import { extractQueryCellValue } from "./query_table_model.js";
import { appendRenderedCellText } from "./table_editor_view.js";

/** @type {Map<string, "accent" | "danger" | "neutral" | "success" | "warn">} */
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
const MAX_ERROR_CODE_LENGTH = 64;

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
 * Builds a semantic pill badge delegating to `ui.components.createBadge` when available.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional UI kit namespace.
 * @param {UiBadgeOptions} options Badge configuration.
 * @returns {HTMLElement}
 */
export function buildQueryBadge(documentObject, ui, options) {
    if (typeof ui?.components?.createBadge === "function") {
        return ui.components.createBadge(documentObject, options);
    }
    const badge = documentObject.createElement("span");
    const tone = options.tone ?? "neutral";
    const classes = ["query-table-badge", `query-table-badge-${tone}`];
    if (options.tabular) {
        classes.push("skit-tabular");
    }
    if (typeof options.className === "string" && options.className.length > 0) {
        classes.push(options.className);
    }
    badge.className = classes.join(" ");
    badge.textContent = String(options.label ?? "");
    if (typeof options.title === "string" && options.title.length > 0) {
        badge.title = options.title;
    }
    return badge;
}

/**
 * Builds a semantic notice banner delegating to `ui.components.createBanner` when available.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional UI kit namespace.
 * @param {UiBannerOptions} options Banner configuration.
 * @returns {HTMLElement}
 */
export function buildQueryBanner(documentObject, ui, options) {
    if (typeof ui?.components?.createBanner === "function") {
        return ui.components.createBanner(documentObject, options);
    }
    const banner = documentObject.createElement("div");
    banner.setAttribute("role", options.tone === "danger" ? "alert" : "status");
    const fallbackTone =
        options.tone === "danger" ? "query-table-notice-error" : "query-table-notice-warn";
    banner.className =
        typeof options.className === "string" && options.className.length > 0
            ? options.className
            : `query-table-notice ${fallbackTone}`;
    banner.textContent = String(options.message ?? options.title ?? "");
    return banner;
}

/**
 * Builds a compact empty-state container delegating to `ui.components.createEmptyState` when available.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional UI kit namespace.
 * @param {{ className?: string, description?: string, title: string }} options Empty-state copy.
 * @returns {HTMLElement}
 */
export function buildQueryEmptyState(documentObject, ui, options) {
    if (typeof ui?.components?.createEmptyState === "function") {
        return ui.components.createEmptyState(documentObject, {
            className: options.className,
            compact: true,
            description: options.description,
            title: options.title,
        });
    }
    const box = documentObject.createElement("div");
    box.className = options.className ?? "query-table-empty";
    box.textContent = options.title;
    return box;
}

/**
 * Builds the compact quick-filter search control delegating to `ui.components.createSearchInput`
 * (`size: "sm"`) when available while preserving `.query-table-filter-input` and `nomPlainInput`.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional UI kit namespace.
 * @param {{
 *   ariaLabel: string,
 *   onInput: (value: string) => void,
 *   placeholder?: string,
 *   signal?: AbortSignal,
 *   value: string,
 * }} options Search input bindings.
 * @returns {{ dispose: () => void, input: HTMLInputElement, root: HTMLElement, setValue: (nextValue: string) => void }}
 */
export function buildQuerySearchInput(documentObject, ui, options) {
    if (typeof ui?.components?.createSearchInput === "function") {
        const handle = ui.components.createSearchInput(documentObject, {
            ariaLabel: options.ariaLabel,
            className: "query-table-filter",
            onInput: (value) => options.onInput(value),
            placeholder: options.placeholder ?? "Filter...",
            signal: options.signal,
            size: "sm",
            value: options.value,
        });
        handle.input.classList.add("query-table-filter-input");
        handle.input.dataset.nomPlainInput = "true";
        return {
            dispose: handle.dispose,
            input: handle.input,
            root: handle.root,
            setValue: handle.setValue,
        };
    }
    const input = documentObject.createElement("input");
    input.type = "search";
    input.className = "text-input query-table-filter-input";
    input.dataset.nomPlainInput = "true";
    input.placeholder = options.placeholder ?? "Filter...";
    input.setAttribute("aria-label", options.ariaLabel);
    input.value = options.value;
    const onInput = () => options.onInput(input.value);
    input.addEventListener("input", onInput);
    return {
        dispose() {
            input.removeEventListener("input", onInput);
        },
        input,
        root: input,
        setValue(nextValue) {
            input.value = nextValue;
        },
    };
}

/**
 * Extracts a bounded, sanitized error code token safe for structured plugin logs.
 * @param {unknown} error Caught error.
 * @returns {string}
 */
export function extractQueryErrorCode(error) {
    if (error && typeof error === "object") {
        const record = /** @type {Record<string, unknown>} */ (error);
        if (typeof record.code === "string") {
            const cleaned = record.code.trim().replace(/[^A-Za-z0-9_.:-]/g, "_");
            if (cleaned.length > 0) {
                return cleaned.slice(0, MAX_ERROR_CODE_LENGTH);
            }
        }
        if (typeof record.status === "number" && Number.isSafeInteger(record.status)) {
            return `http_${record.status}`;
        }
        if (typeof record.name === "string") {
            const cleanedName = record.name.trim().replace(/[^A-Za-z0-9_.:-]/g, "_");
            if (cleanedName.length > 0 && cleanedName !== "Error") {
                return cleanedName.slice(0, MAX_ERROR_CODE_LENGTH);
            }
        }
    }
    return "unknown_error";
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
 * @param {Readonly<StratomiconUiApi> | null} [ui] Optional UI kit namespace.
 */
export function renderQueryCell(documentObject, nom, td, hit, column, navTarget, ui = null) {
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
            const tone = BADGE_TONE_MAP.get(trimmed.toLowerCase().replace(/\s+/g, "_")) ?? "neutral";
            wrap.appendChild(
                buildQueryBadge(documentObject, ui, {
                    className: "query-table-badge",
                    label: trimmed,
                    tone,
                })
            );
        }
        td.appendChild(wrap);
        return;
    }

    if (column.renderer === "boolean") {
        const lower = extracted.rawValues[0].trim().toLowerCase();
        if (BOOLEAN_TRUE_SET.has(lower)) {
            td.appendChild(
                buildQueryBadge(documentObject, ui, {
                    className: "query-table-badge",
                    label: "Yes",
                    tone: "success",
                })
            );
        } else if (BOOLEAN_FALSE_SET.has(lower)) {
            td.appendChild(
                buildQueryBadge(documentObject, ui, {
                    className: "query-table-badge",
                    label: "No",
                    tone: "neutral",
                })
            );
        } else {
            const span = documentObject.createElement("span");
            span.textContent = extracted.text;
            td.appendChild(span);
        }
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
