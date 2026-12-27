// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure ribbon ordering helpers and pointer-capture drag-and-drop reorder controller for Region A
 * (desktop/tablet vertical Left Ribbon and narrow-phone horizontal Bottom Navigation Bar).
 */

import { sortByOrderThenId } from "../shared/dom.js";
import { createShellIcon } from "../shared/icons.js";

const CLICK_SUPPRESSION_MS = 240;
const DRAG_THRESHOLD_PX = 6;
const MAX_RIBBON_ORDER_ENTRY_BYTES = 192;
const MAX_RIBBON_ORDER_ITEM_ID_BYTES = 128;
const MAX_RIBBON_ORDER_ITEMS = 64;
const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Returns true when two string arrays have identical length and element-by-element equality.
 * @param {ReadonlyArray<string>} left First order list.
 * @param {ReadonlyArray<string>} right Second order list.
 * @returns {boolean}
 */
export function areRibbonOrderListsEqual(left, right) {
    if (left.length !== right.length) {
        return false;
    }
    for (let index = 0; index < left.length; index += 1) {
        if (left[index] !== right[index]) {
            return false;
        }
    }
    return true;
}

/**
 * Builds the canonical `app.ribbon_order` key for a plugin ribbon action (`action:<plugin_id>:<action_id>`).
 * Returns `null` when either identifier violates `STRAT-CONFIG` bounds or syntax.
 * @param {string | null | undefined} pluginId Owning plugin identifier.
 * @param {string | null | undefined} actionId Plugin-local ribbon action identifier.
 * @returns {string | null}
 */
export function buildRibbonActionOrderKey(pluginId, actionId) {
    if (typeof pluginId !== "string" || typeof actionId !== "string") {
        return null;
    }
    const candidate = `action:${pluginId}:${actionId}`;
    return isValidRibbonOrderEntry(candidate) ? candidate : null;
}

/**
 * Builds the canonical `app.ribbon_order` key for a window launcher (`window:<plugin_id>:<type_id>`).
 * Returns `null` when either identifier violates `STRAT-CONFIG` bounds or syntax.
 * @param {string | null | undefined} pluginId Owning plugin identifier.
 * @param {string | null | undefined} typeId Registered window type identifier.
 * @returns {string | null}
 */
export function buildRibbonWindowOrderKey(pluginId, typeId) {
    if (typeof pluginId !== "string" || typeof typeId !== "string") {
        return null;
    }
    const candidate = `window:${pluginId}:${typeId}`;
    return isValidRibbonOrderEntry(candidate) ? candidate : null;
}

/**
 * Creates a pointer-capture drag-and-drop reorder controller scoped to one Ribbon icon zone
 * (`#tile-ribbon-actions` or `#tile-ribbon-bottom-plugins`).
 * @param {{ container: HTMLElement, documentObject: Document, getItemVisual?: (orderKey: string) => { icon: string, title: string } | null, globalObject?: StratomiconGlobalObject, isHorizontal: () => boolean, onReorderZone: (nextZoneKeys: string[]) => void }} options Zone drag controller dependencies.
 * @returns {{ cancel: () => void, dispose: () => void, getActiveOrderKey: () => string | null }}
 */
