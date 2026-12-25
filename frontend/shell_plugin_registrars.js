// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-plugin App Shell UI slot registrar factories for the four Tile Shell extension regions
 * (`window`, `top_bar`, `ribbon_action`; `settings` is managed by `settings_view.js`).
 */

import { canUseCoreBottomPlacement, runCleanup, runMount } from "./shell_dom.js";

/**
 * Creates the `registerRibbonAction` handler enforcing Core-only `placement: "bottom"` access.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {ShellPluginApi["registerRibbonAction"]}
 */
export function createRibbonActionRegistrar(context, plugin) {
    const { renderRibbon, state } = context;
    return (spec) => {
        /** @type {"top" | "bottom"} */
        const placement = spec?.placement === "bottom" ? "bottom" : "top";
        if (placement === "bottom" && !canUseCoreBottomPlacement(plugin)) {
            throw new Error(
                "Only verified Core plugins declaring a bottom placement slot may register bottom ribbon actions."
            );
        }
        const targetList = placement === "bottom" ? state.ribbonBottomActions : state.ribbonActions;
        const entry = {
            icon: spec.icon ?? "plug",
            id: spec.id,
            isActive: typeof spec.isActive === "function" ? spec.isActive : null,
            onClick: spec.onClick,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            placement,
            pluginId: plugin.id,
            title: spec.title || spec.id,
            tooltip: spec.tooltip ?? spec.title ?? spec.id,
        };
        targetList.push(entry);
        renderRibbon();
        return () => {
            removeArrayEntry(targetList, entry);
            renderRibbon();
        };
    };
}

/**
 * Creates the `registerTopBarStatusItem` handler bound to a single plugin ID.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {string} pluginId Verified plugin identifier.
 * @returns {ShellPluginApi["registerTopBarStatusItem"]}
 */
export function createTopBarStatusItemRegistrar(context, pluginId) {
    const { documentObject, renderTopBar, state } = context;
    return (spec) => {
        const container = documentObject.createElement("div");
        container.className = "tile-topbar-plugin-item";
        container.setAttribute("data-plugin-id", pluginId);
        container.setAttribute("data-topbar-item-id", spec.id);
        const cleanup = runMount(spec.mount, container);
        /** @type {ShellTopBarItemEntry} */
        const entry = {
            container,
            id: spec.id,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            pluginId,
        };
        state.topBarItems.push(entry);
        renderTopBar();
        return () => {
            try {
                runCleanup(cleanup);
            } finally {
                removeArrayEntry(state.topBarItems, entry);
                renderTopBar();
            }
        };
    };
}

/**
 * Creates the `registerWindowType` handler enforcing unique window type IDs, Core-only bottom
 * placement, single vs multi window cardinality, and manifest capability verification.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @returns {ShellPluginApi["registerWindowType"]}
 */
export function createWindowTypeRegistrar(context, plugin) {
    const { workspaceStore } = context;
    const isCore = plugin.origin === "core";
    const pluginId = plugin.id;

    return (spec) => {
        const typeId = typeof spec?.id === "string" ? spec.id.trim() : "";
        if (typeId.length === 0) {
            throw new Error("Window type ID must be a non-empty string.");
        }
        if (workspaceStore.getWindowType(typeId) !== null) {
            throw new Error(`Window type ID ${typeId} is already registered.`);
        }
        /** @type {"top" | "bottom" | "none"} */
        const placement =
            spec.placement === "bottom" || spec.placement === "none" ? spec.placement : "top";
        if (placement === "bottom" && !canUseCoreBottomPlacement(plugin)) {
            throw new Error(
                "Only verified Core plugins declaring a bottom placement slot may register bottom ribbon windows."
            );
        }
        const declaredCapabilities = collectDeclaredWindowCapabilities(plugin, typeId);
        const requestedCapabilities = Array.isArray(spec.capabilities) ? spec.capabilities : [];
        const verifiedCapabilities = requestedCapabilities.filter(
            (cap) => typeof cap === "string" && (isCore || declaredCapabilities.has(cap))
        );

        const windowMode = spec.windowMode === "single" ? "single" : "multi";
        workspaceStore.registerWindowType({
            canRestore: typeof spec.canRestore === "function" ? spec.canRestore : null,
            capabilities: verifiedCapabilities,
            default: Boolean(spec.default),
            description: typeof spec.description === "string" ? spec.description : "",
            icon: spec.icon ?? "plug",
            minHeightPx: spec.minHeight,
            minWidthPx: spec.minWidth,
            mount: spec.mount,
            onOpenEntity: typeof spec.onOpenEntity === "function" ? spec.onOpenEntity : null,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            origin: plugin.origin ?? "external",
            placement,
            pluginId,
            ribbonVisible:
                typeof spec.ribbonVisible === "function"
                    ? spec.ribbonVisible
                    : spec.ribbonVisible !== false,
            singleton: windowMode === "single",
            title: spec.title || typeId,
            typeId,
            windowMode,
        });

        return () => {
            workspaceStore.unregisterWindowType(typeId);
        };
    };
}

/**
 * Removes an exact item reference from an array in place when present.
 * @param {Array<any>} targetList Mutable array of registered entries.
 * @param {any} entry Item reference to remove.
 */
export function removeArrayEntry(targetList, entry) {
    const index = targetList.indexOf(entry);
    if (index !== -1) {
        targetList.splice(index, 1);
    }
}

function collectDeclaredWindowCapabilities(plugin, typeId) {
    const allowed = new Set();
    if (!Array.isArray(plugin?.uiSlots)) {
        return allowed;
    }
    for (const slot of plugin.uiSlots) {
        if (slot?.region !== "window") {
            continue;
        }
        if (slot.id === typeId || `${plugin.id}:${slot.id}` === typeId) {
            for (const cap of slot.capabilities ?? []) {
                if (typeof cap === "string") {
                    allowed.add(cap);
                }
            }
        }
    }
    return allowed;
}
