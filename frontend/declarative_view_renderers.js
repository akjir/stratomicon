// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM typed cell and field value renderers (`text`, `badge`, `date`, `link`, `boolean`,
 * `number`) built strictly on `textContent` and `stratomicon-ui` components (zero HTML sinks).
 */

import { parseInterlinkTokens } from "./declarative_view_query.js";
import { STRATOMICON_UI } from "./stratomicon-ui/index.js";

const BADGE_TONE_BY_TOKEN = new Map([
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

const BOOLEAN_FALSE_TOKENS = new Set(["0", "false", "no"]);
const BOOLEAN_TRUE_TOKENS = new Set(["1", "true", "yes"]);
const EMPTY_VALUE_PLACEHOLDER = "-";
const ISO_DATE_PREFIX_LENGTH = 10;

/**
 * Returns true when `error` represents a Step 14 `index_degraded` (`503`) backend failure.
 * @param {unknown} error Caught transport or query error.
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
 * Renders one extracted field value safely into DOM nodes matching `renderer`.
 * Every untrusted `.nom` string is written strictly through `textContent` or `createTextNode`.
 * @param {Document} documentObject DOM document factory.
 * @param {{ firstValue: string | null, rawValues: Array<string>, text: string }} extracted Extracted hit field values.
 * @param {string} renderer Allowlisted renderer (`text`, `badge`, `date`, `link`, `boolean`, or `number`).
 * @param {{ onOpenEntity?: ((entityId: string, blockId: string | null, openOptions?: { newWindow?: boolean }) => void) | null }} [options] Renderer callbacks.
 * @returns {HTMLElement}
 */
export function renderDeclarativeFieldValue(documentObject, extracted, renderer, options = {}) {
    const rawValues = Array.isArray(extracted?.rawValues) ? extracted.rawValues : [];
    const text = typeof extracted?.text === "string" ? extracted.text : "";

    if (rawValues.length === 0 || text.length === 0) {
        return createEmptyValueSpan(documentObject);
    }

    switch (renderer) {
        case "badge":
            return renderBadgeValues(documentObject, rawValues);
        case "boolean":
            return renderBooleanValue(documentObject, rawValues[0]);
        case "date":
            return renderDateValue(documentObject, rawValues[0]);
        case "link":
            return renderLinkValues(documentObject, rawValues, options.onOpenEntity ?? null);
        case "number":
            return renderNumberValue(documentObject, rawValues[0]);
        default:
            return renderPlainTextValue(documentObject, text);
    }
}

/**
 * Resolves a semantic `stratomicon-ui` badge tone for common lowercase status/priority tokens.
 * @param {string} rawLabel Display label text.
 * @returns {"neutral" | "accent" | "success" | "warn" | "danger"}
 */
export function resolveBadgeTone(rawLabel) {
    const normalized = String(rawLabel ?? "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, "_");
    return /** @type {"neutral" | "accent" | "success" | "warn" | "danger"} */ (
        BADGE_TONE_BY_TOKEN.get(normalized) ?? "neutral"
    );
}

/**
 * Creates a muted placeholder span for empty field values.
 * @param {Document} documentObject DOM document factory.
 * @returns {HTMLSpanElement}
 */
function createEmptyValueSpan(documentObject) {
    const span = documentObject.createElement("span");
    span.className = "dview-value-empty";
    span.textContent = EMPTY_VALUE_PLACEHOLDER;
    return span;
}

/**
 * Formats an ISO UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) into a compact calendar date when applicable.
 * @param {string} rawValue Raw date or timestamp string.
 * @returns {string}
 */
function formatDisplayDate(rawValue) {
    const trimmed = rawValue.trim();
    if (
        trimmed.length >= ISO_DATE_PREFIX_LENGTH + 1 &&
        trimmed.charAt(4) === "-" &&
        trimmed.charAt(7) === "-" &&
        (trimmed.charAt(10) === "T" || trimmed.charAt(10) === " ")
    ) {
        return trimmed.slice(0, ISO_DATE_PREFIX_LENGTH);
    }
    return trimmed;
}

/**
 * Renders one or more badge chips using `STRATOMICON_UI.components.createBadge`.
 * @param {Document} documentObject DOM document factory.
 * @param {Array<string>} rawValues Raw field argument values.
 * @returns {HTMLSpanElement}
 */
function renderBadgeValues(documentObject, rawValues) {
    const container = documentObject.createElement("span");
    container.className = "dview-badge-group";
    for (const rawItem of rawValues) {
        const trimmed = rawItem.trim();
        if (trimmed.length === 0) {
            continue;
        }
        container.appendChild(
            STRATOMICON_UI.components.createBadge(documentObject, {
                label: trimmed,
                tone: resolveBadgeTone(trimmed),
            })
        );
    }
    if (container.childNodes.length === 0) {
        return createEmptyValueSpan(documentObject);
    }
    return container;
}

/**
 * Renders a boolean scalar as an accessible semantic badge (`Yes` / `No`).
 * @param {Document} documentObject DOM document factory.
 * @param {string} rawValue Raw scalar string.
 * @returns {HTMLElement}
 */
function renderBooleanValue(documentObject, rawValue) {
    const normalized = String(rawValue ?? "").trim().toLowerCase();
    if (BOOLEAN_TRUE_TOKENS.has(normalized)) {
        return STRATOMICON_UI.components.createBadge(documentObject, {
            className: "dview-bool-badge",
            label: "Yes",
            tone: "success",
        });
    }
    if (BOOLEAN_FALSE_TOKENS.has(normalized)) {
        return STRATOMICON_UI.components.createBadge(documentObject, {
            className: "dview-bool-badge",
            label: "No",
            tone: "neutral",
        });
    }
    return renderPlainTextValue(documentObject, rawValue);
}

/**
 * Renders a date or UTC timestamp in a `<time>` element with tabular numerals and raw hover title.
 * @param {Document} documentObject DOM document factory.
 * @param {string} rawValue Raw date or UTC timestamp string.
 * @returns {HTMLElement}
 */
function renderDateValue(documentObject, rawValue) {
    const timeElement = documentObject.createElement("time");
    timeElement.className = "dview-date skit-tabular";
    timeElement.setAttribute("datetime", rawValue);
    timeElement.title = rawValue;
    timeElement.textContent = formatDisplayDate(rawValue);
    return timeElement;
}

/**
 * Renders interlink chips (`[[<entity_id>[:<block_id>]*[|<label>]]]`) and plain text segments safely.
 * @param {Document} documentObject DOM document factory.
 * @param {Array<string>} rawValues Raw field strings.
 * @param {((entityId: string, blockId: string | null, openOptions?: { newWindow?: boolean }) => void) | null} onOpenEntity Entity navigation handler.
 * @returns {HTMLSpanElement}
 */
function renderLinkValues(documentObject, rawValues, onOpenEntity) {
    const container = documentObject.createElement("span");
    container.className = "dview-link-group";
    for (let index = 0; index < rawValues.length; index += 1) {
        if (index > 0) {
            container.appendChild(documentObject.createTextNode(", "));
        }
        const segments = parseInterlinkTokens(rawValues[index]);
        for (const segment of segments) {
            if (segment.kind === "link") {
                const chip = documentObject.createElement("button");
                chip.type = "button";
                chip.className = "dview-link-chip";
                chip.setAttribute("data-entity-id", segment.entityId);
                if (segment.blockId !== null) {
                    chip.setAttribute("data-block-id", segment.blockId);
                }
                chip.textContent = segment.label;
                chip.addEventListener("click", (event) => {
                    event.stopPropagation();
                    onOpenEntity?.(segment.entityId, segment.blockId, {
                        newWindow: Boolean(event?.ctrlKey || event?.metaKey),
                    });
                });
                container.appendChild(chip);
            } else {
                container.appendChild(documentObject.createTextNode(segment.text));
            }
        }
    }
    return container;
}

/**
 * Renders a numeric scalar with tabular numerals via plain `textContent`.
 * @param {Document} documentObject DOM document factory.
 * @param {string} rawValue Raw numeric text.
 * @returns {HTMLSpanElement}
 */
function renderNumberValue(documentObject, rawValue) {
    const span = documentObject.createElement("span");
    span.className = "dview-number skit-tabular";
    span.textContent = rawValue.trim();
    return span;
}

/**
 * Renders plain text exclusively via `textContent`.
 * @param {Document} documentObject DOM document factory.
 * @param {string} text Display text.
 * @returns {HTMLSpanElement}
 */
function renderPlainTextValue(documentObject, text) {
    const span = documentObject.createElement("span");
    span.className = "dview-text";
    span.textContent = text;
    return span;
}
