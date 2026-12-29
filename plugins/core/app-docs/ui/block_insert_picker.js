// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Hover-reveal outer right-gutter insert handle and ephemeral inline block picker card
 * (`STRAT-RULESET` schema-driven) for `app-docs`.
 */

import { preventMouseDownFocusLoss } from "./block_ui_helpers.js";
import { formatNamespacedDirectiveLabel } from "./nom_ast_helpers.js";

const MAX_FILTER_QUERY_LENGTH = 128;
const PLUS_ICON_LINES = Object.freeze([
    Object.freeze({ x1: "8", x2: "8", y1: "3.5", y2: "12.5" }),
    Object.freeze({ x1: "3.5", x2: "12.5", y1: "8", y2: "8" }),
]);
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/**
 * @typedef {{
 *   description: string,
 *   directive: string,
 *   directiveLower: string,
 *   label: string,
 *   labelLower: string,
 *   namespace: string,
 *   namespaceBadge: string | null,
 *   searchHaystack: string,
 * }} BlockInsertPickerEntry
 */

/**
 * Builds an outer right-gutter `+` handle mirroring `.block-drag-gutter` without shifting block alignment
 * or injecting any text nodes into the enclosing `.block-card`.
 * @param {Document} documentObject DOM document factory.
 * @param {{ allowAbove?: boolean, allowBelow?: boolean, blockId: string, blockIndex: number, isActive?: boolean, onOpenPicker: (event: MouseEvent) => void }} options Handle options.
 * @returns {HTMLDivElement}
 */
export function buildBlockInsertHandle(documentObject, options) {
    const isActive = Boolean(options.isActive);
    const allowAbove = options.allowAbove !== false;
    const allowBelow = options.allowBelow !== false;
    const gutterElement = documentObject.createElement("div");
    gutterElement.className = isActive
        ? "block-insert-gutter block-insert-gutter-active"
        : "block-insert-gutter";
    gutterElement.addEventListener("click", (event) => {
        event.stopPropagation();
    });
    gutterElement.addEventListener("mousedown", (event) => {
        event.stopPropagation();
    });

    const handleButton = documentObject.createElement("button");
    handleButton.type = "button";
    handleButton.className = isActive
        ? "block-insert-handle block-insert-handle-active"
        : "block-insert-handle";
    handleButton.title =
        allowAbove && allowBelow
            ? "Insert block above (Shift+Click for below)"
            : allowAbove
              ? "Insert block above"
              : "Insert block below";
    handleButton.setAttribute("aria-label", "Insert block");
    handleButton.setAttribute("aria-expanded", String(isActive));
    handleButton.setAttribute("data-insert-block-id", options.blockId);
    handleButton.setAttribute("data-insert-block-index", String(options.blockIndex));
    handleButton.appendChild(buildPlusIconSvg(documentObject));

    handleButton.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
    handleButton.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        options.onOpenPicker(event);
    });

    gutterElement.appendChild(handleButton);
    return gutterElement;
}

/**
 * Normalizes active `STRAT-RULESET` block rules into disambiguated picker entries with descriptions
 * and non-core plugin namespace badges.
 * @param {Array<BlockRule> | null | undefined} blockRules Allowed Top-Level Block rules for the entity.
 * @returns {Array<BlockInsertPickerEntry>}
 */