export function createRibbonDragController(options) {
    const {
        container,
        documentObject,
        getItemVisual = null,
        globalObject = /** @type {StratomiconGlobalObject} */ (globalThis),
        isHorizontal,
        onReorderZone,
    } = options;

    /**
     * @type {{
     *   activated: boolean,
     *   button: HTMLElement,
     *   buttons: HTMLElement[],
     *   currentTarget: { destinationIndex: number, indicatorEdge: "after" | "before" | null, indicatorIndex: number, insertIndex: number, moved: boolean } | null,
     *   horizontal: boolean,
     *   initialScrollCoord: number,
     *   itemMetrics: Array<{ end: number, key: string, mid: number, start: number }>,
     *   lastX: number,
     *   lastY: number,
     *   orderKey: string,
     *   pointerId: number | null,
     *   rafId: number | null,
     *   sourceIndex: number,
     *   startX: number,
     *   startY: number,
     * } | null}
     */
    let activeSession = null;
    let disposed = false;
    /** @type {HTMLElement | null} */
    let ghostElement = null;
    /** @type {SVGElement | null} */
    let ghostIconElement = null;
    /** @type {HTMLElement | null} */
    let ghostTitleElement = null;
    /** @type {HTMLElement | null} */
    let indicatorButton = null;
    let indicatorClass = "";
    let lastGhostIcon = "";
    let lastGhostTitle = "";
    /** @type {ReturnType<typeof setTimeout> | null} */
    let suppressClickTimer = null;
    let suppressClickUntil = 0;

    const clearSuppressedClick = () => {
        if (suppressClickTimer !== null) {
            clearTimeout(suppressClickTimer);
            suppressClickTimer = null;
        }
        suppressClickUntil = 0;
        documentObject.removeEventListener("click", handleSuppressedClick, true);
    };

    const handleSuppressedClick = (event) => {
        if (Date.now() <= suppressClickUntil) {
            event.preventDefault();
            event.stopPropagation();
        }
        clearSuppressedClick();
    };

    const setDropIndicator = (nextButton, nextEdge) => {
        const nextClass =
            nextEdge === "before"
                ? "is-ribbon-drop-before"
                : nextEdge === "after"
                  ? "is-ribbon-drop-after"
                  : "";
        if (indicatorButton === nextButton && indicatorClass === nextClass) {
            return;
        }
        if (indicatorButton !== null && indicatorClass.length > 0) {
            indicatorButton.classList.remove(indicatorClass);
        }
        indicatorButton = nextButton;
        indicatorClass = nextClass;
        if (indicatorButton !== null && indicatorClass.length > 0) {
            indicatorButton.classList.add(indicatorClass);
        }
    };

    const ensureGhostElement = () => {
        if (ghostElement !== null) {
            return ghostElement;
        }
        const element = documentObject.createElement("div");
        element.className = "tile-drag-ghost";
        element.style.left = "0px";
        element.style.top = "0px";
        element.hidden = true;

        const titleNode = documentObject.createElement("span");
        titleNode.className = "tile-drag-ghost-title";
        element.appendChild(titleNode);
        documentObject.body?.appendChild(element);

        ghostElement = element;
        ghostTitleElement = titleNode;
        return element;
    };

    const showGhost = (orderKey, button, clientX, clientY) => {
        const element = ensureGhostElement();
        const visual = typeof getItemVisual === "function" ? getItemVisual(orderKey) : null;
        const nextIcon = typeof visual?.icon === "string" ? visual.icon : "";
        const nextTitle =
            typeof visual?.title === "string" && visual.title.length > 0
                ? visual.title
                : (button.getAttribute("aria-label") ?? button.title ?? "");

        if ((nextIcon !== lastGhostIcon || ghostIconElement === null) && ghostTitleElement !== null) {
            ghostIconElement = createShellIcon(documentObject, nextIcon, "ui-icon-xs");
            element.replaceChildren(ghostIconElement, ghostTitleElement);
            lastGhostIcon = nextIcon;
        }
        if (ghostTitleElement !== null && nextTitle !== lastGhostTitle) {
            ghostTitleElement.textContent = nextTitle;
            lastGhostTitle = nextTitle;
        }
        element.style.transform = `translate3d(${Math.round(clientX + 14)}px, ${Math.round(clientY + 12)}px, 0)`;
        if (element.hidden) {
            element.hidden = false;
        }
    };

    const cleanupSession = (suppressClick) => {
        if (activeSession === null) {
            return;
        }
        const session = activeSession;
        activeSession = null;

        if (session.rafId !== null && typeof globalObject?.cancelAnimationFrame === "function") {
            globalObject.cancelAnimationFrame(session.rafId);
        }
        if (session.activated) {
            documentObject.body?.classList.remove("tile-is-dragging");
            session.button.classList.remove("is-ribbon-dragging-source");
            releaseCapturedPointer(session.button, session.pointerId);
        }
        if (ghostElement !== null) {
            ghostElement.hidden = true;
        }
        setDropIndicator(null, null);

        globalObject?.removeEventListener?.("pointermove", handlePointerMove);
        globalObject?.removeEventListener?.("pointerup", handlePointerUp);
        globalObject?.removeEventListener?.("pointercancel", handlePointerCancel);
        globalObject?.removeEventListener?.("keydown", handleKeyDown, true);
        globalObject?.removeEventListener?.("blur", handleWindowBlur);

        if (suppressClick) {
            clearSuppressedClick();
            suppressClickUntil = Date.now() + CLICK_SUPPRESSION_MS;
            documentObject.addEventListener("click", handleSuppressedClick, true);
            suppressClickTimer = setTimeout(() => {
                suppressClickTimer = null;
                clearSuppressedClick();
            }, CLICK_SUPPRESSION_MS);
            const timerHandle = /** @type {{ unref?: () => void }} */ (
                /** @type {unknown} */ (suppressClickTimer)
            );
            if (typeof timerHandle?.unref === "function") {
                timerHandle.unref();
            }
        }
    };

    const activateSession = (session) => {
        const buttons = collectDraggableButtons(container);
        const sourceIndex = buttons.findIndex(
            (candidate) => candidate.dataset?.ribbonOrderKey === session.orderKey
        );
        if (buttons.length < 2 || sourceIndex < 0) {
            cleanupSession(false);
            return false;
        }
        const horizontal = Boolean(isHorizontal());
        session.activated = true;
        session.buttons = buttons;
        session.sourceIndex = sourceIndex;
        session.button = buttons[sourceIndex];
        session.horizontal = horizontal;
        session.initialScrollCoord = horizontal
            ? Number(container.scrollLeft ?? 0)
            : Number(container.scrollTop ?? 0);
        session.itemMetrics = measureZoneButtonMetrics(buttons, horizontal);

        if (session.pointerId !== null && typeof session.button.setPointerCapture === "function") {
            try {
                session.button.setPointerCapture(session.pointerId);
            } catch {
                // Ignore synthetic or non-capturable pointer environments.
            }
        }
        documentObject.body?.classList.add("tile-is-dragging");
        session.button.classList.add("is-ribbon-dragging-source");
        return true;
    };

    const flushSessionFrame = (session, updateVisuals) => {
        const currentScrollCoord = session.horizontal
            ? Number(container.scrollLeft ?? 0)
            : Number(container.scrollTop ?? 0);
        const scrollDelta = currentScrollCoord - session.initialScrollCoord;
        const pointerCoord = (session.horizontal ? session.lastX : session.lastY) + scrollDelta;
        const target = resolveRibbonDropTarget(
            session.itemMetrics,
            session.sourceIndex,
            pointerCoord
        );
        session.currentTarget = target;
        if (!updateVisuals) {
            return;
        }
        if (
            target.moved &&
            target.indicatorIndex >= 0 &&
            target.indicatorIndex < session.buttons.length
        ) {
            setDropIndicator(session.buttons[target.indicatorIndex], target.indicatorEdge);
        } else {
            setDropIndicator(null, null);
        }
        showGhost(session.orderKey, session.button, session.lastX, session.lastY);
    };

    const handlePointerMove = (event) => {
        const session = activeSession;
        if (session === null) {
            return;
        }
        if (session.pointerId !== null && event.pointerId !== undefined && event.pointerId !== session.pointerId) {
            return;
        }
        if (typeof event.clientX === "number" && Number.isFinite(event.clientX)) {
            session.lastX = event.clientX;
        }
        if (typeof event.clientY === "number" && Number.isFinite(event.clientY)) {
            session.lastY = event.clientY;
        }
        if (!session.activated) {
            const deltaX = session.lastX - session.startX;
            const deltaY = session.lastY - session.startY;
            if (Math.hypot(deltaX, deltaY) < DRAG_THRESHOLD_PX) {
                return;
            }
            if (!activateSession(session)) {
                return;
            }
        }
        if (typeof globalObject?.requestAnimationFrame !== "function") {
            flushSessionFrame(session, true);
            return;
        }
        if (session.rafId !== null) {
            return;
        }
        session.rafId = globalObject.requestAnimationFrame(() => {
            if (activeSession !== session) {
                return;
            }
            session.rafId = null;
            flushSessionFrame(session, true);
        });
    };

    const handlePointerUp = (event) => {
        const session = activeSession;
        if (session === null) {
            return;
        }
        if (session.pointerId !== null && event.pointerId !== undefined && event.pointerId !== session.pointerId) {
            return;
        }
        if (typeof event.clientX === "number" && Number.isFinite(event.clientX)) {
            session.lastX = event.clientX;
        }
        if (typeof event.clientY === "number" && Number.isFinite(event.clientY)) {
            session.lastY = event.clientY;
        }
        if (!session.activated) {
            cleanupSession(false);
            return;
        }
        flushSessionFrame(session, false);
        const target = session.currentTarget;
        const nextZoneKeys =
            target !== null && target.moved
                ? moveArrayItem(
                      session.itemMetrics.map((metric) => metric.key),
                      session.sourceIndex,
                      target.destinationIndex
                  )
                : null;
        cleanupSession(true);
        if (nextZoneKeys !== null) {
            onReorderZone(nextZoneKeys);
        }
    };

    const handlePointerCancel = (event) => {
        const session = activeSession;
        if (session === null) {
            return;
        }
        if (session.pointerId !== null && event.pointerId !== undefined && event.pointerId !== session.pointerId) {
            return;
        }
        cleanupSession(session.activated);
    };

    const handleKeyDown = (event) => {
        if (activeSession !== null && event.key === "Escape") {
            event.preventDefault?.();
            cleanupSession(false);
        }
    };

    const handleWindowBlur = () => {
        cleanupSession(false);
    };

    const handlePointerDown = (event) => {
        if (disposed || activeSession !== null) {
            return;
        }
        if (event.isPrimary === false || (typeof event.button === "number" && event.button !== 0)) {
            return;
        }
        const eventTarget = /** @type {Element | null} */ (event.target ?? null);
        const button =
            eventTarget !== null && typeof eventTarget.closest === "function"
                ? /** @type {HTMLElement | null} */ (eventTarget.closest(".tile-ribbon-btn"))
                : null;
        if (button === null || button.parentElement !== container) {
            return;
        }
        const orderKey = button.dataset?.ribbonOrderKey ?? "";
        if (orderKey.length === 0) {
            return;
        }
        const buttons = collectDraggableButtons(container);
        if (buttons.length < 2) {
            return;
        }
        const sourceIndex = buttons.indexOf(button);
        if (sourceIndex < 0) {
            return;
        }
        const startX = typeof event.clientX === "number" && Number.isFinite(event.clientX) ? event.clientX : 0;
        const startY = typeof event.clientY === "number" && Number.isFinite(event.clientY) ? event.clientY : 0;
        activeSession = {
            activated: false,
            button,
            buttons,
            currentTarget: null,
            horizontal: Boolean(isHorizontal()),
            initialScrollCoord: 0,
            itemMetrics: [],
            lastX: startX,
            lastY: startY,
            orderKey,
            pointerId: typeof event.pointerId === "number" ? event.pointerId : null,
            rafId: null,
            sourceIndex,
            startX,
            startY,
        };
        globalObject?.addEventListener?.("pointermove", handlePointerMove);
        globalObject?.addEventListener?.("pointerup", handlePointerUp);
        globalObject?.addEventListener?.("pointercancel", handlePointerCancel);
        globalObject?.addEventListener?.("keydown", handleKeyDown, true);
        globalObject?.addEventListener?.("blur", handleWindowBlur);
    };

    container.addEventListener("pointerdown", handlePointerDown);

    return {
        cancel() {
            cleanupSession(false);
        },
        dispose() {
            disposed = true;
            cleanupSession(false);
            clearSuppressedClick();
            container.removeEventListener("pointerdown", handlePointerDown);
            if (ghostElement !== null) {
                ghostElement.remove();
                ghostElement = null;
                ghostIconElement = null;
                ghostTitleElement = null;
                lastGhostIcon = "";
                lastGhostTitle = "";
            }
        },
        getActiveOrderKey() {
            return activeSession?.orderKey ?? null;
        },
    };
}

