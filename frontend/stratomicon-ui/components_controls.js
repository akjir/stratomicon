// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Interactive safe-DOM form control builders (`Button`, `Field`, `IconButton`, `Input`,
 * `Select`, `Textarea`, `Toggle`) and shared component table helpers backing `components.js`.
 */

import {
    attachOptionalSignalListener,
    composeClasses,
    createElement,
} from "./dom_helpers.js";

const ALLOWED_INPUT_TYPES = new Set(["email", "number", "password", "search", "text", "url"]);
const BUTTON_VARIANT_CLASSES = Object.freeze({
    danger: "skit-btn-danger",
    "danger-solid": "skit-btn-danger-solid",
    default: "",
    ghost: "skit-btn-ghost",
    "ghost-danger": "skit-btn-ghost skit-btn-ghost-danger",
    primary: "skit-btn-primary",
    solid: "skit-btn-solid",
});

/**
 * Builds a themed action button supporting all canonical `STRAT-UI-013` variants and optional icon.
 * @param {Document} documentObject DOM document factory.
 * @param {UiButtonOptions} options Button configuration.
 * @returns {HTMLButtonElement}
 */
export function createButton(documentObject, options) {
    const safeOptions = options ?? {};
    const variantClass = lookupMapValue(BUTTON_VARIANT_CLASSES, safeOptions.variant, "");
    const sizeClass = safeOptions.size === "xs" ? "skit-btn-xs" : "";
    /** @type {Record<string, string>} */
    const requiredAttrs = {};
    if (typeof safeOptions.pressed === "boolean") {
        requiredAttrs["aria-pressed"] = String(safeOptions.pressed);
    }
    if (typeof safeOptions.ariaLabel === "string" && safeOptions.ariaLabel.length > 0) {
        requiredAttrs["aria-label"] = safeOptions.ariaLabel;
    }

    const button = /** @type {HTMLButtonElement} */ (
        createElement(documentObject, "button", {
            attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
            className: composeClasses("skit-btn", variantClass, sizeClass, safeOptions.className),
            disabled: Boolean(safeOptions.disabled),
            title: safeOptions.title,
            type: "button",
        })
    );
    if (safeOptions.icon && typeof safeOptions.icon === "object" && "nodeType" in safeOptions.icon) {
        button.appendChild(safeOptions.icon);
    }
    if (typeof safeOptions.label === "string" && safeOptions.label.length > 0) {
        button.appendChild(createElement(documentObject, "span", { textContent: safeOptions.label }));
    }
    if (typeof safeOptions.onClick === "function") {
        attachOptionalSignalListener(button, "click", safeOptions.onClick, safeOptions.signal);
    }
    return button;
}

/**
 * Wraps a form control with a label, optional helper hint, and live validation error toggle.
 * Associates `<label for="...">` with `options.id` or `control.id` when non-empty.
 * @param {Document} documentObject DOM document factory.
 * @param {UiFieldOptions} options Field configuration and control element.
 * @returns {UiFieldHandle}
 */
export function createField(documentObject, options) {
    const safeOptions = options ?? { control: null, label: "" };
    const root = createElement(documentObject, "div", {
        attrs: filterStringAttrs(safeOptions.attrs),
        className: composeClasses("skit-field", safeOptions.className),
    });
    const labelNode = createElement(documentObject, "label", {
        className: "skit-field-label",
        textContent: String(safeOptions.label ?? ""),
    });
    const controlElement =
        safeOptions.control &&
        typeof safeOptions.control === "object" &&
        "nodeType" in safeOptions.control
            ? safeOptions.control
            : null;
    bindFieldLabelTarget(labelNode, controlElement, resolveFieldControlId(safeOptions, controlElement));
    root.appendChild(labelNode);
    if (controlElement !== null) {
        root.appendChild(controlElement);
    }
    if (typeof safeOptions.hint === "string" && safeOptions.hint.length > 0) {
        root.appendChild(
            createElement(documentObject, "div", {
                className: "skit-field-hint",
                textContent: safeOptions.hint,
            })
        );
    }
    const errorNode = createElement(documentObject, "div", {
        attrs: { role: "alert" },
        className: "skit-field-error",
        hidden: true,
    });
    root.appendChild(errorNode);

    const setError = (message) => {
        const hasError = typeof message === "string" && message.length > 0;
        errorNode.textContent = hasError ? message : "";
        errorNode.hidden = !hasError;
        if (controlElement?.classList) {
            controlElement.classList.toggle("skit-input-invalid", hasError);
        }
    };
    if (typeof safeOptions.error === "string" && safeOptions.error.length > 0) {
        setError(safeOptions.error);
    }

    return { errorNode, labelNode, root, setError };
}

