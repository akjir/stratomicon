// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Region A (Left Ribbon / Mobile Bottom Navigation Bar) controller listing plugin window
 * launchers with per-plugin open-window indicators, plugin ribbon actions, Core bottom utility
 * slots, balance/switcher controls, and anchored Vault/Settings buttons.
 */

import { sortByOrderThenId } from "./shell_dom.js";
import { createShellIcon } from "./shell_icons.js";

/**
 * Creates the Region A Ribbon launcher bar controller bound to static skeleton containers.
 * @param {{ container: HTMLElement, documentObject: Document, onBalanceSplits: () => void, onLaunchPlugin: (typeId: string) => void, onOpenFastSwitcher: () => void, store: TileWorkspaceStore }} options Ribbon dependencies.
 */
export function createRibbonBar(options) {
    const {
        container,
        documentObject,
        onBalanceSplits,
        onLaunchPlugin,
        onOpenFastSwitcher,
        store,
    } = options;

    const actionsHost =
        container.querySelector("#tile-ribbon-actions") ??
        createContainer(documentObject, "div", "tile-ribbon-actions");
    const bottomPluginsHost =
        container.querySelector("#tile-ribbon-bottom-plugins") ??
        createContainer(documentObject, "div", "tile-ribbon-bottom-plugins");
    const balanceBtn = container.querySelector("#tile-ribbon-balance-btn");
    const mobileSwitcherBtn = container.querySelector("#tile-ribbon-switcher-btn");

    const abortController = new AbortController();
    const disposers = [];
    /** @type {Map<string, Record<string, any>>} */
    const buttonEntries = new Map();

    const bind = (target, eventName, handler) => {
        if (!target || typeof target.addEventListener !== "function") {
            return;
        }
        target.addEventListener(eventName, handler);
        disposers.push(() => target.removeEventListener(eventName, handler));
    };

    if (balanceBtn && balanceBtn.childNodes.length === 0) {
        balanceBtn.appendChild(createShellIcon(documentObject, "balance"));
    }
    if (mobileSwitcherBtn && mobileSwitcherBtn.childNodes.length === 0) {
        mobileSwitcherBtn.appendChild(createShellIcon(documentObject, "grid"));
    }

    bind(balanceBtn, "click", onBalanceSplits);
    bind(mobileSwitcherBtn, "click", onOpenFastSwitcher);

    const getOrCreateButtonEntry = (key, kind, spec) => {
        let entry = buttonEntries.get(key);
        if (entry) {
            entry.spec = spec;
            return entry;
        }
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "tile-ribbon-btn";

        const labelSpan = documentObject.createElement("span");
        labelSpan.className = "tile-ribbon-mobile-label";

        const badgeSpan = documentObject.createElement("span");
        badgeSpan.className = "tile-ribbon-count";

        entry = {
            ariaLabel: "",
            badgeActive: null,
            badgeSpan,
            badgeText: "",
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

        button.addEventListener(
            "click",
            () => {
                if (entry.kind === "window") {
                    onLaunchPlugin(entry.spec.typeId);
                    return;
                }
                if (typeof entry.spec?.onClick !== "function") {
                    return;
                }
                try {
                    entry.spec.onClick();
                } catch {
                    // Isolate plugin ribbon action failures so shell chrome stays responsive.
                }
            },
            { signal: abortController.signal }
        );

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
            : `${typeSpec.title} (click to open new window)`;
        const nextLabel = String(typeSpec.title ?? "").split(" ")[0];
        const nextShowBadge = countInWorkspace > 0 || totalCount > 0;
        const nextBadgeActive = countInWorkspace > 0;
        const nextBadgeText = nextShowBadge
            ? String(countInWorkspace > 0 ? countInWorkspace : totalCount)
            : "";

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

    const syncRibbonActionButton = (action) => {
        const key = `action:${action.id}`;
        const entry = getOrCreateButtonEntry(key, "action", action);
        const button = entry.element;
        const pressed = evaluateActionActive(action);
        const nextTitle = action.tooltip || action.title;
        const nextLabel = String(action.title ?? "").split(" ")[0];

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
        const activeWorkspaceId = store.getActiveWorkspaceId();
        const activeWorkspace = store.getActiveWorkspace();
        const focusedRecord = activeWorkspace?.focusedWindowId
            ? store.getWindow(activeWorkspace.focusedWindowId)
            : null;
        const focusedTypeId = focusedRecord?.typeId ?? null;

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
            if (!isWindowTypeVisibleOnRibbon(typeSpec)) {
                continue;
            }
            if (typeSpec.placement === "bottom") {
                bottomItems.push({
                    id: typeSpec.typeId,
                    kind: "window",
                    order: typeSpec.order,
                    spec: typeSpec,
                });
            } else if (typeSpec.placement !== "none") {
                topItems.push({
                    id: typeSpec.typeId,
                    kind: "window",
                    order: typeSpec.order,
                    spec: typeSpec,
                });
            }
        }

        for (const action of renderContext.ribbonActions ?? []) {
            topItems.push({
                id: action.id,
                kind: "action",
                order: action.order,
                spec: action,
            });
        }
        for (const action of renderContext.ribbonBottomActions ?? []) {
            bottomItems.push({
                id: action.id,
                kind: "action",
                order: action.order,
                spec: action,
            });
        }

        const activeKeys = new Set();
        const topButtons = [];
        for (const item of sortByOrderThenId(topItems)) {
            activeKeys.add(`${item.kind}:${item.id}`);
            topButtons.push(
                item.kind === "window"
                    ? syncWindowLauncherButton(
                          item.spec,
                          workspaceCountsByType,
                          totalCountsByType,
                          focusedTypeId
                      )
                    : syncRibbonActionButton(item.spec)
            );
        }
        reconcileElementChildren(actionsHost, topButtons);

        const bottomButtons = [];
        for (const item of sortByOrderThenId(bottomItems)) {
            activeKeys.add(`${item.kind}:${item.id}`);
            bottomButtons.push(
                item.kind === "window"
                    ? syncWindowLauncherButton(
                          item.spec,
                          workspaceCountsByType,
                          totalCountsByType,
                          focusedTypeId
                      )
                    : syncRibbonActionButton(item.spec)
            );
        }
        reconcileElementChildren(bottomPluginsHost, bottomButtons);
        const shouldHideBottom = bottomButtons.length === 0;
        if (bottomPluginsHost.hidden !== shouldHideBottom) {
            bottomPluginsHost.hidden = shouldHideBottom;
        }

        for (const key of [...buttonEntries.keys()]) {
            if (!activeKeys.has(key)) {
                buttonEntries.delete(key);
            }
        }
    };

    return {
        dispose() {
            abortController.abort();
            buttonEntries.clear();
            for (const dispose of disposers) {
                dispose();
            }
            disposers.length = 0;
        },
        render,
    };
}

function createContainer(documentObject, tagName, className) {
    const node = documentObject.createElement(tagName);
    node.className = className;
    return node;
}

function evaluateActionActive(action) {
    if (typeof action?.isActive !== "function") {
        return false;
    }
    try {
        return Boolean(action.isActive());
    } catch {
        return false;
    }
}

function isWindowTypeVisibleOnRibbon(typeSpec) {
    if (typeSpec.placement === "none") {
        return false;
    }
    if (typeof typeSpec.ribbonVisible === "function") {
        try {
            return Boolean(typeSpec.ribbonVisible());
        } catch {
            return false;
        }
    }
    return typeSpec.ribbonVisible !== false;
}

function reconcileElementChildren(parent, desiredChildren) {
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
