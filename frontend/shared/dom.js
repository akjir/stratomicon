// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, dependency-free shared DOM focus, visibility, child reconciliation, and deterministic
 * ordering helpers reused across the Tile App Shell, tiling chrome, and built-in views.
 */

const CONTENT_EDITABLE_ATTR_SELECTOR = "[contenteditable]";
const EDITABLE_TAG_NAMES = new Set(["INPUT", "SELECT", "TEXTAREA"]);

/**
 * Attaches a keyboard focus trap (`Tab`/`Shift+Tab`) to `dialogElement` using
 * `collectFocusableElements`, preserving and restoring the previously focused element safely.
 * @param {Document | null | undefined} documentObject DOM document root.
 * @param {HTMLElement | null | undefined} dialogElement Modal dialog container element.
 * @param {{ autoFocus?: boolean, capture?: boolean, isActive?: () => boolean } | null} [options] Trap options.
 * @returns {{ activate: (initialFocusElement?: HTMLElement | null) => void, deactivate: (restoreFocus?: boolean) => void }}
 */
export function attachModalFocusTrap(documentObject, dialogElement, options = {}) {
    const useCapture = options?.capture !== false;
    const isActiveGuard = typeof options?.isActive === "function" ? options.isActive : null;
    let active = false;
    /** @type {HTMLElement | null} */
    let previousFocusElement = null;

    /**
     * Traps `Tab` and `Shift+Tab` focus cycling within `dialogElement`.
     * @param {KeyboardEvent} event Keyboard event.
     */
    const handleKeyDown = (event) => {
        if (!active || !dialogElement || event.defaultPrevented) {
            return;
        }
        if (isActiveGuard !== null && !isActiveGuard()) {
            return;
        }
        if (event.key !== "Tab") {
            return;
        }
        const focusable = collectFocusableElements(dialogElement);
        if (focusable.length === 0) {
            event.preventDefault();
            dialogElement.focus?.();
            return;
        }
        const firstElement = focusable[0];
        const lastElement = focusable[focusable.length - 1];
        const activeElement = /** @type {Node | null} */ (documentObject?.activeElement ?? null);
        if (event.shiftKey) {
            if (activeElement === firstElement || !isNodeContainedIn(dialogElement, activeElement)) {
                event.preventDefault();
                lastElement.focus?.();
            }
        } else if (activeElement === lastElement || !isNodeContainedIn(dialogElement, activeElement)) {
            event.preventDefault();
            firstElement.focus?.();
        }
    };

    return {
        activate(initialFocusElement = null) {
            if (!dialogElement) {
                return;
            }
            if (!active) {
                previousFocusElement = /** @type {HTMLElement | null} */ (
                    documentObject?.activeElement ?? null
                );
                if (
                    dialogElement.getAttribute?.("tabindex") === null &&
                    (typeof dialogElement.tabIndex !== "number" || dialogElement.tabIndex < 0)
                ) {
                    dialogElement.tabIndex = -1;
                    dialogElement.setAttribute?.("tabindex", "-1");
                }
                active = true;
                documentObject?.addEventListener?.("keydown", handleKeyDown, useCapture);
            }
            if (initialFocusElement) {
                if (restoreFocusSafely(initialFocusElement)) {
                    return;
                }
            } else if (options?.autoFocus === false) {
                return;
            }
            const focusable = collectFocusableElements(dialogElement);
            if (focusable.length > 0) {
                focusable[0].focus?.();
            } else {
                dialogElement.focus?.();
            }
        },
        deactivate(restoreFocus = true) {
            if (!active) {
                return;
            }
            active = false;
            documentObject?.removeEventListener?.("keydown", handleKeyDown, useCapture);
            const restoreTarget = previousFocusElement;
            previousFocusElement = null;
            if (restoreFocus !== false) {
                restoreFocusSafely(restoreTarget);
            }
        },
    };
}

/**
 * Collects tab-focusable descendant controls within `container`, skipping disabled, hidden,
 * `tabindex="-1"`, and inert elements.
 * @param {HTMLElement | null | undefined} container Root container to scan.
 * @returns {Array<HTMLElement>}
 */