/**
 * Builds a square monochrome icon button (`30px` default, `26px` `"sm"`, matching `STRAT-UI-013`).
 * @param {Document} documentObject DOM document factory.
 * @param {UiIconButtonOptions} options Icon button configuration.
 * @returns {HTMLButtonElement}
 */
export function createIconButton(documentObject, options) {
    const safeOptions = options ?? { ariaLabel: "" };
    /** @type {Record<string, string>} */
    const requiredAttrs = { "aria-label": String(safeOptions.ariaLabel ?? "") };
    if (typeof safeOptions.pressed === "boolean") {
        requiredAttrs["aria-pressed"] = String(safeOptions.pressed);
    }
    const button = /** @type {HTMLButtonElement} */ (
        createElement(documentObject, "button", {
            attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
            className: composeClasses(
                "skit-icon-btn",
                safeOptions.size === "sm" ? "skit-icon-btn-sm" : "",
                safeOptions.activeTab ? "skit-icon-btn-tab" : "",
                safeOptions.className
            ),
            disabled: Boolean(safeOptions.disabled),
            title: safeOptions.title ?? safeOptions.ariaLabel,
            type: "button",
        })
    );
    if (safeOptions.icon && typeof safeOptions.icon === "object" && "nodeType" in safeOptions.icon) {
        button.appendChild(safeOptions.icon);
    }
    if (typeof safeOptions.onClick === "function") {
        attachOptionalSignalListener(button, "click", safeOptions.onClick, safeOptions.signal);
    }
    return button;
}

/**
 * Builds a themed single-line text, search, number, URL, or email input (`STRAT-UI-011`, `013`).
 * @param {Document} documentObject DOM document factory.
 * @param {UiInputOptions} [options] Input configuration.
 * @returns {HTMLInputElement}
 */
export function createInput(documentObject, options = {}) {
    const safeOptions = options ?? {};
    const resolvedType =
        typeof safeOptions.type === "string" && ALLOWED_INPUT_TYPES.has(safeOptions.type)
            ? safeOptions.type
            : "text";
    /** @type {Record<string, string>} */
    const requiredAttrs = {};
    if (typeof safeOptions.ariaLabel === "string" && safeOptions.ariaLabel.length > 0) {
        requiredAttrs["aria-label"] = safeOptions.ariaLabel;
    }

    const input = /** @type {HTMLInputElement} */ (
        createElement(documentObject, "input", {
            attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
            className: composeClasses(
                "skit-input",
                safeOptions.mono ? "skit-mono" : "",
                safeOptions.invalid ? "skit-input-invalid" : "",
                safeOptions.className
            ),
            disabled: Boolean(safeOptions.disabled),
            placeholder: safeOptions.placeholder,
            title: safeOptions.title,
            type: resolvedType,
            value: safeOptions.value ?? "",
        })
    );
    if (safeOptions.readOnly === true) {
        input.readOnly = true;
    }
    if (typeof safeOptions.onInput === "function") {
        const onInput = safeOptions.onInput;
        attachOptionalSignalListener(
            input,
            "input",
            (event) => onInput(input.value, event),
            safeOptions.signal
        );
    }
    if (typeof safeOptions.onChange === "function") {
        const onChange = safeOptions.onChange;
        attachOptionalSignalListener(
            input,
            "change",
            (event) => onChange(input.value, event),
            safeOptions.signal
        );
    }
    return input;
}

/**
 * Builds a themed dropdown select matching WebKitGTK-safe `.select-input` styling (`STRAT-UI-013`).
 * @param {Document} documentObject DOM document factory.
 * @param {UiSelectOptions} options Select options and handler.
 * @returns {HTMLSelectElement}
 */
export function createSelect(documentObject, options) {
    const safeOptions = options ?? { options: [] };
    /** @type {Record<string, string>} */
    const requiredAttrs = {};
    if (typeof safeOptions.ariaLabel === "string" && safeOptions.ariaLabel.length > 0) {
        requiredAttrs["aria-label"] = safeOptions.ariaLabel;
    }
    const select = /** @type {HTMLSelectElement} */ (
        createElement(documentObject, "select", {
            attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
            className: composeClasses(
                "skit-select",
                safeOptions.invalid ? "skit-input-invalid" : "",
                safeOptions.className
            ),
            disabled: Boolean(safeOptions.disabled),
            title: safeOptions.title,
        })
    );

    const fragment = documentObject.createDocumentFragment();
    const choices = Array.isArray(safeOptions.options) ? safeOptions.options : [];
    for (const choice of choices) {
        if (!choice || typeof choice !== "object") {
            continue;
        }
        const optionElement = /** @type {HTMLOptionElement} */ (
            createElement(documentObject, "option", {
                disabled: Boolean(choice.disabled),
                textContent: String(choice.label ?? choice.value ?? ""),
                value: String(choice.value ?? ""),
            })
        );
        fragment.appendChild(optionElement);
    }
    select.appendChild(fragment);
    if (typeof safeOptions.value === "string") {
        select.value = safeOptions.value;
    }
    if (typeof safeOptions.onChange === "function") {
        const onChange = safeOptions.onChange;
        attachOptionalSignalListener(
            select,
            "change",
            (event) => onChange(select.value, event),
            safeOptions.signal
        );
    }
    return select;
}

