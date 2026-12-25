// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, dependency-free shared DOM focus, visibility, child reconciliation, and deterministic
 * ordering helpers reused across the Tile App Shell, tiling chrome, and built-in views.
 */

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
        const element = /** @type {HTMLElement & { disabled?: boolean }} */ (candidate);
        if (
            element.disabled ||
            element.getAttribute?.("tabindex") === "-1" ||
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
 * @returns {boolean}
 */
export function restoreFocusSafely(element) {
    if (
        !element ||
        typeof element.focus !== "function" ||
        element.isConnected === false ||
        /** @type {{ disabled?: boolean }} */ (element).disabled ||
        hasHiddenOrInertAncestor(element)
    ) {
        return false;
    }
    element.focus();
    return true;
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
