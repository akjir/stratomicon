// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure safe-DOM dialog, choice, prompt, confirmation, shortcuts cheat-sheet, and
 * popover geometry helpers backing `overlay_service.js`.
 */

import { createToggle } from "./components_controls.js";
import { clampNumber, createElement, createKbdBadge, readBoundingRect } from "./dom_helpers.js";

const POPOVER_ESTIMATED_HEIGHT_PX = 210;
const POPOVER_ESTIMATED_WIDTH_PX = 220;
const POPOVER_GAP_PX = 6;
const POPOVER_MARGIN_PX = 8;

/**
 * Builds the safe-DOM multi-action choice content with optional batch apply-to-all toggle switch
 * and left/right keyboard focus cycling.
 * @param {Document} documentObject DOM document factory.
 * @param {UiOverlayChoiceSpec} spec Choice dialog specification.
 * @param {(actionId: string, applyToAll: boolean) => void} onSelect Selection callback.
 * @returns {{ cleanup: () => void, defaultButton: HTMLButtonElement | null, root: HTMLElement }}
 */
export function buildChoiceContent(documentObject, spec, onSelect) {
    const contentAbort = new AbortController();
    const root = createElement(documentObject, "div", { className: "skit-choice-dialog" });
    if (typeof spec?.lead === "string" && spec.lead.length > 0) {
        root.appendChild(
            createElement(documentObject, "p", {
                className: "skit-choice-lead",
                textContent: spec.lead,
            })
        );
    }
    if (typeof spec?.message === "string" && spec.message.length > 0) {
        root.appendChild(
            createElement(documentObject, "p", {
                className: "skit-dialog-message",
                textContent: spec.message,
            })
        );
    }

    /** @type {UiToggleHandle | null} */
    let applyToggle = null;
    if (typeof spec?.applyToAllLabel === "string" && spec.applyToAllLabel.length > 0) {
        applyToggle = createToggle(documentObject, {
            ariaLabel: spec.applyToAllLabel,
            checked: false,
            className: "skit-choice-apply-all",
            label: spec.applyToAllLabel,
            signal: contentAbort.signal,
        });
        applyToggle.button.setAttribute("data-skit-choice-apply-all", "true");
        const labelInfo = applyToggle.root.querySelector?.(".skit-toggle-info") ?? null;
        if (labelInfo !== null && typeof labelInfo.addEventListener === "function") {
            labelInfo.addEventListener(
                "click",
                () => {
                    applyToggle?.button.click();
                },
                { signal: contentAbort.signal }
            );
        }
        root.appendChild(applyToggle.root);
    }

    const actions = createElement(documentObject, "div", { className: "skit-dialog-actions" });
    const choices = Array.isArray(spec?.choices) ? spec.choices : [];
    const { defaultButton, enabledButtons } = mountChoiceButtons(
        documentObject,
        actions,
        choices,
        () => Boolean(applyToggle?.isChecked()),
        onSelect,
        contentAbort.signal
    );

    actions.addEventListener(
        "keydown",
        (event) => {
            if (
                enabledButtons.length < 2 ||
                (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
            ) {
                return;
            }
            const currentIndex = enabledButtons.indexOf(
                /** @type {HTMLButtonElement} */ (documentObject.activeElement)
            );
            if (currentIndex < 0) {
                return;
            }
            event.preventDefault();
            const delta = event.key === "ArrowRight" ? 1 : -1;
            const nextIndex = (currentIndex + delta + enabledButtons.length) % enabledButtons.length;
            enabledButtons[nextIndex].focus();
        },
        { signal: contentAbort.signal }
    );

    root.appendChild(actions);
    return {
        cleanup: () => contentAbort.abort(),
        defaultButton,
        root,
    };
}

/**
 * Builds the safe-DOM confirmation dialog structure.
 * @param {Document} documentObject DOM document factory.
 * @param {ShellDialogSpec} spec Confirmation dialog specification.
 * @returns {{ cancelButton: HTMLElement, confirmButton: HTMLElement, dialog: HTMLElement }}
 */
export function buildConfirmDialog(documentObject, spec) {
    const dialog = createElement(documentObject, "div", {
        className: "skit-dialog skit-dialog-sm",
    });
    const title = createElement(documentObject, "h3", {
        className: "skit-dialog-title",
        textContent: String(spec?.title ?? "Confirm"),
    });
    const message = createElement(documentObject, "p", {
        className: "skit-dialog-message",
        textContent: typeof spec?.body === "string" ? spec.body : "",
    });
    const actions = createElement(documentObject, "div", { className: "skit-dialog-actions" });
    const cancelButton = createElement(documentObject, "button", {
        attrs: { "data-skit-dialog-cancel": "true" },
        className: "skit-btn",
        textContent: spec?.cancelLabel ?? "Cancel",
        type: "button",
    });
    const confirmButton = createElement(documentObject, "button", {
        attrs: { "data-skit-dialog-confirm": "true" },
        className: spec?.confirmDanger
            ? "skit-btn skit-btn-danger-solid"
            : "skit-btn skit-btn-solid",
        textContent: spec?.confirmLabel ?? "Confirm",
        type: "button",
    });
    actions.append(cancelButton, confirmButton);
    dialog.append(title, message, actions);
    return { cancelButton, confirmButton, dialog };
}

/**
 * Builds the safe-DOM prompt dialog with inline validation error node.
 * @param {Document} documentObject DOM document factory.
 * @param {ShellPromptSpec} spec Prompt specification.
 * @returns {{
 *   cancelButton: HTMLElement,
 *   confirmButton: HTMLElement,
 *   dialog: HTMLElement,
 *   errorNode: HTMLElement,
 *   input: HTMLInputElement,
 * }}
 */
export function buildPromptDialog(documentObject, spec) {
    const dialog = createElement(documentObject, "div", {
        className: "skit-dialog skit-dialog-sm",
    });
    const title = createElement(documentObject, "h3", {
        className: "skit-dialog-title",
        textContent: String(spec?.title ?? "Enter value"),
    });
    const input = /** @type {HTMLInputElement} */ (
        createElement(documentObject, "input", {
            attrs: {
                "aria-label": String(spec?.label ?? spec?.title ?? "Input"),
                "data-skit-prompt-input": "true",
            },
            className: "skit-input skit-prompt-input",
            placeholder: spec?.placeholder ?? "",
            type: "text",
            value: spec?.defaultValue ?? "",
        })
    );

    const errorNode = createElement(documentObject, "div", {
        className: "skit-dialog-error",
        hidden: true,
    });
    const actions = createElement(documentObject, "div", { className: "skit-dialog-actions" });
    const cancelButton = createElement(documentObject, "button", {
        attrs: { "data-skit-dialog-cancel": "true" },
        className: "skit-btn",
        textContent: "Cancel",
        type: "button",
    });
    const confirmButton = createElement(documentObject, "button", {
        attrs: { "data-skit-dialog-confirm": "true" },
        className: "skit-btn skit-btn-solid",
        textContent: spec?.confirmLabel ?? "Confirm",
        type: "button",
    });
    actions.append(cancelButton, confirmButton);
    dialog.append(title, input, errorNode, actions);
    return { cancelButton, confirmButton, dialog, errorNode, input };
}

/**
 * Renders categorized keyboard shortcut rows with `<kbd>` badges.
 * @param {Document} documentObject DOM document factory.
 * @param {ReadonlyArray<UiOverlayShortcutSection>} sections Shortcut sections.
 * @returns {DocumentFragment}
 */
export function buildShortcutsList(documentObject, sections) {
    const fragment = documentObject.createDocumentFragment();
    const safeSections = Array.isArray(sections) ? sections : [];
    for (const section of safeSections) {
        if (!section || typeof section !== "object") {
            continue;
        }
        fragment.appendChild(buildShortcutSection(documentObject, section));
    }
    return fragment;
}

/**
 * Collects tab-focusable descendant controls inside `container`, skipping disabled, hidden,
 * negative `tabindex`, and hidden/inert subtrees.
 * @param {HTMLElement | null | undefined} container Dialog container to scan.
 * @returns {Array<HTMLElement>}
 */
export function collectModalFocusableElements(container) {
    const candidates = container?.querySelectorAll?.(
        "button, [href], input, select, textarea, [tabindex]"
    );
    if (!candidates) {
        return [];
    }
    /** @type {Array<HTMLElement>} */
    const focusable = [];
    for (const candidate of candidates) {
        const element = /** @type {HTMLElement & { disabled?: boolean, type?: string }} */ (
            candidate
        );
        if (
            element.disabled ||
            isHiddenInputControl(element) ||
            hasNegativeTabIndexAttr(element) ||
            hasHiddenOrInertAncestorNode(element, container)
        ) {
            continue;
        }
        focusable.push(element);
    }
    return focusable;
}

/**
 * Normalizes a requested dialog width token strictly to `"sm" | "md" | "lg"`.
 * @param {unknown} rawWidth Candidate width token.
 * @returns {"lg" | "md" | "sm"}
 */
export function normalizeDialogWidth(rawWidth) {
    if (rawWidth === "sm" || rawWidth === "lg") {
        return rawWidth;
    }
    return "md";
}

/**
 * Positions an anchored popover below or above `anchor` clamped inside viewport bounds.
 * @param {HTMLElement} popover Floating popover element.
 * @param {HTMLElement | null | undefined} anchor Trigger element.
 * @param {"top" | "bottom"} placement Preferred vertical side.
 * @param {"start" | "end"} align Horizontal alignment relative to `anchor`.
 * @param {Record<string, any>} globalObject Window or global object.
 */
export function positionPopover(popover, anchor, placement, align, globalObject) {
    const anchorRect = readBoundingRect(anchor) ?? {
        bottom: 40,
        height: 30,
        left: 16,
        right: 46,
        top: 10,
        width: 30,
    };
    const popRect = readBoundingRect(popover);
    const width = popRect && popRect.width > 0 ? popRect.width : POPOVER_ESTIMATED_WIDTH_PX;
    const height = popRect && popRect.height > 0 ? popRect.height : POPOVER_ESTIMATED_HEIGHT_PX;
    const viewportWidth = Number.isFinite(globalObject.innerWidth) ? globalObject.innerWidth : 1200;
    const viewportHeight = Number.isFinite(globalObject.innerHeight) ? globalObject.innerHeight : 800;

    const rawLeft = align === "end" ? anchorRect.right - width : anchorRect.left;
    const rawTop =
        placement === "top"
            ? anchorRect.top - height - POPOVER_GAP_PX
            : anchorRect.bottom + POPOVER_GAP_PX;
    const left = clampNumber(
        rawLeft,
        POPOVER_MARGIN_PX,
        Math.max(POPOVER_MARGIN_PX, viewportWidth - width - POPOVER_MARGIN_PX)
    );
    const top = clampNumber(
        rawTop,
        POPOVER_MARGIN_PX,
        Math.max(POPOVER_MARGIN_PX, viewportHeight - height - POPOVER_MARGIN_PX)
    );
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
}

/**
 * Restores focus to `element` only when it remains connected, enabled, visible, and non-inert.
 * @param {HTMLElement | null | undefined} element Previously focused element.
 * @returns {boolean}
 */
export function restoreElementFocusSafely(element) {
    if (
        !element ||
        typeof element.focus !== "function" ||
        element.isConnected === false ||
        /** @type {{ disabled?: boolean }} */ (element).disabled ||
        hasHiddenOrInertAncestorNode(element, null)
    ) {
        return false;
    }
    try {
        element.focus();
        return true;
    } catch {
        return false;
    }
}

/**
 * Selects either the filename stem (excluding extension) or the entire prompt input value.
 * @param {HTMLInputElement} input Prompt input element.
 * @param {boolean} selectStem Whether to stop selection before the last extension dot.
 */
export function selectInputStemOrAll(input, selectStem) {
    const value = input.value;
    if (selectStem && typeof input.setSelectionRange === "function") {
        const dotIndex = value.lastIndexOf(".");
        if (dotIndex > 0) {
            input.setSelectionRange(0, dotIndex);
            return;
        }
    }
    if (typeof input.select === "function") {
        input.select();
    }
}

/**
 * Builds one description-plus-keycaps row for the keyboard shortcuts modal.
 * @param {Document} documentObject DOM document factory.
 * @param {UiOverlayShortcutItem} item Shortcut descriptor.
 * @returns {HTMLElement}
 */
function buildShortcutRow(documentObject, item) {
    const row = createElement(documentObject, "div", { className: "skit-shortcuts-row" });
    const description = createElement(documentObject, "span", {
        className: "skit-shortcuts-desc",
        textContent: String(item.description ?? ""),
    });
    const keyGroup = createElement(documentObject, "span", { className: "skit-shortcuts-keys" });
    const keys = Array.isArray(item.keys) ? item.keys : [];
    for (const token of keys) {
        if (typeof token !== "string" || token.length === 0) {
            continue;
        }
        if (token === "/" || token === "+") {
            keyGroup.appendChild(
                createElement(documentObject, "span", {
                    className: "skit-shortcuts-sep",
                    textContent: token,
                })
            );
        } else {
            keyGroup.appendChild(createKbdBadge(documentObject, token));
        }
    }
    if (typeof item.note === "string" && item.note.length > 0) {
        keyGroup.appendChild(
            createElement(documentObject, "span", {
                className: "skit-shortcuts-note",
                textContent: item.note,
            })
        );
    }
    row.append(description, keyGroup);
    return row;
}

/**
 * Builds one titled section of keyboard shortcut rows.
 * @param {Document} documentObject DOM document factory.
 * @param {UiOverlayShortcutSection} section Shortcut section.
 * @returns {HTMLElement}
 */
function buildShortcutSection(documentObject, section) {
    const block = createElement(documentObject, "section", {
        className: "skit-shortcuts-section",
    });
    block.appendChild(
        createElement(documentObject, "h4", {
            className: "skit-shortcuts-heading",
            textContent: String(section.title ?? ""),
        })
    );
    const items = Array.isArray(section.items) ? section.items : [];
    for (const item of items) {
        if (!item || typeof item !== "object") {
            continue;
        }
        block.appendChild(buildShortcutRow(documentObject, item));
    }
    return block;
}

/**
 * Appends choice action buttons into `actions` and resolves the default focus button.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} actions Actions container.
 * @param {ReadonlyArray<UiOverlayChoiceOption>} choices Choice definitions.
 * @param {() => boolean} readApplyAll Toggle state reader.
 * @param {(actionId: string, applyToAll: boolean) => void} onSelect Selection callback.
 * @param {AbortSignal} signal Cleanup signal.
 * @returns {{ defaultButton: HTMLButtonElement | null, enabledButtons: Array<HTMLButtonElement> }}
 */
function mountChoiceButtons(documentObject, actions, choices, readApplyAll, onSelect, signal) {
    /** @type {Array<HTMLButtonElement>} */
    const enabledButtons = [];
    /** @type {HTMLButtonElement | null} */
    let defaultButton = null;

    for (const option of choices) {
        if (!option || typeof option !== "object") {
            continue;
        }
        const actionId = typeof option.id === "string" ? option.id : String(option.id ?? "");
        const label =
            typeof option.label === "string" ? option.label : String(option.label ?? actionId);
        const variantClass =
            option.variant === "primary"
                ? "skit-btn skit-btn-solid"
                : option.variant === "danger"
                  ? "skit-btn skit-btn-danger-solid"
                  : "skit-btn";
        const button = /** @type {HTMLButtonElement} */ (
            createElement(documentObject, "button", {
                attrs: { "data-skit-choice": actionId },
                className: variantClass,
                disabled: Boolean(option.disabled),
                textContent: label,
                type: "button",
            })
        );
        button.addEventListener("click", () => onSelect(actionId, readApplyAll()), { signal });
        actions.appendChild(button);
        if (!option.disabled) {
            enabledButtons.push(button);
            if (option.defaultFocus) {
                defaultButton = button;
            }
        }
    }
    if (defaultButton === null && enabledButtons.length > 0) {
        defaultButton = enabledButtons[enabledButtons.length - 1];
    }
    return { defaultButton, enabledButtons };
}

function hasHiddenOrInertAncestorNode(element, stopAt) {
    let current = /** @type {any} */ (element ?? null);
    while (current !== null && current !== undefined) {
        const hasAttr = typeof current.getAttribute === "function";
        if (
            current.hidden ||
            current.inert ||
            (hasAttr &&
                (current.getAttribute("hidden") !== null ||
                    current.getAttribute("inert") !== null ||
                    current.getAttribute("aria-hidden") === "true")) ||
            current.classList?.contains?.("is-hidden-tile")
        ) {
            return true;
        }
        if (stopAt !== null && current === stopAt) {
            break;
        }
        current = current.parentNode ?? null;
    }
    return false;
}

function hasNegativeTabIndexAttr(element) {
    const rawTabIndex = element.getAttribute?.("tabindex");
    if (typeof rawTabIndex !== "string") {
        return false;
    }
    const parsedTabIndex = Number.parseInt(rawTabIndex, 10);
    return Number.isFinite(parsedTabIndex) && parsedTabIndex < 0;
}

function isHiddenInputControl(element) {
    if (typeof element.tagName !== "string" || element.tagName.toUpperCase() !== "INPUT") {
        return false;
    }
    const rawType = element.getAttribute?.("type") ?? element.type ?? "";
    return typeof rawType === "string" && rawType.trim().toLowerCase() === "hidden";
}