/**
 * Builds a themed multiline textarea with optional LTR monospace code isolation (`STRAT-UI-007`).
 * @param {Document} documentObject DOM document factory.
 * @param {UiTextareaOptions} [options] Textarea configuration.
 * @returns {HTMLTextAreaElement}
 */
export function createTextarea(documentObject, options = {}) {
    const safeOptions = options ?? {};
    /** @type {Record<string, string>} */
    const requiredAttrs = {};
    if (typeof safeOptions.ariaLabel === "string" && safeOptions.ariaLabel.length > 0) {
        requiredAttrs["aria-label"] = safeOptions.ariaLabel;
    }
    if (typeof safeOptions.rows === "number" && Number.isSafeInteger(safeOptions.rows) && safeOptions.rows > 0) {
        requiredAttrs.rows = String(safeOptions.rows);
    }

    const textarea = /** @type {HTMLTextAreaElement} */ (
        createElement(documentObject, "textarea", {
            attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
            className: composeClasses(
                "skit-textarea",
                safeOptions.mono ? "skit-mono" : "",
                safeOptions.ltrCode ? "skit-code-ltr" : "",
                safeOptions.invalid ? "skit-input-invalid" : "",
                safeOptions.className
            ),
            disabled: Boolean(safeOptions.disabled),
            placeholder: safeOptions.placeholder,
            title: safeOptions.title,
            value: safeOptions.value ?? "",
        })
    );
    if (safeOptions.readOnly === true) {
        textarea.readOnly = true;
    }
    if (typeof safeOptions.onInput === "function") {
        const onInput = safeOptions.onInput;
        attachOptionalSignalListener(
            textarea,
            "input",
            (event) => onInput(textarea.value, event),
            safeOptions.signal
        );
    }
    return textarea;
}

/**
 * Builds an accessible `role="switch"` toggle control matching `STRAT-UI-013` geometry.
 * Synchronizes `disabled` and `aria-disabled="true"` on initial render and via `setDisabled`.
 * @param {Document} documentObject DOM document factory.
 * @param {UiToggleOptions} options Toggle switch configuration.
 * @returns {UiToggleHandle}
 */
export function createToggle(documentObject, options) {
    const safeOptions = options ?? {};
    let checked = Boolean(safeOptions.checked);

    const root = createElement(documentObject, "div", {
        attrs: filterStringAttrs(safeOptions.attrs),
        className: composeClasses("skit-toggle-row", safeOptions.className),
    });
    if (
        (typeof safeOptions.label === "string" && safeOptions.label.length > 0) ||
        (typeof safeOptions.description === "string" && safeOptions.description.length > 0)
    ) {
        const info = createElement(documentObject, "div", { className: "skit-toggle-info" });
        if (typeof safeOptions.label === "string" && safeOptions.label.length > 0) {
            info.appendChild(
                createElement(documentObject, "span", {
                    className: "skit-toggle-label",
                    textContent: safeOptions.label,
                })
            );
        }
        if (typeof safeOptions.description === "string" && safeOptions.description.length > 0) {
            info.appendChild(
                createElement(documentObject, "span", {
                    className: "skit-toggle-description",
                    textContent: safeOptions.description,
                })
            );
        }
        root.appendChild(info);
    }

    const button = /** @type {HTMLButtonElement} */ (
        createElement(documentObject, "button", {
            attrs: {
                "aria-checked": String(checked),
                "aria-label": String(safeOptions.ariaLabel ?? safeOptions.label ?? "Toggle"),
                role: "switch",
            },
            className: "skit-toggle",
            type: "button",
        })
    );
    button.appendChild(createElement(documentObject, "span", { className: "skit-toggle-thumb" }));

    const setChecked = (nextChecked) => {
        checked = Boolean(nextChecked);
        button.setAttribute("aria-checked", String(checked));
    };

    const setDisabled = (nextDisabled) => {
        const isDisabled = Boolean(nextDisabled);
        button.disabled = isDisabled;
        if (isDisabled) {
            button.setAttribute("aria-disabled", "true");
        } else {
            button.removeAttribute("aria-disabled");
        }
    };
    setDisabled(Boolean(safeOptions.disabled));

    attachOptionalSignalListener(
        button,
        "click",
        (event) => {
            if (button.disabled) {
                return;
            }
            setChecked(!checked);
            if (typeof safeOptions.onChange === "function") {
                safeOptions.onChange(checked, event);
            }
        },
        safeOptions.signal
    );
    root.appendChild(button);

    return {
        button,
        isChecked: () => checked,
        root,
        setChecked,
        setDisabled,
    };
}

