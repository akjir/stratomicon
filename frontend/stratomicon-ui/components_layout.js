// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Structural and presentational safe-DOM `STRAT-UI` layout component builders (`Badge`, `Banner`,
 * `Card`, `EmptyState`, `FramedCard`, `ListRow`, `ProgressBar`, `Section`, `Surface`, `Tabs`,
 * `Toolbar`).
 */

import { filterStringAttrs, lookupMapValue } from "./components_controls.js";
import {
    appendChildren,
    attachOptionalSignalListener,
    clampNumber,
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
    sm: "skit-card-sm",
});
const DEFAULT_PROGRESS_MAX = 100;
const PROGRESS_TONE_CLASSES = Object.freeze({
    accent: "",
    danger: "skit-progress-danger",
    success: "skit-progress-success",
    warn: "skit-progress-warn",
});
const PROGRESS_TONE_CLASS_VALUES = Object.freeze([
    "skit-progress-danger",
    "skit-progress-success",
    "skit-progress-warn",
]);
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
        className: composeClasses(
            "skit-empty-state",
            safeOptions.compact === true ? "skit-empty-state-compact" : "",
            safeOptions.className
        ),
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
 * Builds an accessible determinate or indeterminate progress bar using Tier 2 tone tokens.
 * @param {Document} documentObject DOM document factory.
 * @param {UiProgressBarOptions} [options] Progress bar configuration.
 * @returns {UiProgressBarHandle}
 */
