// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Composable, safe-DOM `STRAT-UI` component builders (`context.ui.components`) giving plugins
 * consistent Stratomicon look-and-feel out of the box while remaining freely customizable and
 * extensible via plugin-prefixed classes, slots, and standard DOM nodes.
 */

import {
    appendChildren,
    composeClasses,
    createElement,
    replaceChildrenSafe,
} from "./dom_helpers.js";

const ALLOWED_INPUT_TYPES = new Set(["email", "number", "search", "text", "url"]);
const BADGE_TONE_CLASSES = Object.freeze({
    accent: "skit-badge-accent",
    danger: "skit-badge-danger",
    neutral: "",
    success: "skit-badge-success",
    template: "skit-badge-template",
    warn: "skit-badge-warn",
});
const BANNER_TONE_CLASSES = Object.freeze({
    danger: "skit-banner-danger",
    info: "skit-banner-info",
    success: "skit-banner-success",
    warn: "skit-banner-warn",
});
const BUTTON_VARIANT_CLASSES = Object.freeze({
    danger: "skit-btn-danger",
    "danger-solid": "skit-btn-danger-solid",
    default: "",
    ghost: "skit-btn-ghost",
    "ghost-danger": "skit-btn-ghost skit-btn-ghost-danger",
    primary: "skit-btn-primary",
    solid: "skit-btn-solid",
});
const CARD_PADDING_CLASSES = Object.freeze({
    md: "",
    none: "skit-card-flush",
    sm: "skit-card-compact",
});
const SURFACE_PLANE_CLASSES = Object.freeze({
    chrome: "skit-surface-chrome",
    contained: "skit-surface-contained",
    surface: "skit-surface-base",
    workspace: "skit-surface-workspace",
});

/**
 * Builds a semantic pill badge or monospace micro chip (`STRAT-UI-008`, `STRAT-UI-013`).
 * @param {Document} documentObject DOM document factory.
 * @param {UiBadgeOptions} options Badge configuration.
 * @returns {HTMLElement}
 */
export function createBadge(documentObject, options) {
    const safeOptions = options ?? { label: "" };
    const toneClass = lookupMapValue(BADGE_TONE_CLASSES, safeOptions.tone, "");
    const shapeClass = safeOptions.mono ? "skit-chip" : "skit-badge";
    return createElement(documentObject, "span", {
        attrs: safeOptions.attrs,
        className: composeClasses(
            shapeClass,
            toneClass,
            safeOptions.tabular ? "skit-tabular" : "",
            safeOptions.className
        ),
        textContent: String(safeOptions.label ?? ""),
        title: safeOptions.title,
    });
}

/**
 * Builds a semantic notice banner using paired Ink and Tint tokens (`STRAT-UI-005`).
 * @param {Document} documentObject DOM document factory.
 * @param {UiBannerOptions} options Banner configuration.
 * @returns {HTMLElement}
 */