export function collectFocusableElements(container) {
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
            isHiddenInputElement(element) ||
            hasNegativeTabIndex(element) ||
            hasHiddenOrInertAncestor(element, container)
        ) {
            continue;
        }
        focusable.push(element);
    }
    return focusable;
}

/**
 * Returns true when `element` or any ancestor up to `stopAt` is hidden, inert, or aria-hidden.
 * @param {Node | null | undefined} element Candidate DOM element.
 * @param {Node | null} [stopAt] Optional inclusive ancestor boundary.
 * @returns {boolean}
 */
export function hasHiddenOrInertAncestor(element, stopAt = null) {
    let current = /** @type {any} */ (element ?? null);
    while (current !== null && current !== undefined) {
        if (
            current.hidden ||
            current.inert ||
            current.getAttribute?.("aria-hidden") === "true" ||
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

/**
 * Returns true when `target` (an event with `composedPath()`, DOM element, or nested text node)
 * targets an editable form control (`INPUT`, `TEXTAREA`, `SELECT`) or `[contenteditable]` subtree.
 * @param {unknown} target Event, EventTarget, or DOM node.
 * @returns {boolean}
 */
export function isEditableTarget(target) {
    if (!target || typeof target !== "object") {
        return false;
    }
    const candidate = /** @type {any} */ (target);
    if (typeof candidate.composedPath === "function") {
        const path = candidate.composedPath();
        if (Array.isArray(path) && path.length > 0) {
            for (const entry of path) {
                const status = classifyNodeEditability(entry);
                if (status === "editable") {
                    return true;
                }
                if (status === "non_editable") {
                    return false;
                }
            }
            return false;
        }
        if (
            candidate.target !== undefined &&
            candidate.target !== null &&
            candidate.target !== target
        ) {
            return isEditableTarget(candidate.target);
        }
        return false;
    }

    const directStatus = classifyNodeEditability(candidate);
    if (directStatus === "editable") {
        return true;
    }
    if (directStatus === "non_editable") {
        return false;
    }

    let ancestor = candidate.parentElement ?? candidate.parentNode ?? null;
    while (ancestor !== null && ancestor !== undefined) {
        const ancestorStatus = classifyNodeEditability(ancestor);
        if (ancestorStatus === "editable") {
            return true;
        }
        if (ancestorStatus === "non_editable") {
            return false;
        }
        ancestor = ancestor.parentElement ?? ancestor.parentNode ?? null;
    }

    const closestContentEditable =
        typeof candidate.closest === "function"
            ? candidate.closest(CONTENT_EDITABLE_ATTR_SELECTOR)
            : typeof candidate.parentElement?.closest === "function"
              ? candidate.parentElement.closest(CONTENT_EDITABLE_ATTR_SELECTOR)
              : null;
    return classifyNodeEditability(closestContentEditable) === "editable";
}

/**
 * Reconciles `parent`'s direct element children against `desiredChildren` in place without
 * detaching surviving nodes that remain in order.
 * @param {HTMLElement} parent Container element.
 * @param {Array<HTMLElement>} desiredChildren Ordered list of target child elements.
 */
export function reconcileElementChildren(parent, desiredChildren) {
    const currentChildren = parent.children;
    if (currentChildren.length === desiredChildren.length) {
        let allMatch = true;
        for (let index = 0; index < desiredChildren.length; index += 1) {
            if (currentChildren[index] !== desiredChildren[index]) {
                allMatch = false;
                break;
            }
        }
        if (allMatch) {
            return;
        }
    }

    /** @type {Set<ChildNode>} */
    const desiredSet = new Set(desiredChildren);
    for (const existing of [...parent.childNodes]) {
        if (!desiredSet.has(existing)) {
            parent.removeChild(existing);
        }
    }

    if (typeof parent.insertBefore === "function") {
        for (let index = 0; index < desiredChildren.length; index += 1) {
            const desiredNode = desiredChildren[index];
            const currentAtIndex = parent.children[index] ?? null;
            if (currentAtIndex === desiredNode) {
                continue;
            }
            parent.insertBefore(desiredNode, currentAtIndex);
        }
        return;
    }

    // Fallback for minimal mock DOM implementations without insertBefore.
    const remaining = parent.children;
    let prefixMatches = true;
    for (let index = 0; index < remaining.length; index += 1) {
        if (remaining[index] !== desiredChildren[index]) {
            prefixMatches = false;
            break;
        }
    }
    if (prefixMatches) {
        for (let index = remaining.length; index < desiredChildren.length; index += 1) {
            parent.appendChild(desiredChildren[index]);
        }
        return;
    }
    for (const desiredNode of desiredChildren) {
        parent.appendChild(desiredNode);
    }
}

/**
 * Restores DOM focus to `element` only when it remains connected, enabled, visible, and non-inert.
 * @param {HTMLElement | null | undefined} element Previously focused element.
 * @param {FocusOptions} [focusOptions] Optional `Element.focus()` options (e.g. `{ preventScroll: true }`).
 * @returns {boolean}
 */
export function restoreFocusSafely(element, focusOptions) {
    if (
        !element ||
        typeof element.focus !== "function" ||
        element.isConnected === false ||
        /** @type {{ disabled?: boolean }} */ (element).disabled ||
        hasHiddenOrInertAncestor(element)
    ) {
        return false;
    }
    try {
        if (focusOptions !== undefined) {
            element.focus(focusOptions);
        } else {
            element.focus();
        }
        return true;
    } catch {
        return false;
    }
}

/**
 * Sorts registered UI entries deterministically by ascending numeric `order`, then ASCII `id`.
 * @template {{ id: string, order: number }} T
 * @param {Array<T>} entries Registered items.
 * @returns {Array<T>}
 */
export function sortByOrderThenId(entries) {
    return [...entries].sort((left, right) => {
        if (left.order !== right.order) {
            return left.order - right.order;
        }
        return String(left.id).localeCompare(String(right.id));
    });
}

/**
 * Classifies one DOM node as directly editable, explicitly non-editable, or inheriting from ancestors.
 * @param {unknown} node Candidate DOM node.
 * @returns {"editable" | "inherit" | "non_editable"}
 */
function classifyNodeEditability(node) {
    if (!node || typeof node !== "object") {
        return "inherit";
    }
    const candidate = /** @type {any} */ (node);
    const tagName = typeof candidate.tagName === "string" ? candidate.tagName.toUpperCase() : "";
    if (EDITABLE_TAG_NAMES.has(tagName)) {
        return "editable";
    }
    if (candidate.isContentEditable === true) {
        return "editable";
    }
    if (candidate.isContentEditable === false) {
        return "non_editable";
    }
    if (typeof candidate.getAttribute === "function") {
        const contentEditable = candidate.getAttribute("contenteditable");
        if (typeof contentEditable === "string") {
            const normalized = contentEditable.toLowerCase();
            if (normalized === "" || normalized === "true" || normalized === "plaintext-only") {
                return "editable";
            }
            if (normalized === "false") {
                return "non_editable";
            }
        }
    }
    return "inherit";
}

function hasNegativeTabIndex(element) {
    const rawTabIndex = element.getAttribute?.("tabindex");
    if (typeof rawTabIndex !== "string") {
        return false;
    }
    const parsedTabIndex = Number.parseInt(rawTabIndex, 10);
    return Number.isFinite(parsedTabIndex) && parsedTabIndex < 0;
}

function isHiddenInputElement(element) {
    if (typeof element.tagName !== "string" || element.tagName.toUpperCase() !== "INPUT") {
        return false;
    }
    const rawType = element.getAttribute?.("type") ?? element.type ?? "";
    return typeof rawType === "string" && rawType.trim().toLowerCase() === "hidden";
}

/**
 * Returns true when `node` is equal to or a descendant of `container`.
 * @param {Node} container Potential ancestor node.
 * @param {Node | null} node Candidate descendant node.
 * @returns {boolean}
 */
function isNodeContainedIn(container, node) {
    if (!node) {
        return false;
    }
    if (typeof container.contains === "function") {
        return container.contains(node);
    }
    let current = /** @type {Node | null} */ (node);
    while (current !== null && current !== undefined) {
        if (current === container) {
            return true;
        }
        current = current.parentNode ?? null;
    }
    return false;
}
