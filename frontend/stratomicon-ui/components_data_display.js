// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Compact safe-DOM `STRAT-UI` data and status display builders (`ChipList`, `KeyValueList`,
 * `StatusPill`) backing `components.js`.
 */

import { filterStringAttrs, lookupMapValue } from "./components_controls.js";
import {
    appendChildren,
    attachOptionalSignalListener,
    composeClasses,
    createElement,
    createSvgIcon,
} from "./dom_helpers.js";

const CHIP_TONE_CLASSES = Object.freeze({
    accent: "skit-chip-tone-accent",
    danger: "skit-chip-tone-danger",
    neutral: "skit-chip-tone-neutral",
    success: "skit-chip-tone-success",
    template: "skit-chip-tone-template",
    warn: "skit-chip-tone-warn",
});
/** @type {ReadonlyArray<readonly [string, Readonly<Record<string, string>>]>} */
const CLOSE_ICON_SHAPES = Object.freeze([
    /** @type {readonly [string, Readonly<Record<string, string>>]} */ (
        Object.freeze(["line", Object.freeze({ x1: "6", x2: "18", y1: "6", y2: "18" })])
    ),
    /** @type {readonly [string, Readonly<Record<string, string>>]} */ (
        Object.freeze(["line", Object.freeze({ x1: "18", x2: "6", y1: "6", y2: "18" })])
    ),
]);
/** @type {ReadonlyArray<readonly [string, Readonly<Record<string, string>>]>} */
const COPY_ICON_SHAPES = Object.freeze([
    /** @type {readonly [string, Readonly<Record<string, string>>]} */ (
        Object.freeze([
            "rect",
            Object.freeze({ height: "13", rx: "2", width: "13", x: "9", y: "9" }),
        ])
    ),
    /** @type {readonly [string, Readonly<Record<string, string>>]} */ (
        Object.freeze([
            "path",
            Object.freeze({ d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" }),
        ])
    ),
]);
const KV_TONE_CLASSES = Object.freeze({
    accent: "skit-kv-tone-accent",
    danger: "skit-kv-tone-danger",
    neutral: "skit-kv-tone-neutral",
    success: "skit-kv-tone-success",
    warn: "skit-kv-tone-warn",
});
const STATUS_PILL_TONE_CLASSES = Object.freeze({
    accent: "skit-status-pill-tone-accent",
    danger: "skit-status-pill-tone-danger",
    neutral: "skit-status-pill-tone-neutral",
    success: "skit-status-pill-tone-success",
    warn: "skit-status-pill-tone-warn",
});
const STATUS_PILL_TONE_CLASS_VALUES = Object.freeze([
    "skit-status-pill-tone-accent",
    "skit-status-pill-tone-danger",
    "skit-status-pill-tone-neutral",
    "skit-status-pill-tone-success",
    "skit-status-pill-tone-warn",
]);

/**
 * Builds an interactive or read-only chip collection supporting semantic tones, active state,
 * numeric counts, removable buttons, and bounded `maxVisible` overflow indicators.
 * @param {Document} documentObject DOM document factory.
 * @param {UiChipListOptions} [options] Chip list configuration and event handlers.
 * @returns {UiChipListHandle}
 */
export function createChipList(documentObject, options = {}) {
    const safeOptions = options ?? {};
    const onSelect = typeof safeOptions.onSelect === "function" ? safeOptions.onSelect : null;
    const onRemove = typeof safeOptions.onRemove === "function" ? safeOptions.onRemove : null;
    const maxVisible = resolveMaxVisible(safeOptions.maxVisible);
    const emptyLabel =
        typeof safeOptions.emptyLabel === "string" && safeOptions.emptyLabel.length > 0
            ? safeOptions.emptyLabel
            : null;

    /** @type {Record<string, string>} */
    const requiredAttrs = { role: "list" };
    if (typeof safeOptions.ariaLabel === "string" && safeOptions.ariaLabel.length > 0) {
        requiredAttrs["aria-label"] = safeOptions.ariaLabel;
    }

    const root = createElement(documentObject, "div", {
        attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
        className: composeClasses("skit-chip-list", safeOptions.className),
    });

    /** @type {Map<string, UiChipItem>} */
    const itemsById = new Map();

    const setItems = (nextItems) => {
        itemsById.clear();
        /** @type {Array<UiChipItem>} */
        const validItems = [];
        const sourceItems = Array.isArray(nextItems) ? nextItems : [];
        for (const candidate of sourceItems) {
            if (
                !candidate ||
                typeof candidate !== "object" ||
                typeof candidate.id !== "string" ||
                candidate.id.length === 0 ||
                itemsById.has(candidate.id)
            ) {
                continue;
            }
            itemsById.set(candidate.id, candidate);
            validItems.push(candidate);
        }

        if (validItems.length === 0) {
            if (emptyLabel !== null) {
                root.replaceChildren(
                    createElement(documentObject, "span", {
                        className: "skit-chip-empty",
                        textContent: emptyLabel,
                    })
                );
            } else {
                root.replaceChildren();
            }
            return;
        }

        const visibleCount =
            maxVisible !== null ? Math.min(validItems.length, maxVisible) : validItems.length;
        const hiddenCount = validItems.length - visibleCount;
        const fragment = documentObject.createDocumentFragment();
        for (let index = 0; index < visibleCount; index += 1) {
            fragment.appendChild(
                renderChipItem(documentObject, validItems[index], onSelect !== null, onRemove !== null)
            );
        }
        if (hiddenCount > 0) {
            fragment.appendChild(
                createElement(documentObject, "span", {
                    attrs: { role: "listitem" },
                    className: "skit-chip skit-chip-overflow skit-tabular",
                    textContent: `+${hiddenCount}`,
                    title: `${hiddenCount} more`,
                })
            );
        }
        root.replaceChildren(fragment);
    };

    if (onSelect !== null || onRemove !== null) {
        attachOptionalSignalListener(
            root,
            "click",
            (event) => {
                const targetElement =
                    /** @type {{ closest?: (selector: string) => Element | null } | null} */ (
                        event?.target ?? null
                    );
                const removeButton = targetElement?.closest?.(".skit-chip-remove") ?? null;
                if (removeButton !== null) {
                    const chipElement = removeButton.closest?.("[data-chip-id]") ?? null;
                    const chipId = chipElement?.getAttribute?.("data-chip-id") ?? "";
                    const item = chipId.length > 0 ? itemsById.get(chipId) : undefined;
                    if (item !== undefined && item.removable === true && onRemove !== null) {
                        event.stopPropagation?.();
                        onRemove(item.id, item, event);
                    }
                    return;
                }
                if (onSelect === null) {
                    return;
                }
                const chipElement = targetElement?.closest?.("[data-chip-id]") ?? null;
                const chipId = chipElement?.getAttribute?.("data-chip-id") ?? "";
                const item = chipId.length > 0 ? itemsById.get(chipId) : undefined;
                if (item !== undefined) {
                    onSelect(item.id, item, event);
                }
            },
            safeOptions.signal
        );
    }

    if (onSelect !== null) {
        attachOptionalSignalListener(
            root,
            "keydown",
            (event) => {
                const key = String(event?.key ?? "");
                if (key !== "Enter" && key !== " ") {
                    return;
                }
                const targetElement =
                    /** @type {{ closest?: (selector: string) => Element | null, tagName?: string } | null} */ (
                        event?.target ?? null
                    );
                if (
                    targetElement?.closest?.(".skit-chip-remove") !== null ||
                    String(targetElement?.tagName ?? "").toUpperCase() === "BUTTON"
                ) {
                    return;
                }
                const chipElement = targetElement?.closest?.("[data-chip-id]") ?? null;
                const chipId = chipElement?.getAttribute?.("data-chip-id") ?? "";
                const item = chipId.length > 0 ? itemsById.get(chipId) : undefined;
                if (item !== undefined) {
                    event.preventDefault?.();
                    onSelect(item.id, item, event);
                }
            },
            safeOptions.signal
        );
    }

    setItems(safeOptions.items ?? []);
    return { root, setItems };
}

/**
 * Builds a structured `<dl>` key-value metadata list with optional compact density, semantic
 * value tones, monospace/tabular typography, and per-row copy actions.
 * @param {Document} documentObject DOM document factory.
 * @param {UiKeyValueListOptions} [options] Key-value list configuration and items.
 * @returns {UiKeyValueListHandle}
 */
export function createKeyValueList(documentObject, options = {}) {
    const safeOptions = options ?? {};
    const root = createElement(documentObject, "dl", {
        attrs: filterStringAttrs(safeOptions.attrs),
        className: composeClasses(
            "skit-kv-list",
            safeOptions.compact === true ? "skit-kv-list-compact" : "",
            safeOptions.className
        ),
    });

    const setItems = (nextItems) => {
        const sourceItems = Array.isArray(nextItems) ? nextItems : [];
        if (sourceItems.length === 0) {
            root.replaceChildren();
            return;
        }
        const fragment = documentObject.createDocumentFragment();
        for (const item of sourceItems) {
            if (!item || typeof item !== "object") {
                continue;
            }
            fragment.appendChild(renderKeyValueRow(documentObject, item, safeOptions.signal));
        }
        root.replaceChildren(fragment);
    };

    setItems(safeOptions.items ?? []);
    return { root, setItems };
}

/**
 * Builds a live status indicator pill with semantic tone dot, label, and optional numeric counter,
 * rendering as `<button type="button">` when `onClick` is provided or `<span>` otherwise.
 * @param {Document} documentObject DOM document factory.
 * @param {UiStatusPillOptions} options Status pill configuration.
 * @returns {UiStatusPillHandle}
 */
export function createStatusPill(documentObject, options) {
    const safeOptions = options ?? { label: "" };
    const isInteractive = typeof safeOptions.onClick === "function";
    /** @type {Record<string, string>} */
    const requiredAttrs = {};
    if (typeof safeOptions.ariaLabel === "string" && safeOptions.ariaLabel.length > 0) {
        requiredAttrs["aria-label"] = safeOptions.ariaLabel;
    }

    const root = createElement(documentObject, isInteractive ? "button" : "span", {
        attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
        className: composeClasses(
            "skit-status-pill",
            isInteractive ? "skit-status-pill-interactive" : "",
            safeOptions.className
        ),
        title: safeOptions.title,
        type: isInteractive ? "button" : undefined,
    });

    const dotNode = createElement(documentObject, "span", {
        attrs: { "aria-hidden": "true" },
        className: "skit-status-pill-dot",
    });
    const labelNode = createElement(documentObject, "span", {
        className: "skit-status-pill-label",
    });
    const countNode = createElement(documentObject, "span", {
        className: "skit-status-pill-count skit-tabular",
        hidden: true,
    });
    root.append(dotNode, labelNode, countNode);

    const setLabel = (nextLabel) => {
        labelNode.textContent =
            nextLabel === null || nextLabel === undefined ? "" : String(nextLabel);
    };

    const setCount = (nextCount) => {
        if (typeof nextCount === "number" && Number.isFinite(nextCount)) {
            countNode.textContent = String(nextCount);
            countNode.hidden = false;
            return;
        }
        countNode.textContent = "";
        countNode.hidden = true;
    };

    const setTone = (nextTone) => {
        for (const toneClass of STATUS_PILL_TONE_CLASS_VALUES) {
            root.classList.remove(toneClass);
        }
        const resolvedClass = lookupMapValue(
            STATUS_PILL_TONE_CLASSES,
            nextTone,
            "skit-status-pill-tone-neutral"
        );
        root.classList.add(resolvedClass);
    };

    setLabel(safeOptions.label ?? "");
    setCount(safeOptions.count ?? null);
    setTone(safeOptions.tone ?? "neutral");

    if (isInteractive && typeof safeOptions.onClick === "function") {
        attachOptionalSignalListener(root, "click", safeOptions.onClick, safeOptions.signal);
    }

    return { root, setCount, setLabel, setTone };
}

/**
 * Renders one chip DOM element (`<button>` when selectable without remove action, `<span>` otherwise).
 * @param {Document} documentObject DOM document factory.
 * @param {UiChipItem} item Chip descriptor.
 * @param {boolean} selectable True when `onSelect` is configured.
 * @param {boolean} supportsRemove True when `onRemove` is configured.
 * @returns {HTMLElement}
 */
function renderChipItem(documentObject, item, selectable, supportsRemove) {
    const isRemovable = item.removable === true && supportsRemove;
    const isActive = item.active === true;
    const useButtonTag = selectable && !isRemovable;
    const toneClass = lookupMapValue(CHIP_TONE_CLASSES, item.tone, "");
    const labelText = String(item.label ?? item.id);

    /** @type {Record<string, string>} */
    const chipAttrs = { "data-chip-id": item.id };
    if (useButtonTag) {
        chipAttrs["aria-pressed"] = String(isActive);
    } else {
        chipAttrs.role = "listitem";
        if (selectable) {
            chipAttrs["aria-pressed"] = String(isActive);
            chipAttrs.tabindex = "0";
        }
    }

    const chip = createElement(documentObject, useButtonTag ? "button" : "span", {
        attrs: chipAttrs,
        className: composeClasses(
            "skit-chip",
            isActive ? "skit-chip-active" : "",
            toneClass
        ),
        title: typeof item.title === "string" && item.title.length > 0 ? item.title : undefined,
        type: useButtonTag ? "button" : undefined,
    });

    chip.appendChild(
        createElement(documentObject, "span", {
            className: "skit-chip-label",
            textContent: labelText,
        })
    );

    if (typeof item.count === "number" && Number.isFinite(item.count)) {
        chip.appendChild(
            createElement(documentObject, "span", {
                className: "skit-chip-count skit-tabular",
                textContent: String(item.count),
            })
        );
    }

    if (isRemovable) {
        const removeLabel =
            typeof item.removeLabel === "string" && item.removeLabel.length > 0
                ? item.removeLabel
                : `Remove ${labelText}`;
        const removeButton = createElement(documentObject, "button", {
            attrs: { "aria-label": removeLabel },
            className: "skit-chip-remove",
            title: removeLabel,
            type: "button",
        });
        removeButton.appendChild(createSvgIcon(documentObject, CLOSE_ICON_SHAPES, { size: "xs" }));
        chip.appendChild(removeButton);
    }

    return chip;
}

/**
 * Renders one `.skit-kv-row` containing `<dt>` label, `<dd>` value, and optional copy button.
 * @param {Document} documentObject DOM document factory.
 * @param {UiKeyValueItem} item Row descriptor.
 * @param {AbortSignal | undefined} signal Optional abort signal for copy listeners.
 * @returns {HTMLElement}
 */
function renderKeyValueRow(documentObject, item, signal) {
    const row = createElement(documentObject, "div", { className: "skit-kv-row" });
    row.appendChild(
        createElement(documentObject, "dt", {
            className: "skit-kv-term",
            textContent: String(item.label ?? ""),
        })
    );

    const toneClass = lookupMapValue(KV_TONE_CLASSES, item.tone, "");
    const valueNode = createElement(documentObject, "dd", {
        className: composeClasses(
            "skit-kv-value",
            item.mono === true ? "skit-mono" : "",
            item.tabular === true ? "skit-tabular" : "",
            toneClass
        ),
        title: typeof item.title === "string" && item.title.length > 0 ? item.title : undefined,
    });

    if (typeof item.value === "string" || typeof item.value === "number") {
        valueNode.appendChild(documentObject.createTextNode(String(item.value)));
    } else if (item.value !== null && item.value !== undefined) {
        appendChildren(documentObject, valueNode, item.value);
    }

    if (typeof item.onCopy === "function") {
        const onCopy = item.onCopy;
        const copyLabel =
            typeof item.copyLabel === "string" && item.copyLabel.length > 0
                ? item.copyLabel
                : "Copy";
        const resolvedCopyValue =
            typeof item.copyValue === "string"
                ? item.copyValue
                : typeof item.value === "string" || typeof item.value === "number"
                  ? String(item.value)
                  : "";
        const copyButton = createElement(documentObject, "button", {
            attrs: { "aria-label": copyLabel },
            className: "skit-kv-copy-btn",
            title: copyLabel,
            type: "button",
        });
        copyButton.appendChild(createSvgIcon(documentObject, COPY_ICON_SHAPES, { size: "xs" }));
        attachOptionalSignalListener(
            copyButton,
            "click",
            () => onCopy(resolvedCopyValue, item),
            signal
        );
        valueNode.appendChild(copyButton);
    }

    row.appendChild(valueNode);
    return row;
}

/**
 * Normalizes an optional `maxVisible` chip cap into a positive integer or `null`.
 * @param {unknown} rawMax Candidate chip visibility cap.
 * @returns {number | null}
 */
function resolveMaxVisible(rawMax) {
    if (typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax >= 1) {
        return Math.floor(rawMax);
    }
    return null;
}