export function buildBlockInsertPickerEntries(blockRules) {
    const rules = Array.isArray(blockRules) ? blockRules : [];
    /** @type {Map<string, number>} */
    const baseLabelCounts = new Map();
    for (const rule of rules) {
        if (!rule || typeof rule.directive !== "string" || rule.directive.length === 0) {
            continue;
        }
        const baseLabel = formatNamespacedDirectiveLabel(rule.directive, rule.namespace, false);
        baseLabelCounts.set(baseLabel, (baseLabelCounts.get(baseLabel) ?? 0) + 1);
    }

    /** @type {Array<BlockInsertPickerEntry>} */
    const entries = [];
    for (const rule of rules) {
        if (!rule || typeof rule.directive !== "string" || rule.directive.length === 0) {
            continue;
        }
        const baseLabel = formatNamespacedDirectiveLabel(rule.directive, rule.namespace, false);
        const label = formatNamespacedDirectiveLabel(
            rule.directive,
            rule.namespace,
            (baseLabelCounts.get(baseLabel) ?? 0) > 1
        );
        const description = typeof rule.description === "string" ? rule.description.trim() : "";
        const namespace = typeof rule.namespace === "string" ? rule.namespace.trim() : "";
        const namespaceBadge = resolveNamespaceBadge(rule.directive, namespace);
        const labelLower = label.toLowerCase();
        const directiveLower = rule.directive.toLowerCase();
        const badgeLower = namespaceBadge !== null ? namespaceBadge.toLowerCase() : "";
        const searchHaystack = `${labelLower} ${directiveLower} ${badgeLower} ${description.toLowerCase()}`;
        entries.push({
            description,
            directive: rule.directive,
            directiveLower,
            label,
            labelLower,
            namespace,
            namespaceBadge,
            searchHaystack,
        });
    }
    return entries;
}

/**
 * Builds the ephemeral inline meta-block picker card showing all available block rules with
 * live text filtering, keyboard navigation, `Above`/`Below` placement toggle, descriptions, and
 * plugin namespace badges. Never carries `.block-card` or `data-block-id`.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   allowAbove?: boolean,
 *   allowBelow?: boolean,
 *   blockRules: Array<BlockRule>,
 *   insertPosition?: "above" | "below",
 *   onCancel: () => void,
 *   onChangePosition?: (nextPosition: "above" | "below") => void,
 *   onFocusOut?: (pickerRoot: HTMLElement, event: FocusEvent) => void,
 *   onSelectBlock: (blockDirective: string) => void,
 * }} options Picker configuration and callbacks.
 * @returns {{ card: HTMLElement, focusTarget: HTMLInputElement }}
 */