/**
 * Extracts and validates the owning plugin ID from a canonical `app.ribbon_order` entry
 * (`window:<plugin_id>:<type_id>` or `action:<plugin_id>:<action_id>`), returning `null`
 * if the entry is malformed.
 * @param {unknown} entryKey Raw order key candidate.
 * @returns {string | null}
 */
export function extractRibbonOrderPluginId(entryKey) {
    if (typeof entryKey !== "string" || entryKey.length === 0) {
        return null;
    }
    if (
        utf8ByteLength(entryKey) > MAX_RIBBON_ORDER_ENTRY_BYTES ||
        hasForbiddenRibbonKeyChar(entryKey)
    ) {
        return null;
    }
    const firstColon = entryKey.indexOf(":");
    if (firstColon <= 0) {
        return null;
    }
    const kind = entryKey.slice(0, firstColon);
    if (kind !== "window" && kind !== "action") {
        return null;
    }
    const secondColon = entryKey.indexOf(":", firstColon + 1);
    if (secondColon <= firstColon + 1) {
        return null;
    }
    const pluginId = entryKey.slice(firstColon + 1, secondColon);
    if (pluginId === "core" || !PLUGIN_ID_PATTERN.test(pluginId)) {
        return null;
    }
    const itemId = entryKey.slice(secondColon + 1);
    if (
        itemId.length === 0 ||
        itemId.trim() !== itemId ||
        utf8ByteLength(itemId) > MAX_RIBBON_ORDER_ITEM_ID_BYTES
    ) {
        return null;
    }
    return pluginId;
}

