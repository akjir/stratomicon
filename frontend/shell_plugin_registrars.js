// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-plugin App Shell UI slot registrar factories (ribbon, side panels, status bar, titlebar,
 * and viewports).
 */

import { canUseCoreBottomRibbon, isValidSidePanel, runCleanup, runMount } from "./shell_dom.js";

/**
 * Creates the `registerPanelFooter` handler bound to a single plugin ID.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {string} pluginId Verified plugin identifier.
 * @returns {ShellPluginApi["registerPanelFooter"]}
 */
export function createPanelFooterRegistrar(context, pluginId) {
    const { documentObject, renderSidePanelFooter, state, syncPanelLayout } = context;
    return (side, spec) => {
        if (!isValidSidePanel(side)) {
            return () => {};
        }
        const targetList = side === "left" ? state.leftFooterItems : state.rightFooterItems;
        const container = documentObject.createElement("div");
        container.className = "side-panel-footer-item";
        container.setAttribute("data-plugin-id", pluginId);
        container.setAttribute("data-footer-item-id", spec.id);
        const cleanup = runMount(spec.mount, container);
        /** @type {ShellSlotItemEntry} */
        const entry = {
            container,
            id: spec.id,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            pane: spec?.pane === "right" ? "right" : "left",
            pluginId,
        };
        targetList.push(entry);
        renderSidePanelFooter(side);
        syncPanelLayout();
        return () => {
            runCleanup(cleanup);
            removeArrayEntry(targetList, entry);
            renderSidePanelFooter(side);
            syncPanelLayout();
        };
    };
}

/**
 * Creates the `registerPanelView` handler bound to a single verified plugin descriptor.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @returns {ShellPluginApi["registerPanelView"]}
 */
export function createPanelViewRegistrar(context, plugin) {
    const { documentObject, renderSidePanel, state, syncPanelLayout } = context;
    const isCore = plugin.origin === "core";
    const pluginId = plugin.id;
    return (side, spec) => {
        if (!isValidSidePanel(side)) {
            return () => {};
        }
        const targetList = side === "left" ? state.leftViews : state.rightViews;
        const container = documentObject.createElement("div");
        container.className = spec.paneClassName
            ? `side-panel-pane ${spec.paneClassName}`
            : "side-panel-pane";
        container.setAttribute("data-plugin-id", pluginId);
        container.setAttribute("data-panel-view-id", spec.id);
        if (isCore && spec.paneElementId) {
            container.id = spec.paneElementId;
        }
        const cleanup = runMount(spec.mount, container);
        const entry = {
            container,
            default: Boolean(spec.default),
            icon: spec.icon ?? "plug",
            id: spec.id,
            onActivate: spec.onActivate ?? null,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            pluginId,
            tabElementId: isCore ? (spec.tabElementId ?? null) : null,
            title: spec.title || spec.id,
        };
        targetList.push(entry);
        renderSidePanel(side);
        syncPanelLayout();
        return () => {
            runCleanup(cleanup);
            removeArrayEntry(targetList, entry);
            renderSidePanel(side);
            syncPanelLayout();
        };
    };
}

/**
 * Creates the `registerRibbonAction` handler enforcing Core-only `ribbon_bottom` slot access.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {ShellPluginApi["registerRibbonAction"]}
 */
export function createRibbonActionRegistrar(context, plugin) {
    const { renderRibbonActions, state } = context;
    const isCore = plugin.origin === "core";
    return (spec) => {
        /** @type {"top" | "bottom"} */
        const placement = spec?.placement === "bottom" ? "bottom" : "top";
        if (placement === "bottom" && !canUseCoreBottomRibbon(plugin)) {
            throw new Error(
                "Only verified Core plugins declaring a ribbon_bottom slot may register bottom ribbon actions."
            );
        }
        const targetList = placement === "bottom" ? state.ribbonBottomActions : state.ribbonActions;
        const entry = {
            elementId: isCore ? (spec.elementId ?? null) : null,
            icon: spec.icon ?? "plug",
            id: spec.id,
            isActive: spec.isActive ?? null,
            onClick: spec.onClick,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            placement,
            pluginId: plugin.id,
            title: spec.title || spec.id,
            tooltip: spec.tooltip ?? spec.title ?? spec.id,
        };
        targetList.push(entry);
        renderRibbonActions();
        return () => {
            removeArrayEntry(targetList, entry);
            renderRibbonActions();
        };
    };
}