export function buildInlineBlockPickerCard(documentObject, options) {
    const allowAbove = options.allowAbove !== false;
    const allowBelow = options.allowBelow !== false;
    const requestedPosition = options.insertPosition === "below" ? "below" : "above";
    const insertPosition =
        requestedPosition === "above"
            ? allowAbove
                ? "above"
                : "below"
            : allowBelow
              ? "below"
              : "above";
    const allEntries = buildBlockInsertPickerEntries(options.blockRules);
    let visibleEntries = allEntries;
    let activeIndex = visibleEntries.length > 0 ? 0 : -1;
    /** @type {Array<HTMLButtonElement>} */
    let optionButtons = [];

    const card = documentObject.createElement("section");
    card.className = "block-insert-picker";
    card.dataset.inlineEditorRoot = "insert_block";
    card.dataset.insertPosition = insertPosition;
    card.setAttribute("role", "region");
    card.setAttribute("aria-label", "Insert block");

    card.addEventListener("mousedown", (event) => {
        event.stopPropagation();
        if (event.target !== filterInput) {
            event.preventDefault();
        }
    });
    card.addEventListener("click", (event) => {
        event.stopPropagation();
    });
    card.addEventListener("focusout", (event) => {
        options.onFocusOut?.(card, event);
    });
    card.addEventListener("keydown", (event) => {
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (!event.defaultPrevented && event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            options.onCancel();
        }
    });

    card.appendChild(
        buildPickerHeader(
            documentObject,
            insertPosition,
            options.onChangePosition,
            options.onCancel,
            allowAbove,
            allowBelow
        )
    );

    const filterInput = documentObject.createElement("input");
    filterInput.type = "search";
    filterInput.className = "text-input block-insert-picker-input";
    filterInput.dataset.nomPlainInput = "true";
    filterInput.placeholder = "Filter blocks...";
    filterInput.setAttribute("aria-label", "Filter available blocks");
    card.appendChild(filterInput);

    const optionsGrid = documentObject.createElement("div");
    optionsGrid.className = "block-insert-picker-grid";
    optionsGrid.setAttribute("role", "listbox");
    optionsGrid.setAttribute("aria-label", "Available block types");
    card.appendChild(optionsGrid);

    const syncActiveOption = (nextIndex) => {
        if (optionButtons.length === 0) {
            activeIndex = -1;
            return;
        }
        const boundedIndex = ((nextIndex % optionButtons.length) + optionButtons.length) % optionButtons.length;
        if (activeIndex >= 0 && activeIndex < optionButtons.length) {
            optionButtons[activeIndex].classList.remove("block-insert-picker-option-active");
            optionButtons[activeIndex].setAttribute("aria-selected", "false");
        }
        activeIndex = boundedIndex;
        optionButtons[activeIndex].classList.add("block-insert-picker-option-active");
        optionButtons[activeIndex].setAttribute("aria-selected", "true");
        optionButtons[activeIndex].scrollIntoView?.({ block: "nearest" });
    };

    const renderOptions = () => {
        optionButtons = [];
        if (visibleEntries.length === 0) {
            activeIndex = -1;
            const emptyNote = documentObject.createElement("p");
            emptyNote.className = "muted-note block-insert-picker-empty";
            emptyNote.textContent = "No matching block types.";
            optionsGrid.replaceChildren(emptyNote);
            return;
        }
        activeIndex = 0;
        const fragment = documentObject.createDocumentFragment();
        for (let index = 0; index < visibleEntries.length; index += 1) {
            const entry = visibleEntries[index];
            const button = buildPickerOptionButton(
                documentObject,
                entry,
                index === activeIndex,
                () => syncActiveOption(index),
                () => options.onSelectBlock(entry.directive)
            );
            optionButtons.push(button);
            fragment.appendChild(button);
        }
        optionsGrid.replaceChildren(fragment);
    };

    filterInput.addEventListener("input", () => {
        visibleEntries = filterBlockInsertPickerEntries(allEntries, filterInput.value);
        renderOptions();
    });
    filterInput.addEventListener("keydown", (event) => {
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            options.onCancel();
            return;
        }
        if (event.key === "ArrowDown" || (event.key === "ArrowRight" && filterInput.value.length === 0)) {
            event.preventDefault();
            syncActiveOption(activeIndex + 1);
            return;
        }
        if (event.key === "ArrowUp" || (event.key === "ArrowLeft" && filterInput.value.length === 0)) {
            event.preventDefault();
            syncActiveOption(activeIndex - 1);
            return;
        }
        if (event.key === "Enter") {
            event.preventDefault();
            if (activeIndex >= 0 && activeIndex < visibleEntries.length) {
                options.onSelectBlock(visibleEntries[activeIndex].directive);
            }
        }
    });

    renderOptions();
    return { card, focusTarget: filterInput };
}

/**
 * Filters and ranks normalized picker entries against `rawQuery` using bounded linear substring
 * matching (zero regular expressions).
 * @param {Array<BlockInsertPickerEntry>} entries Normalized block entries.
 * @param {string} rawQuery User-entered filter query.
 * @returns {Array<BlockInsertPickerEntry>}
 */
export function filterBlockInsertPickerEntries(entries, rawQuery) {
    if (!Array.isArray(entries) || entries.length === 0) {
        return [];
    }
    const boundedQuery =
        typeof rawQuery === "string"
            ? rawQuery.slice(0, MAX_FILTER_QUERY_LENGTH).trim().toLowerCase()
            : "";
    if (boundedQuery.length === 0) {
        return entries;
    }
    const terms = splitQueryTerms(boundedQuery);
    if (terms.length === 0) {
        return entries;
    }

    /** @type {Array<{ entry: BlockInsertPickerEntry, index: number, score: number }>} */
    const matched = [];
    for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        const score = computeEntryScore(entry, boundedQuery, terms);
        if (score !== -1) {
            matched.push({ entry, index, score });
        }
    }
    matched.sort((left, right) => left.score - right.score || left.index - right.index);
    return matched.map((item) => item.entry);
}