/**
 * Returns true when `entryKey` conforms to the `app.ribbon_order` key grammar and byte bounds.
 * @param {unknown} entryKey Candidate order key.
 * @returns {boolean}
 */
export function isValidRibbonOrderEntry(entryKey) {
    return extractRibbonOrderPluginId(entryKey) !== null;
}

/**
 * Merges a newly reordered zone (`nextZoneKeys`) into `existingOrder` without losing entries
 * belonging to the other ribbon zone, temporarily hidden items, or unloaded external plugins.
 * @param {ReadonlyArray<string>} existingOrder Previous persisted `app.ribbon_order`.
 * @param {ReadonlyArray<string>} visibleZoneKeys Valid order keys rendered in this zone before drop.
 * @param {ReadonlyArray<string>} nextZoneKeys Valid order keys for this zone in the new order.
 * @returns {string[]}
 */
export function mergeRibbonZoneOrder(existingOrder, visibleZoneKeys, nextZoneKeys) {
    const normalizedExisting = normalizeRibbonOrderList(existingOrder);
    const normalizedNext = normalizeRibbonOrderList(nextZoneKeys);
    if (normalizedNext.length === 0) {
        return normalizedExisting;
    }

    /** @type {Set<string>} */
    const zoneKeySet = new Set(normalizeRibbonOrderList(visibleZoneKeys));
    for (const key of normalizedNext) {
        zoneKeySet.add(key);
    }

    /** @type {string[]} */
    const merged = [];
    let nextCursor = 0;
    let lastZoneSlotIndex = -1;

    for (const entry of normalizedExisting) {
        if (zoneKeySet.has(entry)) {
            if (nextCursor < normalizedNext.length) {
                merged.push(normalizedNext[nextCursor]);
                nextCursor += 1;
                lastZoneSlotIndex = merged.length - 1;
            }
        } else {
            merged.push(entry);
        }
    }

    if (nextCursor < normalizedNext.length) {
        const remaining = normalizedNext.slice(nextCursor);
        if (lastZoneSlotIndex >= 0) {
            merged.splice(lastZoneSlotIndex + 1, 0, ...remaining);
        } else {
            merged.push(...remaining);
        }
    }

    if (merged.length <= MAX_RIBBON_ORDER_ITEMS) {
        return normalizeRibbonOrderList(merged);
    }

    // Enforce MAX_RIBBON_ORDER_ITEMS while preserving every actively reordered item in this zone.
    const requiredSet = new Set(normalizedNext);
    let overflow = merged.length - MAX_RIBBON_ORDER_ITEMS;
    /** @type {string[]} */
    const trimmedReversed = [];
    for (let index = merged.length - 1; index >= 0; index -= 1) {
        const candidate = merged[index];
        if (overflow > 0 && !requiredSet.has(candidate)) {
            overflow -= 1;
            continue;
        }
        trimmedReversed.push(candidate);
    }
    trimmedReversed.reverse();
    return normalizeRibbonOrderList(trimmedReversed);
}