/**
 * Extracts own string entries from a caller `attrs` map into a prototype-free object while
 * omitting null/undefined/non-string values and any keys reserved by `requiredAttrs` (case-insensitively).
 * @param {Readonly<Record<string, string | null | undefined>> | null | undefined} attrs Caller attribute map.
 * @param {Readonly<Record<string, string>> | null} [requiredAttrs] Required component attributes that always win.
 * @returns {Record<string, string>}
 */
export function filterStringAttrs(attrs, requiredAttrs = null) {
    /** @type {Set<string> | null} */
    let reservedNames = null;
    if (requiredAttrs && typeof requiredAttrs === "object") {
        reservedNames = new Set();
        for (const key of Object.keys(requiredAttrs)) {
            reservedNames.add(key.trim().toLowerCase());
        }
    }
    /** @type {Record<string, string>} */
    const filtered = Object.create(null);
    if (!attrs || typeof attrs !== "object") {
        return filtered;
    }
    for (const key of Object.keys(attrs)) {
        if (!Object.hasOwn(attrs, key)) {
            continue;
        }
        const value = attrs[key];
        if (typeof value !== "string") {
            continue;
        }
        const normalized = key.trim().toLowerCase();
        if (
            normalized === "__proto__" ||
            normalized === "constructor" ||
            normalized === "prototype"
        ) {
            continue;
        }
        if (reservedNames !== null && reservedNames.has(normalized)) {
            continue;
        }
        filtered[key] = value;
    }
    return filtered;
}

/**
 * Safely reads a mapped CSS modifier class from a frozen lookup table without prototype fallback.
 * @param {Readonly<Record<string, string>>} table Frozen class lookup table.
 * @param {unknown} key Candidate variant or tone key.
 * @param {string} fallback Default class string.
 * @returns {string}
 */
export function lookupMapValue(table, key, fallback) {
    if (typeof key === "string" && Object.hasOwn(table, key)) {
        return table[key];
    }
    return fallback;
}

/**
 * Associates a `<label>` with `controlId` via both `for` attribute and `htmlFor`, assigning
 * `control`'s `id` when absent so the association resolves cleanly.
 * @param {HTMLElement} labelNode Field label element.
 * @param {HTMLElement | null} controlElement Optional form control element.
 * @param {string} controlId Resolved non-empty control identifier.
 */
function bindFieldLabelTarget(labelNode, controlElement, controlId) {
    if (controlId.length === 0) {
        return;
    }
    labelNode.setAttribute("for", controlId);
    const labelElement = /** @type {HTMLLabelElement} */ (labelNode);
    if (!("htmlFor" in labelElement) || labelElement.htmlFor !== controlId) {
        labelElement.htmlFor = controlId;
    }
    if (controlElement !== null && readElementId(controlElement).length === 0) {
        controlElement.setAttribute("id", controlId);
    }
}

/**
 * Reads an element's trimmed `id` from its reflected property or content attribute.
 * @param {HTMLElement} element Candidate DOM element.
 * @returns {string}
 */
function readElementId(element) {
    const propertyId = typeof element.id === "string" ? element.id.trim() : "";
    if (propertyId.length > 0) {
        return propertyId;
    }
    const attributeId =
        typeof element.getAttribute === "function" ? element.getAttribute("id") : null;
    return typeof attributeId === "string" ? attributeId.trim() : "";
}

/**
 * Resolves the target control identifier for `createField` from `control.id` or `options.id`.
 * @param {UiFieldOptions} options Field options.
 * @param {HTMLElement | null} controlElement Form control element.
 * @returns {string}
 */
function resolveFieldControlId(options, controlElement) {
    const controlId = controlElement !== null ? readElementId(controlElement) : "";
    if (controlId.length > 0) {
        return controlId;
    }
    return typeof options.id === "string" ? options.id.trim() : "";
}
