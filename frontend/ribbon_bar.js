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

    const disposers = [];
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

    const buildWindowLauncherButton = (typeSpec, activeWorkspaceId, focusedTypeId) => {
        const countInWorkspace = store.getWindowCountByType(typeSpec.typeId, activeWorkspaceId);
        const totalCount = store.getWindowCountByType(typeSpec.typeId);
        const isFocusedType = focusedTypeId === typeSpec.typeId;

        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "tile-ribbon-btn";
        button.dataset.typeId = typeSpec.typeId;
        button.dataset.pluginId = typeSpec.pluginId;
        button.dataset.windowMode = typeSpec.windowMode;
        button.setAttribute("aria-pressed", String(isFocusedType));
        button.setAttribute("aria-label", typeSpec.title);
        button.title = typeSpec.singleton
            ? `${typeSpec.title} (single window; click to focus or open)`
            : `${typeSpec.title} (click to open new window)`;

        button.appendChild(createShellIcon(documentObject, typeSpec.icon));
        const labelSpan = documentObject.createElement("span");
        labelSpan.className = "tile-ribbon-mobile-label";
        labelSpan.textContent = typeSpec.title.split(" ")[0];
        button.appendChild(labelSpan);

        if (countInWorkspace > 0 || totalCount > 0) {
            const badge = documentObject.createElement("span");
            badge.className =
                countInWorkspace > 0
                    ? "tile-ribbon-count tile-ribbon-count-active"
                    : "tile-ribbon-count";
            badge.textContent = String(countInWorkspace > 0 ? countInWorkspace : totalCount);
            button.appendChild(badge);
        }

        button.addEventListener("click", () => {
            onLaunchPlugin(typeSpec.typeId);
        });
        return button;
    };

    const buildRibbonActionButton = (action) => {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "tile-ribbon-btn";
        button.dataset.ribbonActionId = action.id;
        button.dataset.pluginId = action.pluginId;
        const pressed = typeof action.isActive === "function" ? Boolean(action.isActive()) : false;
        button.setAttribute("aria-pressed", String(pressed));
        button.setAttribute("aria-label", action.title);
        button.title = action.tooltip || action.title;

        button.appendChild(createShellIcon(documentObject, action.icon));
        const labelSpan = documentObject.createElement("span");
        labelSpan.className = "tile-ribbon-mobile-label";
        labelSpan.textContent = action.title.split(" ")[0];
        button.appendChild(labelSpan);

        button.addEventListener("click", () => {
            action.onClick();
        });
        return button;
    };

    const render = (renderContext = {}) => {
        const activeWorkspaceId = store.getActiveWorkspaceId();
        const activeWorkspace = store.getActiveWorkspace();
        const focusedRecord = activeWorkspace?.focusedWindowId
            ? store.getWindow(activeWorkspace.focusedWindowId)
            : null;
        const focusedTypeId = focusedRecord?.typeId ?? null;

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

        const topFragment = documentObject.createDocumentFragment();
        for (const item of sortByOrderThenId(topItems)) {
            topFragment.appendChild(
                item.kind === "window"
                    ? buildWindowLauncherButton(item.spec, activeWorkspaceId, focusedTypeId)
                    : buildRibbonActionButton(item.spec)
            );
        }
        actionsHost.replaceChildren(topFragment);

        const bottomFragment = documentObject.createDocumentFragment();
        for (const item of sortByOrderThenId(bottomItems)) {
            bottomFragment.appendChild(
                item.kind === "window"
                    ? buildWindowLauncherButton(item.spec, activeWorkspaceId, focusedTypeId)
                    : buildRibbonActionButton(item.spec)
            );
        }
        bottomPluginsHost.replaceChildren(bottomFragment);
        bottomPluginsHost.hidden = bottomItems.length === 0;
    };

    return {
        dispose() {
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