/**
 * Normalizes a raw `app.ribbon_order` value (string list or 1-element NOM scalar string)
 * into a deduplicated, bounded array of valid canonical entry keys.
 * @param {unknown} rawOrder Raw config value.
 * @returns {string[]}
 */
export function normalizeRibbonOrderList(rawOrder) {
    const rawEntries = Array.isArray(rawOrder)
        ? rawOrder
        : typeof rawOrder === "string"
          ? [rawOrder]
          : [];
    /** @type {string[]} */
    const normalized = [];
    /** @type {Set<string>} */
    const seen = new Set();
    for (const candidate of rawEntries) {
        if (typeof candidate !== "string" || seen.has(candidate)) {
            continue;
        }
        if (!isValidRibbonOrderEntry(candidate)) {
            continue;
        }
        seen.add(candidate);
        normalized.push(candidate);
        if (normalized.length >= MAX_RIBBON_ORDER_ITEMS) {
            break;
        }
    }
    return normalized;
}

/**
 * Removes all entries owned by any plugin ID in `disabledPluginIds` from `existingOrder`.
 * @param {ReadonlyArray<string>} existingOrder Current `app.ribbon_order` list.
 * @param {ReadonlySet<string> | ReadonlyArray<string>} disabledPluginIds Disabled plugin identifiers.
 * @returns {string[]}
 */