export function createBanner(documentObject, options) {
    const safeOptions = options ?? {};
    const toneClass = lookupMapValue(BANNER_TONE_CLASSES, safeOptions.tone, "skit-banner-info");
    const root = createElement(documentObject, "div", {
        attrs: {
            role: safeOptions.tone === "danger" ? "alert" : "status",
            ...safeOptions.attrs,
        },
        className: composeClasses("skit-banner", toneClass, safeOptions.className),
    });

    const content = createElement(documentObject, "div", { className: "skit-banner-content" });
    if (typeof safeOptions.title === "string" && safeOptions.title.length > 0) {
        content.appendChild(
            createElement(documentObject, "div", {
                className: "skit-banner-title",
                textContent: safeOptions.title,
            })
        );
    }
    if (typeof safeOptions.message === "string" && safeOptions.message.length > 0) {
        content.appendChild(
            createElement(documentObject, "div", {
                className: "skit-banner-message",
                textContent: safeOptions.message,
            })
        );
    }
    if (safeOptions.children !== undefined && safeOptions.children !== null) {
        appendChildren(documentObject, content, safeOptions.children);
    }
    root.appendChild(content);

    if (safeOptions.actions !== undefined && safeOptions.actions !== null) {
        const actions = createElement(documentObject, "div", { className: "skit-banner-actions" });
        appendChildren(documentObject, actions, safeOptions.actions);
        root.appendChild(actions);
    }
    return root;
}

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
    const extraAttrs = {};
    if (typeof safeOptions.pressed === "boolean") {
        extraAttrs["aria-pressed"] = String(safeOptions.pressed);
    }
    if (typeof safeOptions.ariaLabel === "string" && safeOptions.ariaLabel.length > 0) {
        extraAttrs["aria-label"] = safeOptions.ariaLabel;
    }

    const button = /** @type {HTMLButtonElement} */ (
        createElement(documentObject, "button", {
            attrs: { ...extraAttrs, ...safeOptions.attrs },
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
        button.addEventListener("click", safeOptions.onClick, { signal: safeOptions.signal });
    }
    return button;
}

/**
 * Builds a contained flat surface card (`Plane 2`, zero resting drop shadow per `STRAT-UI-009`).
 * @param {Document} documentObject DOM document factory.
 * @param {UiCardOptions} [options] Card options and child slots.
 * @returns {HTMLElement}
 */
export function createCard(documentObject, options = {}) {
    const safeOptions = options ?? {};
    const paddingClass = lookupMapValue(CARD_PADDING_CLASSES, safeOptions.padding, "");
    /** @type {Record<string, string>} */
    const stateAttrs = {};
    if (typeof safeOptions.selected === "boolean") {
        stateAttrs["data-selected"] = String(safeOptions.selected);
    }
    const root = createElement(documentObject, "div", {
        attrs: { ...stateAttrs, ...safeOptions.attrs },
        className: composeClasses(
            "skit-card",
            paddingClass,
            safeOptions.interactive ? "skit-card-interactive" : "",
            safeOptions.className
        ),
    });
    if (safeOptions.header !== undefined && safeOptions.header !== null) {
        const header = createElement(documentObject, "div", { className: "skit-card-header" });
        appendChildren(documentObject, header, safeOptions.header);
        root.appendChild(header);
    }
    if (safeOptions.children !== undefined && safeOptions.children !== null) {
        appendChildren(documentObject, root, safeOptions.children);
    }
    if (safeOptions.footer !== undefined && safeOptions.footer !== null) {
        const footer = createElement(documentObject, "div", { className: "skit-card-footer" });
        appendChildren(documentObject, footer, safeOptions.footer);
        root.appendChild(footer);
    }
    return root;
}

/**
 * Builds a centered empty-state view for panels, search results, or blank viewports.
 * @param {Document} documentObject DOM document factory.
 * @param {UiEmptyStateOptions} options Empty-state content and optional actions.
 * @returns {HTMLElement}
 */
export function createEmptyState(documentObject, options) {
    const safeOptions = options ?? { title: "" };
    const root = createElement(documentObject, "div", {
        attrs: safeOptions.attrs,
        className: composeClasses("skit-empty-state", safeOptions.className),
    });
    if (safeOptions.icon && typeof safeOptions.icon === "object" && "nodeType" in safeOptions.icon) {
        const iconWrap = createElement(documentObject, "div", { className: "skit-empty-icon" });
        iconWrap.appendChild(safeOptions.icon);
        root.appendChild(iconWrap);
    }
    if (typeof safeOptions.title === "string" && safeOptions.title.length > 0) {
        root.appendChild(
            createElement(documentObject, "h3", {
                className: "skit-empty-title",
                textContent: safeOptions.title,
            })
        );
    }
    if (typeof safeOptions.description === "string" && safeOptions.description.length > 0) {
        root.appendChild(
            createElement(documentObject, "p", {
                className: "skit-empty-description",
                textContent: safeOptions.description,
            })
        );
    }
    if (safeOptions.actions !== undefined && safeOptions.actions !== null) {
        const actions = createElement(documentObject, "div", { className: "skit-empty-actions" });
        appendChildren(documentObject, actions, safeOptions.actions);
        root.appendChild(actions);
    }
    return root;
}

/**
 * Wraps a form control with a label, optional helper hint, and live validation error toggle.
 * @param {Document} documentObject DOM document factory.
 * @param {UiFieldOptions} options Field configuration and control element.
 * @returns {UiFieldHandle}
 */
export function createField(documentObject, options) {
    const safeOptions = options ?? { control: null, label: "" };
    const root = createElement(documentObject, "div", {
        attrs: safeOptions.attrs,
        className: composeClasses("skit-field", safeOptions.className),
    });
    const labelNode = createElement(documentObject, "label", {
        className: "skit-field-label",
        textContent: String(safeOptions.label ?? ""),
    });
    root.appendChild(labelNode);
    if (safeOptions.control && typeof safeOptions.control === "object" && "nodeType" in safeOptions.control) {
        root.appendChild(safeOptions.control);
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
        if (safeOptions.control?.classList) {
            safeOptions.control.classList.toggle("skit-input-invalid", hasError);
        }
    };
    if (typeof safeOptions.error === "string" && safeOptions.error.length > 0) {
        setError(safeOptions.error);
    }

    return { errorNode, labelNode, root, setError };
}

/**
 * Builds a `STRAT-UI-014` Archetype 5 Canonical Framed Card with a `--surface` header strip,
 * monospace identity chip, right action slot, `--surface-alt` body, and optional footer.
 * Set `embeddedInBlockCard: true` inside `.nom` block handlers calling `nom.onRegisterCardChrome("framed")`
 * so the outer `.block-card-framed` owns the single border without double borders.
 * @param {Document} documentObject DOM document factory.
 * @param {UiFramedCardOptions} [options] Framed card configuration.
 * @returns {UiFramedCardHandle}
 */
export function createFramedCard(documentObject, options = {}) {
    const safeOptions = options ?? {};
    const embedded = Boolean(safeOptions.embeddedInBlockCard);
    const root = createElement(documentObject, "div", {
        attrs: safeOptions.attrs,
        className: composeClasses(
            embedded ? "skit-framed-embedded" : "skit-framed",
            safeOptions.className
        ),
    });
    const inner = createElement(documentObject, "div", { className: "skit-framed-inner" });
    const headerNode = createElement(documentObject, "div", { className: "skit-framed-header" });
    const chipNode = createElement(documentObject, "span", {
        className: "skit-framed-chip",
        hidden: typeof safeOptions.chip !== "string" || safeOptions.chip.length === 0,
        textContent: typeof safeOptions.chip === "string" ? safeOptions.chip : "",
    });
    const actionsNode = createElement(documentObject, "div", { className: "skit-framed-actions" });
    if (safeOptions.actions !== undefined && safeOptions.actions !== null) {
        appendChildren(documentObject, actionsNode, safeOptions.actions);
    }
    headerNode.append(chipNode, actionsNode);

    const bodyNode = createElement(documentObject, "div", { className: "skit-framed-body" });
    if (safeOptions.body !== undefined && safeOptions.body !== null) {
        appendChildren(documentObject, bodyNode, safeOptions.body);
    }

    const footerNode = createElement(documentObject, "div", {
        className: "skit-framed-footer",
        hidden: safeOptions.footer === undefined || safeOptions.footer === null,
    });
    if (safeOptions.footer !== undefined && safeOptions.footer !== null) {
        appendChildren(documentObject, footerNode, safeOptions.footer);
    }

    inner.append(headerNode, bodyNode, footerNode);
    root.appendChild(inner);

    return {
        actionsNode,
        bodyNode,
        chipNode,
        footerNode,
        headerNode,
        root,
        setChip(label) {
            const text = typeof label === "string" ? label : "";
            chipNode.textContent = text;
            chipNode.hidden = text.length === 0;
        },
        setFooter(content) {
            const empty =
                content === null ||
                content === undefined ||
                content === false ||
                (typeof content === "string" && content.length === 0);
            replaceChildrenSafe(documentObject, footerNode, empty ? null : content);
            footerNode.hidden = empty;
        },
    };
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
    const attrs = { "aria-label": String(safeOptions.ariaLabel ?? "") };
    if (typeof safeOptions.pressed === "boolean") {
        attrs["aria-pressed"] = String(safeOptions.pressed);
    }
    const button = /** @type {HTMLButtonElement} */ (
        createElement(documentObject, "button", {
            attrs: { ...attrs, ...safeOptions.attrs },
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
        button.addEventListener("click", safeOptions.onClick, { signal: safeOptions.signal });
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
    const attrs = {};
    if (typeof safeOptions.ariaLabel === "string" && safeOptions.ariaLabel.length > 0) {
        attrs["aria-label"] = safeOptions.ariaLabel;
    }

    const input = /** @type {HTMLInputElement} */ (
        createElement(documentObject, "input", {
            attrs: { ...attrs, ...safeOptions.attrs },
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
        input.addEventListener("input", (event) => safeOptions.onInput(input.value, event), {
            signal: safeOptions.signal,
        });
    }
    if (typeof safeOptions.onChange === "function") {
        input.addEventListener("change", (event) => safeOptions.onChange(input.value, event), {
            signal: safeOptions.signal,
        });
    }
    return input;
}

/**
 * Builds an interactive selectable list/tree row integrating with `context.ui.selection`.
 * @param {Document} documentObject DOM document factory.
 * @param {UiListRowOptions} options List row content and state.
 * @returns {HTMLElement}
 */
export function createListRow(documentObject, options) {
    const safeOptions = options ?? { title: "" };
    /** @type {Record<string, string>} */
    const attrs = {
        "aria-selected": String(Boolean(safeOptions.selected)),
        "data-cursor": String(Boolean(safeOptions.cursor)),
        "data-selected": String(Boolean(safeOptions.selected)),
        role: "option",
    };
    const row = createElement(documentObject, "div", {
        attrs: { ...attrs, ...safeOptions.attrs },
        className: composeClasses(
            "skit-list-row",
            safeOptions.disabled ? "skit-list-row-disabled" : "",
            safeOptions.className
        ),
        title: safeOptions.titleTooltip,
    });
    if (safeOptions.leading !== undefined && safeOptions.leading !== null) {
        const leading = createElement(documentObject, "span", { className: "skit-list-row-leading" });
        appendChildren(documentObject, leading, safeOptions.leading);
        row.appendChild(leading);
    }
    const textWrap = createElement(documentObject, "div", { className: "skit-list-row-main" });
    textWrap.appendChild(
        createElement(documentObject, "span", {
            className: "skit-list-row-title",
            textContent: String(safeOptions.title ?? ""),
        })
    );
    if (typeof safeOptions.subtitle === "string" && safeOptions.subtitle.length > 0) {
        textWrap.appendChild(
            createElement(documentObject, "span", {
                className: "skit-list-row-subtitle",
                textContent: safeOptions.subtitle,
            })
        );
    }
    row.appendChild(textWrap);
    if (safeOptions.trailing !== undefined && safeOptions.trailing !== null) {
        const trailing = createElement(documentObject, "span", {
            className: "skit-list-row-trailing",
        });
        appendChildren(documentObject, trailing, safeOptions.trailing);
        row.appendChild(trailing);
    }
    if (typeof safeOptions.onClick === "function" && !safeOptions.disabled) {
        row.addEventListener("click", safeOptions.onClick, { signal: safeOptions.signal });
    }
    return row;
}

/**
 * Builds a titled settings or panel section with optional description, header actions, and body slot.
 * @param {Document} documentObject DOM document factory.
 * @param {UiSectionOptions} options Section configuration.
 * @returns {UiSectionHandle}
 */
export function createSection(documentObject, options) {
    const safeOptions = options ?? {};
    const root = createElement(documentObject, "section", {
        attrs: safeOptions.attrs,
        className: composeClasses("skit-section", safeOptions.className),
    });
    const headerNode = createElement(documentObject, "div", { className: "skit-section-header" });
    const headingGroup = createElement(documentObject, "div", { className: "skit-section-heading" });
    if (typeof safeOptions.title === "string" && safeOptions.title.length > 0) {
        headingGroup.appendChild(
            createElement(documentObject, "h3", {
                className: "skit-section-title",
                textContent: safeOptions.title,
            })
        );
    }
    if (typeof safeOptions.description === "string" && safeOptions.description.length > 0) {
        headingGroup.appendChild(
            createElement(documentObject, "p", {
                className: "skit-section-description",
                textContent: safeOptions.description,
            })
        );
    }
    headerNode.appendChild(headingGroup);
    if (safeOptions.actions !== undefined && safeOptions.actions !== null) {
        const actions = createElement(documentObject, "div", { className: "skit-section-actions" });
        appendChildren(documentObject, actions, safeOptions.actions);
        headerNode.appendChild(actions);
    }
    root.appendChild(headerNode);

    const bodyNode = createElement(documentObject, "div", { className: "skit-section-body" });
    if (safeOptions.children !== undefined && safeOptions.children !== null) {
        appendChildren(documentObject, bodyNode, safeOptions.children);
    }
    root.appendChild(bodyNode);
    return { bodyNode, headerNode, root };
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
    const attrs = {};
    if (typeof safeOptions.ariaLabel === "string" && safeOptions.ariaLabel.length > 0) {
        attrs["aria-label"] = safeOptions.ariaLabel;
    }
    const select = /** @type {HTMLSelectElement} */ (
        createElement(documentObject, "select", {
            attrs: { ...attrs, ...safeOptions.attrs },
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
        const optionEl = /** @type {HTMLOptionElement} */ (
            createElement(documentObject, "option", {
                disabled: Boolean(choice.disabled),
                textContent: String(choice.label ?? choice.value ?? ""),
                value: String(choice.value ?? ""),
            })
        );
        fragment.appendChild(optionEl);
    }
    select.appendChild(fragment);
    if (typeof safeOptions.value === "string") {
        select.value = safeOptions.value;
    }
    if (typeof safeOptions.onChange === "function") {
        select.addEventListener("change", (event) => safeOptions.onChange(select.value, event), {
            signal: safeOptions.signal,
        });
    }
    return select;
}

/**
 * Builds a polarity-aware neutral plane container (`workspace`, `chrome`, `surface`, or `contained`).
 * @param {Document} documentObject DOM document factory.
 * @param {UiSurfaceOptions} [options] Surface plane configuration.
 * @returns {HTMLElement}
 */
export function createSurface(documentObject, options = {}) {
    const safeOptions = options ?? {};
    const planeClass = lookupMapValue(
        SURFACE_PLANE_CLASSES,
        safeOptions.plane,
        "skit-surface-workspace"
    );
    return createElement(documentObject, "div", {
        attrs: safeOptions.attrs,
        children: safeOptions.children,
        className: composeClasses("skit-surface", planeClass, safeOptions.className),
    });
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
    const attrs = {};
    if (typeof safeOptions.ariaLabel === "string" && safeOptions.ariaLabel.length > 0) {
        attrs["aria-label"] = safeOptions.ariaLabel;
    }
    if (Number.isSafeInteger(safeOptions.rows) && safeOptions.rows > 0) {
        attrs.rows = String(safeOptions.rows);
    }

    const textarea = /** @type {HTMLTextAreaElement} */ (
        createElement(documentObject, "textarea", {
            attrs: { ...attrs, ...safeOptions.attrs },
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
        textarea.addEventListener("input", (event) => safeOptions.onInput(textarea.value, event), {
            signal: safeOptions.signal,
        });
    }
    return textarea;
}

/**
 * Builds an accessible `role="switch"` toggle control matching `STRAT-UI-013` geometry.
 * @param {Document} documentObject DOM document factory.
 * @param {UiToggleOptions} options Toggle switch configuration.
 * @returns {UiToggleHandle}
 */
export function createToggle(documentObject, options) {
    const safeOptions = options ?? {};
    let checked = Boolean(safeOptions.checked);

    const root = createElement(documentObject, "div", {
        attrs: safeOptions.attrs,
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
            disabled: Boolean(safeOptions.disabled),
            type: "button",
        })
    );
    button.appendChild(createElement(documentObject, "span", { className: "skit-toggle-thumb" }));

    const setChecked = (nextChecked) => {
        checked = Boolean(nextChecked);
        button.setAttribute("aria-checked", String(checked));
    };

    button.addEventListener(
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
        { signal: safeOptions.signal }
    );
    root.appendChild(button);

    return {
        button,
        isChecked: () => checked,
        root,
        setChecked,
    };
}

/**
 * Builds a horizontal toolbar bar with `left`, `center`, and `right` alignment slots.
 * @param {Document} documentObject DOM document factory.
 * @param {UiToolbarOptions} [options] Toolbar slots and classes.
 * @returns {HTMLElement}
 */
export function createToolbar(documentObject, options = {}) {
    const safeOptions = options ?? {};
    const root = createElement(documentObject, "div", {
        attrs: { role: "toolbar", ...safeOptions.attrs },
        className: composeClasses("skit-toolbar", safeOptions.className),
    });
    if (safeOptions.left !== undefined && safeOptions.left !== null) {
        const leftGroup = createElement(documentObject, "div", {
            className: "skit-toolbar-group skit-toolbar-left",
        });
        appendChildren(documentObject, leftGroup, safeOptions.left);
        root.appendChild(leftGroup);
    }
    if (safeOptions.center !== undefined && safeOptions.center !== null) {
        const centerGroup = createElement(documentObject, "div", {
            className: "skit-toolbar-group skit-toolbar-center",
        });
        appendChildren(documentObject, centerGroup, safeOptions.center);
        root.appendChild(centerGroup);
    }
    if (safeOptions.right !== undefined && safeOptions.right !== null) {
        const rightGroup = createElement(documentObject, "div", {
            className: "skit-toolbar-group skit-toolbar-right",
        });
        appendChildren(documentObject, rightGroup, safeOptions.right);
        root.appendChild(rightGroup);
    }
    return root;
}

/**
 * Safely reads a mapped CSS modifier class from a frozen lookup table without prototype fallback.
 * @param {Readonly<Record<string, string>>} table Frozen class lookup table.
 * @param {unknown} key Candidate variant or tone key.
 * @param {string} fallback Default class string.
 * @returns {string}
 */
function lookupMapValue(table, key, fallback) {
    if (typeof key === "string" && Object.hasOwn(table, key)) {
        return table[key];
    }
    return fallback;
}