/**
 * Builds the header row of the inline block picker with title pill, `Above`/`Below` toggle, and Cancel button.
 * @param {Document} documentObject DOM document factory.
 * @param {"above" | "below"} insertPosition Active insertion side relative to the anchored block.
 * @param {((nextPosition: "above" | "below") => void) | undefined} onChangePosition Position toggle callback.
 * @param {() => void} onCancel Cancel callback.
 * @returns {HTMLDivElement}
 */
function buildPickerHeader(
    documentObject,
    insertPosition,
    onChangePosition,
    onCancel,
    allowAbove = true,
    allowBelow = true
) {
    const header = documentObject.createElement("div");
    header.className = "block-insert-picker-header";

    const titleGroup = documentObject.createElement("div");
    titleGroup.className = "block-insert-picker-title-group";

    const titlePill = documentObject.createElement("span");
    titlePill.className = "pill";
    titlePill.textContent = "Insert block";
    titleGroup.appendChild(titlePill);

    if (typeof onChangePosition === "function") {
        titleGroup.appendChild(
            buildPickerPositionToggle(
                documentObject,
                insertPosition,
                onChangePosition,
                allowAbove,
                allowBelow
            )
        );
    }
    header.appendChild(titleGroup);

    const cancelButton = documentObject.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "btn btn-xs";
    cancelButton.textContent = "Cancel";
    cancelButton.title = "Cancel (Esc)";
    cancelButton.setAttribute("data-insert-picker-cancel", "true");
    preventMouseDownFocusLoss(cancelButton);
    cancelButton.addEventListener("click", () => onCancel());
    header.appendChild(cancelButton);

    return header;
}

/**
 * Builds one selectable block option button displaying label, optional plugin namespace badge, and description.
 * @param {Document} documentObject DOM document factory.
 * @param {BlockInsertPickerEntry} entry Normalized block rule entry.
 * @param {boolean} isActive Whether this option is currently highlighted for Enter selection.
 * @param {() => void} onHighlight Pointer hover callback.
 * @param {() => void} onSelect Click selection callback.
 * @returns {HTMLButtonElement}
 */
function buildPickerOptionButton(documentObject, entry, isActive, onHighlight, onSelect) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = isActive
        ? "block-insert-picker-option block-insert-picker-option-active"
        : "block-insert-picker-option";
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", String(isActive));
    button.setAttribute("data-insert-block-directive", entry.directive);
    button.title =
        entry.description.length > 0
            ? `${entry.description} (${entry.directive})`
            : entry.directive;

    const topRow = documentObject.createElement("span");
    topRow.className = "block-insert-picker-option-top";

    const labelSpan = documentObject.createElement("span");
    labelSpan.className = "block-insert-picker-option-label";
    labelSpan.textContent = entry.label;
    topRow.appendChild(labelSpan);

    if (entry.namespaceBadge !== null) {
        const badge = documentObject.createElement("span");
        badge.className = "block-insert-picker-option-badge";
        badge.textContent = entry.namespaceBadge;
        topRow.appendChild(badge);
    }
    button.appendChild(topRow);

    if (entry.description.length > 0) {
        const descriptionSpan = documentObject.createElement("span");
        descriptionSpan.className = "block-insert-picker-option-desc";
        descriptionSpan.textContent = entry.description;
        button.appendChild(descriptionSpan);
    }

    preventMouseDownFocusLoss(button);
    button.addEventListener("mouseenter", onHighlight);
    button.addEventListener("click", () => onSelect());
    return button;
}

/**
 * Builds the compact `Above` / `Below` segmented toggle inside the picker header.
 * @param {Document} documentObject DOM document factory.
 * @param {"above" | "below"} activePosition Active insertion side.
 * @param {(nextPosition: "above" | "below") => void} onChangePosition Position change callback.
 * @returns {HTMLDivElement}
 */