export function pruneRibbonOrderForPlugins(existingOrder, disabledPluginIds) {
    const disabledSet =
        disabledPluginIds instanceof Set ? disabledPluginIds : new Set(disabledPluginIds ?? []);
    const normalized = normalizeRibbonOrderList(existingOrder);
    if (disabledSet.size === 0 || normalized.length === 0) {
        return normalized;
    }
    return normalized.filter((entry) => {
        const ownerPluginId = extractRibbonOrderPluginId(entry);
        return ownerPluginId === null || !disabledSet.has(ownerPluginId);
    });
}

/**
 * Computes the insertion slot and drop indicator edge for a dragged ribbon icon along either
 * the vertical (left rail) or horizontal (mobile bottom bar) axis.
 * @param {ReadonlyArray<{ end: number, key: string, mid: number, start: number }>} itemMetrics Measured item bounds along the active axis.
 * @param {number} sourceIndex Original index of the dragged button.
 * @param {number} pointerCoord Scroll-adjusted pointer coordinate along the active axis.
 * @returns {{ destinationIndex: number, indicatorEdge: "after" | "before" | null, indicatorIndex: number, insertIndex: number, moved: boolean }}
 */
export function resolveRibbonDropTarget(itemMetrics, sourceIndex, pointerCoord) {
    const count = itemMetrics.length;
    if (count < 2 || sourceIndex < 0 || sourceIndex >= count) {
        return {
            destinationIndex: sourceIndex,
            indicatorEdge: null,
            indicatorIndex: -1,
            insertIndex: sourceIndex,
            moved: false,
        };
    }
    let insertIndex = count;
    for (let index = 0; index < count; index += 1) {
        if (pointerCoord < itemMetrics[index].mid) {
            insertIndex = index;
            break;
        }
    }
    if (insertIndex === sourceIndex || insertIndex === sourceIndex + 1) {
        return {
            destinationIndex: sourceIndex,
            indicatorEdge: null,
            indicatorIndex: -1,
            insertIndex,
            moved: false,
        };
    }
    const destinationIndex = insertIndex > sourceIndex ? insertIndex - 1 : insertIndex;
    const indicatorEdge = insertIndex < count ? "before" : "after";
    const indicatorIndex = insertIndex < count ? insertIndex : count - 1;
    return {
        destinationIndex,
        indicatorEdge,
        indicatorIndex,
        insertIndex,
        moved: true,
    };
}

/**
 * Sorts ribbon items so entries present in `savedOrder` appear first in saved order, followed by
 * any remaining items sorted by default `(order, id)`.
 * @template {{ id: string, order: number, orderKey?: string | null }} T
 * @param {ReadonlyArray<T>} items Zone ribbon items.
 * @param {ReadonlyArray<string>} savedOrder Normalized saved `app.ribbon_order`.
 * @returns {T[]}
 */
export function sortRibbonItemsWithOrder(items, savedOrder) {
    const defaultSorted = /** @type {T[]} */ (sortByOrderThenId([...items]));
    if (!Array.isArray(savedOrder) || savedOrder.length === 0) {
        return defaultSorted;
    }
    /** @type {Map<string, number>} */
    const rankByKey = new Map();
    for (let index = 0; index < savedOrder.length; index += 1) {
        const key = savedOrder[index];
        if (!rankByKey.has(key)) {
            rankByKey.set(key, index);
        }
    }
    /** @type {Array<{ item: T, rank: number }>} */
    const ordered = [];
    /** @type {T[]} */
    const unordered = [];
    for (const item of defaultSorted) {
        const rank = typeof item.orderKey === "string" ? rankByKey.get(item.orderKey) : undefined;
        if (rank !== undefined) {
            ordered.push({ item, rank });
        } else {
            unordered.push(item);
        }
    }
    ordered.sort((left, right) => left.rank - right.rank);
    return [...ordered.map((entry) => entry.item), ...unordered];
}

