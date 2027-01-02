// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Region A (Left Ribbon / Mobile Bottom Navigation Bar) controller hosting the pinned non-draggable
 * Fast Switcher trigger at the top/leading edge, reorderable plugin window launchers with open-window
 * indicators, plugin ribbon actions, Core bottom utility slots, and anchored Vault/Settings buttons.
 */

import { reconcileElementChildren } from "../shared/dom.js";
import { createShellIcon } from "../shared/icons.js";
import {
    areRibbonOrderListsEqual,
    buildRibbonActionOrderKey,
    buildRibbonWindowOrderKey,
    createRibbonDragController,
    mergeRibbonZoneOrder,
    normalizeRibbonOrderList,
    sortRibbonItemsWithOrder,
} from "./ribbon_drag.js";

/**
 * Creates the Region A Ribbon launcher bar controller bound to static skeleton containers.
 * @param {{ container: HTMLElement, documentObject: Document, globalObject?: StratomiconGlobalObject, onError?: ((topic: string, error: unknown) => void) | null, onLaunchPlugin: (typeId: string, launchOptions?: { forceNew?: boolean }) => void, onOpenFastSwitcher: (anchor?: HTMLElement | null) => void, onReorderItems?: (nextOrder: string[]) => void, store: TileWorkspaceStore }} options Ribbon dependencies.
 */