function buildPickerPositionToggle(
    documentObject,
    activePosition,
    onChangePosition,
    allowAbove = true,
    allowBelow = true
) {
    const group = documentObject.createElement("div");
    group.className = "block-insert-picker-position";
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Insert position");

    /** @type {Array<{ allowed: boolean, label: string, value: "above" | "below" }>} */
    const choices = [
        { allowed: allowAbove, label: "Above", value: "above" },
        { allowed: allowBelow, label: "Below", value: "below" },
    ];
    for (const choice of choices) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "block-insert-picker-pos-btn";
        button.textContent = choice.label;
        button.disabled = !choice.allowed;
        if (!choice.allowed) {
            button.title = "Blocked by fixed block";
        }
        button.setAttribute("aria-pressed", String(choice.value === activePosition));
        button.setAttribute("data-insert-position-choice", choice.value);
        preventMouseDownFocusLoss(button);
        button.addEventListener("click", () => {
            if (choice.allowed && choice.value !== activePosition) {
                onChangePosition(choice.value);
            }
        });
        group.appendChild(button);
    }
    return group;
}

/**
 * Builds a zero-text monochrome SVG plus icon matching `.block-reorder-icon` sizing.
 * @param {Document} documentObject DOM document factory.
 * @returns {Element}
 */
function buildPlusIconSvg(documentObject) {
    const svgElement =
        typeof documentObject.createElementNS === "function"
            ? documentObject.createElementNS(SVG_NAMESPACE, "svg")
            : documentObject.createElement("svg");
    svgElement.setAttribute("class", "block-insert-icon");
    svgElement.setAttribute("viewBox", "0 0 16 16");
    svgElement.setAttribute("aria-hidden", "true");

    for (const lineSpec of PLUS_ICON_LINES) {
        const lineElement =
            typeof documentObject.createElementNS === "function"
                ? documentObject.createElementNS(SVG_NAMESPACE, "line")
                : documentObject.createElement("line");
        lineElement.setAttribute("x1", lineSpec.x1);
        lineElement.setAttribute("x2", lineSpec.x2);
        lineElement.setAttribute("y1", lineSpec.y1);
        lineElement.setAttribute("y2", lineSpec.y2);
        svgElement.appendChild(lineElement);
    }
    return svgElement;
}

/**
 * Computes a match score for `entry` against `fullQuery` and whitespace-split `terms` (`-1` = no match).
 * @param {BlockInsertPickerEntry} entry Candidate picker entry.
 * @param {string} fullQuery Lowercased trimmed query.
 * @param {Array<string>} terms Non-empty lowercased query terms.
 * @returns {number}
 */
function computeEntryScore(entry, fullQuery, terms) {
    for (const term of terms) {
        if (!entry.searchHaystack.includes(term)) {
            return -1;
        }
    }
    if (entry.labelLower === fullQuery || entry.directiveLower === fullQuery) {
        return 0;
    }
    if (entry.labelLower.startsWith(fullQuery) || entry.directiveLower.startsWith(fullQuery)) {
        return 1;
    }
    if (entry.labelLower.includes(fullQuery) || entry.directiveLower.includes(fullQuery)) {
        return 2;
    }
    return 3;
}

/**
 * Resolves the optional plugin namespace badge only for explicitly namespaced (`<plugin_id>::<local>`)
 * non-core block directives.
 * @param {string} directive Block directive string.
 * @param {string} namespace Trimmed ruleset namespace.
 * @returns {string | null}
 */
function resolveNamespaceBadge(directive, namespace) {
    const separatorIndex = directive.indexOf("::");
    if (separatorIndex <= 0) {
        return null;
    }
    const prefix = directive.slice(0, separatorIndex);
    if (prefix === "core") {
        return null;
    }
    return namespace.length > 0 && namespace !== "core" ? namespace : prefix;
}

/**
 * Splits a lowercased query on ASCII whitespace without regular expressions.
 * @param {string} query Lowercased trimmed query.
 * @returns {Array<string>}
 */
function splitQueryTerms(query) {
    /** @type {Array<string>} */
    const terms = [];
    let start = -1;
    for (let index = 0; index <= query.length; index += 1) {
        const isSpace = index === query.length || query.charCodeAt(index) <= 0x20;
        if (isSpace) {
            if (start !== -1) {
                terms.push(query.slice(start, index));
                start = -1;
            }
        } else if (start === -1) {
            start = index;
        }
    }
    return terms;
}
