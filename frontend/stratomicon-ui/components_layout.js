// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Structural and presentational safe-DOM `STRAT-UI` layout component builders (`Badge`, `Banner`,
 * `Card`, `EmptyState`, `FramedCard`, `ListRow`, `Section`, `Surface`, `Toolbar`).
 */

import { filterStringAttrs, lookupMapValue } from "./components_controls.js";
import {
    appendChildren,
    attachOptionalSignalListener,
    composeClasses,
    createElement,
    replaceChildrenSafe,
} from "./dom_helpers.js";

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
        attrs: filterStringAttrs(safeOptions.attrs),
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
    const requiredAttrs = {
        role: safeOptions.tone === "danger" ? "alert" : "status",
    };
    const root = createElement(documentObject, "div", {
        attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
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
 * Builds a contained flat surface card (`Plane 2`, zero resting drop shadow per `STRAT-UI-009`).
 * @param {Document} documentObject DOM document factory.
 * @param {UiCardOptions} [options] Card options and child slots.
 * @returns {HTMLElement}
 */
export function createCard(documentObject, options = {}) {
    const safeOptions = options ?? {};
    const paddingClass = lookupMapValue(CARD_PADDING_CLASSES, safeOptions.padding, "");
    /** @type {Record<string, string>} */
    const requiredAttrs = {};
    if (typeof safeOptions.selected === "boolean") {
        requiredAttrs["data-selected"] = String(safeOptions.selected);
    }
    const root = createElement(documentObject, "div", {
        attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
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
        attrs: filterStringAttrs(safeOptions.attrs),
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
        attrs: filterStringAttrs(safeOptions.attrs),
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
 * Builds an interactive selectable list/tree row integrating with `context.ui.selection`.
 * @param {Document} documentObject DOM document factory.
 * @param {UiListRowOptions} options List row content and state.
 * @returns {HTMLElement}
 */
export function createListRow(documentObject, options) {
    const safeOptions = options ?? { title: "" };
    /** @type {Record<string, string>} */
    const requiredAttrs = {
        "aria-selected": String(Boolean(safeOptions.selected)),
        "data-cursor": String(Boolean(safeOptions.cursor)),
        "data-selected": String(Boolean(safeOptions.selected)),
        role: "option",
    };
    if (safeOptions.disabled) {
        requiredAttrs["aria-disabled"] = "true";
    }
    const row = createElement(documentObject, "div", {
        attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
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
        attachOptionalSignalListener(row, "click", safeOptions.onClick, safeOptions.signal);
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
        attrs: filterStringAttrs(safeOptions.attrs),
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
        attrs: filterStringAttrs(safeOptions.attrs),
        children: safeOptions.children,
        className: composeClasses("skit-surface", planeClass, safeOptions.className),
    });
}

/**
 * Builds a horizontal toolbar bar with `left`, `center`, and `right` alignment slots.
 * @param {Document} documentObject DOM document factory.
 * @param {UiToolbarOptions} [options] Toolbar slots and classes.
 * @returns {HTMLElement}
 */
export function createToolbar(documentObject, options = {}) {
    const safeOptions = options ?? {};
    const requiredAttrs = { role: "toolbar" };
    const root = createElement(documentObject, "div", {
        attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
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