export function createProgressBar(documentObject, options = {}) {
    const safeOptions = options ?? {};
    let currentMax = resolveValidProgressMax(safeOptions.max);
    const explicitAriaLabel =
        typeof safeOptions.ariaLabel === "string" && safeOptions.ariaLabel.length > 0
            ? safeOptions.ariaLabel
            : null;

    const root = createElement(documentObject, "div", {
        attrs: filterStringAttrs(safeOptions.attrs),
        className: composeClasses("skit-progress", safeOptions.className),
    });

    const headerNode = createElement(documentObject, "div", {
        className: "skit-progress-header",
        hidden: true,
    });
    const labelNode = createElement(documentObject, "span", { className: "skit-progress-label" });
    headerNode.appendChild(labelNode);

    /** @type {Record<string, string>} */
    const trackAttrs = {
        "aria-valuemax": String(currentMax),
        "aria-valuemin": "0",
        role: "progressbar",
    };
    if (explicitAriaLabel !== null) {
        trackAttrs["aria-label"] = explicitAriaLabel;
    }
    const track = createElement(documentObject, "div", {
        attrs: trackAttrs,
        className: "skit-progress-track",
    });
    const fill = createElement(documentObject, "div", { className: "skit-progress-fill" });
    track.appendChild(fill);
    root.append(headerNode, track);

    const setLabel = (nextLabel) => {
        const text = typeof nextLabel === "string" ? nextLabel : "";
        labelNode.textContent = text;
        headerNode.hidden = text.length === 0;
        if (explicitAriaLabel === null) {
            if (text.length > 0) {
                track.setAttribute("aria-label", text);
            } else {
                track.removeAttribute("aria-label");
            }
        }
    };

    const setTone = (nextTone) => {
        for (const toneClass of PROGRESS_TONE_CLASS_VALUES) {
            root.classList.remove(toneClass);
        }
        const resolvedClass = lookupMapValue(PROGRESS_TONE_CLASSES, nextTone, "");
        if (resolvedClass.length > 0) {
            root.classList.add(resolvedClass);
        }
    };

    const setValue = (nextValue, nextMax) => {
        if (nextMax !== undefined) {
            currentMax = resolveValidProgressMax(nextMax);
            track.setAttribute("aria-valuemax", String(currentMax));
        }
        if (typeof nextValue === "number" && Number.isFinite(nextValue)) {
            const clamped = clampNumber(nextValue, 0, currentMax);
            const ratio = Math.round((clamped / currentMax) * 10_000) / 10_000;
            track.setAttribute("aria-valuenow", String(clamped));
            fill.classList.remove("skit-progress-indeterminate");
            fill.style.transform = `scaleX(${ratio})`;
            return;
        }
        track.removeAttribute("aria-valuenow");
        fill.style.transform = "";
        fill.classList.add("skit-progress-indeterminate");
    };

    setLabel(safeOptions.label);
    setTone(safeOptions.tone ?? "accent");
    setValue(safeOptions.value);

    return { root, setLabel, setTone, setValue };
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
 * Builds an accessible `role="tablist"` strip (`tabs` or `segmented` variant) with roving
 * `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard navigation skipping disabled tabs.
 * @param {Document} documentObject DOM document factory.
 * @param {UiTabsOptions} options Tab strip configuration.
 * @returns {UiTabsHandle}
 */
export function createTabs(documentObject, options) {
    const safeOptions = options ?? { tabs: [] };
    /** @type {Record<string, string>} */
    const requiredAttrs = { role: "tablist" };
    if (typeof safeOptions.ariaLabel === "string" && safeOptions.ariaLabel.length > 0) {
        requiredAttrs["aria-label"] = safeOptions.ariaLabel;
    }
    const root = createElement(documentObject, "div", {
        attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
        className: composeClasses(
            "skit-tabs",
            safeOptions.variant === "segmented" ? "skit-tabs-segmented" : "",
            safeOptions.className
        ),
    });

    /** @type {Map<string, { button: HTMLButtonElement, disabled: boolean, id: string }>} */
    const entriesById = new Map();
    /** @type {Map<Element, { button: HTMLButtonElement, disabled: boolean, id: string }>} */
    const entriesByButton = new Map();
    /** @type {Array<{ button: HTMLButtonElement, disabled: boolean, id: string }>} */
    const enabledEntries = [];
    const fragment = documentObject.createDocumentFragment();
    const rawTabs = Array.isArray(safeOptions.tabs) ? safeOptions.tabs : [];

    for (const tab of rawTabs) {
        if (!tab || typeof tab !== "object" || typeof tab.id !== "string" || tab.id.length === 0) {
            continue;
        }
        if (entriesById.has(tab.id)) {
            continue;
        }
        const isDisabled = Boolean(tab.disabled);
        /** @type {Record<string, string>} */
        const buttonAttrs = {
            "aria-selected": "false",
            "data-tab-id": tab.id,
            role: "tab",
            tabindex: "-1",
        };
        if (isDisabled) {
            buttonAttrs["aria-disabled"] = "true";
        }
        const button = /** @type {HTMLButtonElement} */ (
            createElement(documentObject, "button", {
                attrs: buttonAttrs,
                className: "skit-tab",
                disabled: isDisabled,
                type: "button",
            })
        );
        if (tab.icon && typeof tab.icon === "object" && "nodeType" in tab.icon) {
            button.appendChild(tab.icon);
        }
        button.appendChild(
            createElement(documentObject, "span", {
                className: "skit-tab-label",
                textContent: String(tab.label ?? tab.id),
            })
        );
        if (typeof tab.badge === "string" && tab.badge.length > 0) {
            button.appendChild(
                createElement(documentObject, "span", {
                    className: "skit-tab-badge",
                    textContent: tab.badge,
                })
            );
        }
        const entry = { button, disabled: isDisabled, id: tab.id };
        entriesById.set(tab.id, entry);
        entriesByButton.set(button, entry);
        if (!isDisabled) {
            enabledEntries.push(entry);
        }
        fragment.appendChild(button);
    }
    root.appendChild(fragment);

    /** @type {string | null} */
    let activeId = null;
    const syncSelectionAttributes = () => {
        for (const entry of entriesById.values()) {
            const isSelected = entry.id === activeId && !entry.disabled;
            entry.button.setAttribute("aria-selected", String(isSelected));
            entry.button.setAttribute("tabindex", isSelected ? "0" : "-1");
        }
    };

    const activateTab = (candidateId, emitChange) => {
        if (typeof candidateId !== "string") {
            return;
        }
        const target = entriesById.get(candidateId);
        if (!target || target.disabled) {
            return;
        }
        const changed = activeId !== target.id;
        activeId = target.id;
        syncSelectionAttributes();
        if (emitChange && changed && typeof safeOptions.onChange === "function") {
            safeOptions.onChange(target.id);
        }
    };

    const initialTarget =
        typeof safeOptions.activeId === "string" ? entriesById.get(safeOptions.activeId) : null;
    if (initialTarget && !initialTarget.disabled) {
        activeId = initialTarget.id;
    } else if (enabledEntries.length > 0) {
        activeId = enabledEntries[0].id;
    }
    syncSelectionAttributes();

    const localController = new AbortController();
    const externalSignal = isAbortSignalLike(safeOptions.signal) ? safeOptions.signal : null;
    let disposed = false;

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        if (externalSignal !== null) {
            externalSignal.removeEventListener("abort", onExternalAbort);
        }
        localController.abort();
    };

    const onExternalAbort = () => {
        dispose();
    };

    if (externalSignal?.aborted) {
        dispose();
    } else {
        if (externalSignal !== null) {
            externalSignal.addEventListener("abort", onExternalAbort, { once: true });
        }
        attachOptionalSignalListener(
            root,
            "click",
            (event) => {
                const targetElement = /** @type {{ closest?: (selector: string) => Element | null } | null} */ (
                    event?.target ?? null
                );
                const tabButton = targetElement?.closest?.('[role="tab"]') ?? null;
                const entry = tabButton !== null ? entriesByButton.get(tabButton) : null;
                if (entry && !entry.disabled) {
                    activateTab(entry.id, true);
                }
            },
            localController.signal
        );
        attachOptionalSignalListener(
            root,
            "keydown",
            (event) => {
                if (enabledEntries.length === 0) {
                    return;
                }
                const targetElement = /** @type {{ closest?: (selector: string) => Element | null } | null} */ (
                    event?.target ?? null
                );
                const focusedButton = targetElement?.closest?.('[role="tab"]') ?? null;
                const nextEntry = resolveRovingTabTarget(
                    enabledEntries,
                    focusedButton,
                    activeId,
                    String(event?.key ?? "")
                );
                if (nextEntry === null) {
                    return;
                }
                event.preventDefault?.();
                nextEntry.button.focus?.();
                activateTab(nextEntry.id, true);
            },
            localController.signal
        );
    }

    return {
        dispose,
        getActiveId: () => activeId,
        root,
        setActiveId(nextId) {
            activateTab(nextId, false);
        },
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
    const requiredAttrs = { role: "toolbar" };
    const root = createElement(documentObject, "div", {
        attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
        className: composeClasses(
            "skit-toolbar",
            safeOptions.compact === true ? "skit-toolbar-compact" : "",
            safeOptions.className
        ),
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
 * @param {AbortSignal | null | undefined} signal
 * @returns {signal is AbortSignal}
 */
function isAbortSignalLike(signal) {
    return (
        signal !== null &&
        signal !== undefined &&
        typeof signal === "object" &&
        typeof signal.aborted === "boolean" &&
        typeof signal.addEventListener === "function" &&
        typeof signal.removeEventListener === "function"
    );
}

function resolveRovingTabTarget(enabledEntries, focusedButton, activeId, keyName) {
    if (keyName === "Home") {
        return enabledEntries[0];
    }
    if (keyName === "End") {
        return enabledEntries[enabledEntries.length - 1];
    }
    if (keyName !== "ArrowLeft" && keyName !== "ArrowRight") {
        return null;
    }
    let currentIndex = enabledEntries.findIndex((entry) => entry.button === focusedButton);
    if (currentIndex < 0) {
        currentIndex = enabledEntries.findIndex((entry) => entry.id === activeId);
    }
    if (currentIndex < 0) {
        currentIndex = 0;
    }
    const step = keyName === "ArrowRight" ? 1 : -1;
    const nextIndex = (currentIndex + step + enabledEntries.length) % enabledEntries.length;
    return enabledEntries[nextIndex];
}

function resolveValidProgressMax(rawMax) {
    return typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0
        ? rawMax
        : DEFAULT_PROGRESS_MAX;
}