export function createRibbonBar(options) {
    const {
        container,
        documentObject,
        globalObject = /** @type {StratomiconGlobalObject} */ (globalThis),
        onError = null,
        onLaunchPlugin,
        onOpenFastSwitcher,
        onReorderItems = null,
        store,
    } = options;

    const reportError = (topic, error) => {
        if (typeof onError !== "function") {
            return;
        }
        try {
            onError(topic, error);
        } catch {
            // Isolate diagnostic reporter failures from ribbon execution.
        }
    };

    const actionsHost =
        container.querySelector("#tile-ribbon-actions") ??
        createContainer(documentObject, "div", "tile-ribbon-actions");
    const bottomPluginsHost =
        container.querySelector("#tile-ribbon-bottom-plugins") ??
        createContainer(documentObject, "div", "tile-ribbon-bottom-plugins");
    const switcherBtn = /** @type {HTMLButtonElement | null} */ (
        container.querySelector("#tile-ribbon-switcher-btn")
    );

    const abortController = new AbortController();
    const disposers = [];
    /** @type {Map<string, Record<string, any>>} */
    const buttonEntries = new Map();
    /** @type {Map<string, { icon: string, title: string }>} */
    const visualByOrderKey = new Map();
    /** @type {string[]} */
    let lastSavedOrder = [];
    /** @type {string[]} */
    let lastTopOrderKeys = [];
    /** @type {string[]} */
    let lastBottomOrderKeys = [];
    /** @type {Record<string, any>} */
    let lastRenderContext = {};
    /** @type {string | null} */
    let lastFocusedTypeId = null;
    let renderGeneration = 0;

    const bind = (target, eventName, handler) => {
        if (!target || typeof target.addEventListener !== "function") {
            return;
        }
        target.addEventListener(eventName, handler);
        disposers.push(() => target.removeEventListener(eventName, handler));
    };

    const isHorizontal = () => {
        const placement =
            container.dataset?.ribbonPlacement ??
            /** @type {HTMLElement | null} */ (container.closest?.("[data-ribbon-placement]"))
                ?.dataset?.ribbonPlacement ??
            documentObject.getElementById("app-shell")?.dataset?.ribbonPlacement ??
            "left";
        return placement === "bottom";
    };

    const handleZoneReorder = (visibleZoneKeys, nextZoneKeys) => {
        const nextOrder = mergeRibbonZoneOrder(lastSavedOrder, visibleZoneKeys, nextZoneKeys);
        if (areRibbonOrderListsEqual(lastSavedOrder, nextOrder)) {
            return;
        }
        lastSavedOrder = nextOrder;
        const beforeGeneration = renderGeneration;
        if (typeof onReorderItems === "function") {
            onReorderItems(nextOrder);
        }
        if (renderGeneration === beforeGeneration) {
            render({ ...lastRenderContext, ribbonOrder: nextOrder });
        }
    };

    const topDragController = createRibbonDragController({
        container: actionsHost,
        documentObject,
        getItemVisual: (orderKey) => visualByOrderKey.get(orderKey) ?? null,
        globalObject,
        isHorizontal,
        onReorderZone: (nextZoneKeys) => handleZoneReorder(lastTopOrderKeys, nextZoneKeys),
    });
    const bottomDragController = createRibbonDragController({
        container: bottomPluginsHost,
        documentObject,
        getItemVisual: (orderKey) => visualByOrderKey.get(orderKey) ?? null,
        globalObject,
        isHorizontal,
        onReorderZone: (nextZoneKeys) => handleZoneReorder(lastBottomOrderKeys, nextZoneKeys),
    });
    disposers.push(() => topDragController.dispose(), () => bottomDragController.dispose());

    if (switcherBtn && switcherBtn.childNodes.length === 0) {
        switcherBtn.appendChild(createShellIcon(documentObject, "grid"));
    }

    bind(switcherBtn, "click", () => onOpenFastSwitcher(switcherBtn));

    const setSwitcherOpen = (open) => {
        if (!switcherBtn) {
            return;
        }
        const nextValue = open ? "true" : "false";
        if (switcherBtn.getAttribute("aria-expanded") !== nextValue) {
            switcherBtn.setAttribute("aria-expanded", nextValue);
        }
    };

    const getOrCreateButtonEntry = (key, kind, spec) => {
        const existingEntry = buttonEntries.get(key);
        if (existingEntry) {
            existingEntry.spec = spec;
            return existingEntry;
        }
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "tile-ribbon-btn";

        const labelSpan = documentObject.createElement("span");
        labelSpan.className = "tile-ribbon-mobile-label";

        const badgeSpan = documentObject.createElement("span");
        badgeSpan.className = "tile-ribbon-count";

        const handleClick = (event) => {
            if (entry.kind === "window") {
                onLaunchPlugin(entry.spec.typeId, {
                    forceNew: Boolean(event?.ctrlKey),
                });
                return;
            }
            if (typeof entry.spec?.onClick !== "function") {
                return;
            }
            try {
                entry.spec.onClick();
            } catch (error) {
                reportError(
                    `ribbon.action:${entry.spec?.pluginId ?? ""}:${entry.spec?.id ?? ""}`,
                    error
                );
            }
        };

        const entry = {
            ariaLabel: "",
            badgeActive: null,
            badgeSpan,
            badgeText: "",
            dispose() {
                button.removeEventListener("click", handleClick);
            },
            element: button,
            hasBadge: false,
            iconName: "",
            iconNode: null,
            kind,
            labelSpan,
            labelText: "",
            pluginId: "",
            pressed: null,
            spec,
            title: "",
            windowMode: "",
        };

        button.addEventListener("click", handleClick, { signal: abortController.signal });

        buttonEntries.set(key, entry);
        return entry;
    };

    const syncWindowLauncherButton = (
        typeSpec,
        workspaceCountsByType,
        totalCountsByType,
        focusedTypeId
    ) => {
        const key = `window:${typeSpec.typeId}`;
        const entry = getOrCreateButtonEntry(key, "window", typeSpec);
        const button = entry.element;
        const countInWorkspace = workspaceCountsByType.get(typeSpec.typeId) ?? 0;
        const totalCount = totalCountsByType.get(typeSpec.typeId) ?? 0;
        const isFocusedType = focusedTypeId === typeSpec.typeId;
        const nextTitle = typeSpec.singleton
            ? `${typeSpec.title} (single window; click to focus or open)`
            : `${typeSpec.title} (click to focus or open; Ctrl+Click for new window)`;
        const nextLabel =
            typeof typeSpec.mobileLabel === "string" && typeSpec.mobileLabel.length > 0
                ? typeSpec.mobileLabel
                : String(typeSpec.title ?? "").split(" ")[0];
        const nextShowBadge = countInWorkspace > 0 || totalCount > 0;
        const nextBadgeActive = countInWorkspace > 0;
        const nextBadgeText = nextShowBadge
            ? String(countInWorkspace > 0 ? countInWorkspace : totalCount)
            : "";

        const nextOrderKey = buildRibbonWindowOrderKey(typeSpec.pluginId, typeSpec.typeId);
        if (nextOrderKey !== null) {
            if (button.dataset.ribbonOrderKey !== nextOrderKey) {
                button.dataset.ribbonOrderKey = nextOrderKey;
            }
            visualByOrderKey.set(nextOrderKey, {
                icon: String(typeSpec.icon ?? ""),
                title: String(typeSpec.title ?? ""),
            });
        } else if (button.dataset.ribbonOrderKey !== undefined) {
            delete button.dataset.ribbonOrderKey;
        }
        if (button.dataset.typeId !== typeSpec.typeId) {
            button.dataset.typeId = typeSpec.typeId;
        }
        if (entry.pluginId !== typeSpec.pluginId) {
            button.dataset.pluginId = typeSpec.pluginId;
            entry.pluginId = typeSpec.pluginId;
        }
        if (entry.windowMode !== typeSpec.windowMode) {
            button.dataset.windowMode = typeSpec.windowMode;
            entry.windowMode = typeSpec.windowMode;
        }
        if (entry.pressed !== isFocusedType) {
            button.setAttribute("aria-pressed", String(isFocusedType));
            entry.pressed = isFocusedType;
        }
        if (entry.ariaLabel !== typeSpec.title) {
            button.setAttribute("aria-label", typeSpec.title);
            entry.ariaLabel = typeSpec.title;
        }
        if (entry.title !== nextTitle) {
            button.title = nextTitle;
            entry.title = nextTitle;
        }
        if (entry.labelText !== nextLabel) {
            entry.labelSpan.textContent = nextLabel;
            entry.labelText = nextLabel;
        }

        let childrenChanged = false;
        if (entry.iconName !== typeSpec.icon || !entry.iconNode) {
            entry.iconNode = createShellIcon(documentObject, typeSpec.icon);
            entry.iconName = typeSpec.icon;
            childrenChanged = true;
        }
        if (entry.hasBadge !== nextShowBadge) {
            entry.hasBadge = nextShowBadge;
            childrenChanged = true;
        }
        if (nextShowBadge) {
            if (entry.badgeActive !== nextBadgeActive) {
                entry.badgeSpan.className = nextBadgeActive
                    ? "tile-ribbon-count tile-ribbon-count-active"
                    : "tile-ribbon-count";
                entry.badgeActive = nextBadgeActive;
            }
            if (entry.badgeText !== nextBadgeText) {
                entry.badgeSpan.textContent = nextBadgeText;
                entry.badgeText = nextBadgeText;
            }
        }
        if (childrenChanged) {
            const desiredChildren = nextShowBadge
                ? [entry.iconNode, entry.labelSpan, entry.badgeSpan]
                : [entry.iconNode, entry.labelSpan];
            reconcileElementChildren(button, desiredChildren);
        }
        return button;
    };

    const syncRibbonActionButton = (action, placementFallback) => {
        const key = buildRibbonActionKey(action, placementFallback);
        const entry = getOrCreateButtonEntry(key, "action", action);
        const button = entry.element;
        const pressed = evaluateActionActive(action, reportError);
        const nextTitle = action.tooltip || action.title;
        const nextLabel = String(action.title ?? "").split(" ")[0];

        const nextOrderKey = buildRibbonActionOrderKey(action.pluginId, action.id);
        if (nextOrderKey !== null) {
            if (button.dataset.ribbonOrderKey !== nextOrderKey) {
                button.dataset.ribbonOrderKey = nextOrderKey;
            }
            visualByOrderKey.set(nextOrderKey, {
                icon: String(action.icon ?? ""),
                title: String(action.title ?? ""),
            });
        } else if (button.dataset.ribbonOrderKey !== undefined) {
            delete button.dataset.ribbonOrderKey;
        }
        if (button.dataset.ribbonActionId !== action.id) {
            button.dataset.ribbonActionId = action.id;
        }
        if (entry.pluginId !== action.pluginId) {
            button.dataset.pluginId = action.pluginId;
            entry.pluginId = action.pluginId;
        }
        if (entry.pressed !== pressed) {
            button.setAttribute("aria-pressed", String(pressed));
            entry.pressed = pressed;
        }
        if (entry.ariaLabel !== action.title) {
            button.setAttribute("aria-label", action.title);
            entry.ariaLabel = action.title;
        }
        if (entry.title !== nextTitle) {
            button.title = nextTitle;
            entry.title = nextTitle;
        }
        if (entry.labelText !== nextLabel) {
            entry.labelSpan.textContent = nextLabel;
            entry.labelText = nextLabel;
        }
        if (entry.iconName !== action.icon || !entry.iconNode) {
            entry.iconNode = createShellIcon(documentObject, action.icon);
            entry.iconName = action.icon;
            reconcileElementChildren(button, [entry.iconNode, entry.labelSpan]);
        }
        return button;
    };

    const render = (renderContext = {}) => {
        renderGeneration += 1;
        lastRenderContext = renderContext;
        if (renderContext.ribbonOrder !== undefined) {
            lastSavedOrder = normalizeRibbonOrderList(renderContext.ribbonOrder);
        }

        const activeWorkspaceId = store.getActiveWorkspaceId();
        const activeWorkspace = store.getActiveWorkspace();
        const focusedRecord = activeWorkspace?.focusedWindowId
            ? store.getWindow(activeWorkspace.focusedWindowId)
            : null;
        const focusedTypeId = focusedRecord?.typeId ?? null;
        lastFocusedTypeId = focusedTypeId;

        /** @type {Map<string, number>} */
        const totalCountsByType = new Map();
        /** @type {Map<string, number>} */
        const workspaceCountsByType = new Map();
        for (const record of store.getAllWindows()) {
            totalCountsByType.set(record.typeId, (totalCountsByType.get(record.typeId) ?? 0) + 1);
            if (record.workspaceId === activeWorkspaceId) {
                workspaceCountsByType.set(
                    record.typeId,
                    (workspaceCountsByType.get(record.typeId) ?? 0) + 1
                );
            }
        }

        const allWindowTypes = store.getWindowTypes();
        const topItems = [];
        const bottomItems = [];

        for (const typeSpec of allWindowTypes) {
            if (!isWindowTypeVisibleOnRibbon(typeSpec, reportError)) {
                continue;
            }
            const orderKey = buildRibbonWindowOrderKey(typeSpec.pluginId, typeSpec.typeId);
            if (typeSpec.placement === "bottom") {
                bottomItems.push({
                    id: typeSpec.typeId,
                    kind: "window",
                    order: typeSpec.order,
                    orderKey,
                    spec: typeSpec,
                });
            } else if (typeSpec.placement !== "none") {
                topItems.push({
                    id: typeSpec.typeId,
                    kind: "window",
                    order: typeSpec.order,
                    orderKey,
                    spec: typeSpec,
                });
            }
        }

        for (const action of renderContext.ribbonActions ?? []) {
            topItems.push({
                id: action.id,
                key: buildRibbonActionKey(action, "top"),
                kind: "action",
                order: action.order,
                orderKey: buildRibbonActionOrderKey(action.pluginId, action.id),
                placement: "top",
                spec: action,
            });
        }
        for (const action of renderContext.ribbonBottomActions ?? []) {
            bottomItems.push({
                id: action.id,
                key: buildRibbonActionKey(action, "bottom"),
                kind: "action",
                order: action.order,
                orderKey: buildRibbonActionOrderKey(action.pluginId, action.id),
                placement: "bottom",
                spec: action,
            });
        }

        visualByOrderKey.clear();
        const activeKeys = new Set();
        const sortedTopItems = sortRibbonItemsWithOrder(topItems, lastSavedOrder);
        const topButtons = [];
        /** @type {string[]} */
        const nextTopOrderKeys = [];
        for (const item of sortedTopItems) {
            activeKeys.add(item.kind === "window" ? `window:${item.id}` : item.key);
            if (item.orderKey !== null) {
                nextTopOrderKeys.push(item.orderKey);
            }
            topButtons.push(
                item.kind === "window"
                    ? syncWindowLauncherButton(
                          item.spec,
                          workspaceCountsByType,
                          totalCountsByType,
                          focusedTypeId
                      )
                    : syncRibbonActionButton(item.spec, item.placement)
            );
        }
        lastTopOrderKeys = nextTopOrderKeys;
        const activeTopDragKey = topDragController.getActiveOrderKey();
        if (activeTopDragKey !== null && !nextTopOrderKeys.includes(activeTopDragKey)) {
            topDragController.cancel();
        }
        reconcileElementChildren(actionsHost, topButtons);

        const sortedBottomItems = sortRibbonItemsWithOrder(bottomItems, lastSavedOrder);
        const bottomButtons = [];
        /** @type {string[]} */
        const nextBottomOrderKeys = [];
        for (const item of sortedBottomItems) {
            activeKeys.add(item.kind === "window" ? `window:${item.id}` : item.key);
            if (item.orderKey !== null) {
                nextBottomOrderKeys.push(item.orderKey);
            }
            bottomButtons.push(
                item.kind === "window"
                    ? syncWindowLauncherButton(
                          item.spec,
                          workspaceCountsByType,
                          totalCountsByType,
                          focusedTypeId
                      )
                    : syncRibbonActionButton(item.spec, item.placement)
            );
        }
        lastBottomOrderKeys = nextBottomOrderKeys;
        const activeBottomDragKey = bottomDragController.getActiveOrderKey();
        if (activeBottomDragKey !== null && !nextBottomOrderKeys.includes(activeBottomDragKey)) {
            bottomDragController.cancel();
        }
        reconcileElementChildren(bottomPluginsHost, bottomButtons);
        const shouldHideBottom = bottomButtons.length === 0;
        if (bottomPluginsHost.hidden !== shouldHideBottom) {
            bottomPluginsHost.hidden = shouldHideBottom;
        }

        for (const [key, entry] of [...buttonEntries.entries()]) {
            if (!activeKeys.has(key)) {
                entry.dispose();
                buttonEntries.delete(key);
            }
        }
    };

    const syncFocusedWindowType = (nextFocusedTypeId) => {
        const normalizedNext =
            typeof nextFocusedTypeId === "string" && nextFocusedTypeId.length > 0
                ? nextFocusedTypeId
                : null;
        if (normalizedNext !== lastFocusedTypeId) {
            if (lastFocusedTypeId !== null) {
                const previousEntry = buttonEntries.get(`window:${lastFocusedTypeId}`);
                if (previousEntry && previousEntry.pressed !== false) {
                    previousEntry.element.setAttribute("aria-pressed", "false");
                    previousEntry.pressed = false;
                }
            }
            if (normalizedNext !== null) {
                const nextEntry = buttonEntries.get(`window:${normalizedNext}`);
                if (nextEntry && nextEntry.pressed !== true) {
                    nextEntry.element.setAttribute("aria-pressed", "true");
                    nextEntry.pressed = true;
                }
            }
            lastFocusedTypeId = normalizedNext;
        }
        for (const entry of buttonEntries.values()) {
            if (entry.kind === "action" && typeof entry.spec?.isActive === "function") {
                const pressed = evaluateActionActive(entry.spec, reportError);
                if (entry.pressed !== pressed) {
                    entry.element.setAttribute("aria-pressed", String(pressed));
                    entry.pressed = pressed;
                }
            }
        }
    };

    return {
        dispose() {
            abortController.abort();
            for (const entry of buttonEntries.values()) {
                entry.dispose();
            }
            buttonEntries.clear();
            visualByOrderKey.clear();
            for (const dispose of disposers) {
                dispose();
            }
            disposers.length = 0;
        },
        render,
        setSwitcherOpen,
        syncFocusedWindowType,
    };
}

function buildRibbonActionKey(action, fallbackPlacement) {
    const placement = action?.placement === "bottom" ? "bottom" : fallbackPlacement;
    return `action:${placement}:${action?.pluginId ?? ""}:${action?.id ?? ""}`;
}

function createContainer(documentObject, tagName, className) {
    const node = documentObject.createElement(tagName);
    node.className = className;
    return node;
}

function evaluateActionActive(action, reportError) {
    if (typeof action?.isActive !== "function") {
        return false;
    }
    try {
        return Boolean(action.isActive());
    } catch (error) {
        reportError(`ribbon.is_active:${action?.pluginId ?? ""}:${action?.id ?? ""}`, error);
        return false;
    }
}

function isWindowTypeVisibleOnRibbon(typeSpec, reportError) {
    if (typeSpec.placement === "none") {
        return false;
    }
    if (typeof typeSpec.ribbonVisible === "function") {
        try {
            return Boolean(typeSpec.ribbonVisible());
        } catch (error) {
            reportError(`ribbon.visible:${typeSpec?.pluginId ?? ""}:${typeSpec?.typeId ?? ""}`, error);
            return false;
        }
    }
    return typeSpec.ribbonVisible !== false;
}