/**
 * Collects direct draggable ribbon buttons inside a zone container in DOM order.
 * @param {HTMLElement} container Zone container element.
 * @returns {HTMLElement[]}
 */
function collectDraggableButtons(container) {
    /** @type {HTMLElement[]} */
    const buttons = [];
    const children = container.children ?? [];
    for (let index = 0; index < children.length; index += 1) {
        const candidate = /** @type {HTMLElement} */ (children[index]);
        if (
            typeof candidate?.dataset?.ribbonOrderKey === "string" &&
            candidate.dataset.ribbonOrderKey.length > 0
        ) {
            buttons.push(candidate);
        }
    }
    return buttons;
}

/**
 * Returns true when `value` contains ASCII control bytes, C1 controls, BOM, or bidi control scalars.
 * @param {string} value Candidate key string.
 * @returns {boolean}
 */
function hasForbiddenRibbonKeyChar(value) {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (
            code <= 0x1f ||
            (code >= 0x7f && code <= 0x9f) ||
            code === 0x061c ||
            code === 0x200e ||
            code === 0x200f ||
            (code >= 0x202a && code <= 0x202e) ||
            (code >= 0x2066 && code <= 0x2069) ||
            code === 0xfeff
        ) {
            return true;
        }
    }
    return false;
}

/**
 * Measures each draggable button's start, end, and midpoint along the active ribbon axis once.
 * @param {ReadonlyArray<HTMLElement>} buttons Draggable buttons in DOM order.
 * @param {boolean} horizontal True for horizontal mobile bottom bar, false for vertical left rail.
 * @returns {Array<{ end: number, key: string, mid: number, start: number }>}
 */
function measureZoneButtonMetrics(buttons, horizontal) {
    return buttons.map((button) => {
        const rect = button.getBoundingClientRect();
        const start = horizontal ? rect.left : rect.top;
        const end = horizontal ? rect.right : rect.bottom;
        return {
            end,
            key: button.dataset?.ribbonOrderKey ?? "",
            mid: (start + end) / 2,
            start,
        };
    });
}

/**
 * Returns a shallow copy of `items` with the element at `fromIndex` moved to `toIndex`.
 * @template T
 * @param {ReadonlyArray<T>} items Input array.
 * @param {number} fromIndex Source index.
 * @param {number} toIndex Destination index.
 * @returns {T[]}
 */
function moveArrayItem(items, fromIndex, toIndex) {
    const next = [...items];
    const [moved] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, moved);
    return next;
}

/**
 * Releases pointer capture safely on `element` without throwing in synthetic DOM environments.
 * @param {HTMLElement | null} element Captured element.
 * @param {number | null} pointerId Captured pointer identifier.
 */
function releaseCapturedPointer(element, pointerId) {
    if (element === null || pointerId === null || typeof element.releasePointerCapture !== "function") {
        return;
    }
    try {
        element.releasePointerCapture(pointerId);
    } catch {
        // Ignore already-released or synthetic pointer captures.
    }
}

/**
 * Computes the exact UTF-8 byte length of a JavaScript string without intermediate buffer allocations.
 * @param {string} value Input string.
 * @returns {number}
 */
function utf8ByteLength(value) {
    let bytes = 0;
    for (let index = 0; index < value.length; index += 1) {
        const codeUnit = value.charCodeAt(index);
        if (codeUnit <= 0x7f) {
            bytes += 1;
        } else if (codeUnit <= 0x7ff) {
            bytes += 2;
        } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && index + 1 < value.length) {
            const lowSurrogate = value.charCodeAt(index + 1);
            if (lowSurrogate >= 0xdc00 && lowSurrogate <= 0xdfff) {
                bytes += 4;
                index += 1;
            } else {
                bytes += 3;
            }
        } else {
            bytes += 3;
        }
    }
    return bytes;
}