/**
 * Creates the `registerStatusItem` handler bound to a single plugin ID.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {string} pluginId Verified plugin identifier.
 * @returns {ShellPluginApi["registerStatusItem"]}
 */
export function createStatusItemRegistrar(context, pluginId) {
    const { documentObject, renderStatusItems, state } = context;
    return (spec) => {
        const container = documentObject.createElement("div");
        container.className = "status-bar-plugin-item";
        container.setAttribute("data-plugin-id", pluginId);
        container.setAttribute("data-status-item-id", spec.id);
        const cleanup = runMount(spec.mount, container);
        /** @type {ShellStatusItemEntry} */
        const entry = {
            align: spec.align === "left" ? "left" : "right",
            container,
            id: spec.id,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            pluginId,
        };
        state.statusItems.push(entry);
        renderStatusItems();
        return () => {
            runCleanup(cleanup);
            removeArrayEntry(state.statusItems, entry);
            renderStatusItems();
        };
    };
}

/**
 * Creates the `registerTitlebarItem` handler bound to a single plugin ID.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {string} pluginId Verified plugin identifier.
 * @returns {ShellPluginApi["registerTitlebarItem"]}
 */
export function createTitlebarItemRegistrar(context, pluginId) {
    const { documentObject, renderTitlebarSlot, state } = context;
    return (spec) => {
        const container = documentObject.createElement("div");
        container.className = "titlebar-plugin-item";
        container.setAttribute("data-plugin-id", pluginId);
        const cleanup = runMount(spec.mount, container);
        /** @type {ShellSlotItemEntry} */
        const entry = {
            container,
            id: spec.id,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            pane: spec?.pane === "right" ? "right" : "left",
            pluginId,
        };
        state.titlebarItems.push(entry);
        renderTitlebarSlot();
        return () => {
            runCleanup(cleanup);
            removeArrayEntry(state.titlebarItems, entry);
            renderTitlebarSlot();
        };
    };
}

/**
 * Creates the `registerViewport` handler enforcing unique viewport IDs and Core default precedence.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @returns {ShellPluginApi["registerViewport"]}
 */
export function createViewportRegistrar(context, plugin) {
    const { activateViewport, disposeViewportPanes, ensureActiveViewport, state } = context;
    const isCore = plugin.origin === "core";
    const pluginId = plugin.id;
    return (spec) => {
        const viewportId = typeof spec?.id === "string" ? spec.id.trim() : "";
        if (viewportId.length === 0) {
            throw new Error("Viewport ID must be a non-empty string.");
        }
        if (state.viewports.some((existing) => existing.id === viewportId)) {
            throw new Error(`Viewport ID ${viewportId} is already registered.`);
        }
        const entry = {
            canRestore: typeof spec.canRestore === "function" ? spec.canRestore : null,
            default: Boolean(spec.default),
            id: viewportId,
            mount: spec.mount,
            onExternalFileDrop:
                typeof spec.onExternalFileDrop === "function" ? spec.onExternalFileDrop : null,
            onFocusPane: typeof spec.onFocusPane === "function" ? spec.onFocusPane : null,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            origin: plugin.origin ?? "external",
            pluginId,
            splittable: Boolean(spec.splittable),
            tabs: Boolean(spec.tabs),
            title: spec.title || viewportId,
        };
        state.viewports.push(entry);

        const activeViewport =
            state.viewports.find((existing) => existing.id === state.activeViewportId) ?? null;
        const canClaimDefault =
            entry.default &&
            (activeViewport === null ||
                (!activeViewport.default && isCore) ||
                (isCore && activeViewport.origin !== "core"));
        if (state.activeViewportId === null || canClaimDefault) {
            activateViewport(entry.id);
        }
        return () => {
            removeArrayEntry(state.viewports, entry);
            if (state.activeViewportId === entry.id) {
                disposeViewportPanes();
                state.activeViewportId = null;
                ensureActiveViewport();
            }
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
