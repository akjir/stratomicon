// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-plugin App Shell UI slot registrar factories for the four Tile Shell extension regions
 * (`window`, `top_bar`, `ribbon_action`; `settings` is managed by `views/settings.js`).
 */

import { canUseCoreBottomPlacement, runCleanup, runMount } from "./dom.js";

const CONTROL_CHARS_PATTERN = /[\u0000-\u001F\u007F]/;
const CONTROL_CHARS_STRIP_PATTERN = /[\u0000-\u001F\u007F]+/g;
const DECLARATIVE_VIEW_PREFIX = "declarative-view:";
const MAX_LABEL_LENGTH = 160;
const MAX_REGISTRATION_ID_LENGTH = 128;
const MAX_RIBBON_ACTIONS_PER_PLUGIN = 8;
const MAX_TOP_BAR_ITEMS_PER_PLUGIN = 8;
const WHITESPACE_COLLAPSE_PATTERN = /\s+/g;

/**
 * Creates the `registerRibbonAction` handler enforcing plain-object validation, bounded IDs,
 * per-plugin caps, duplicate checks, and Core-only `placement: "bottom"` access.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {ShellPluginApi["registerRibbonAction"]}
 */
export function createRibbonActionRegistrar(context, plugin) {
    const { renderRibbon, state } = context;
    const pluginId = plugin.id;
    return (spec) => {
        if (!isPlainSpecObject(spec)) {
            throw new Error("Ribbon action spec must be a plain object.");
        }
        const actionId = validateRegistrationId(spec.id, "Ribbon action");
        if (typeof spec.onClick !== "function") {
            throw new Error("Ribbon action onClick must be a function.");
        }
        /** @type {"top" | "bottom"} */
        const placement = spec.placement === "bottom" ? "bottom" : "top";
        if (placement === "bottom" && !canUseCoreBottomPlacement(plugin)) {
            throw new Error(
                "Only verified Core plugins declaring a bottom placement slot may register bottom ribbon actions."
            );
        }
        if (hasDuplicateRibbonAction(state, pluginId, actionId)) {
            throw new Error(`Duplicate ribbon action ID ${actionId} for plugin ${pluginId}.`);
        }
        if (countOwnedRibbonActions(state, pluginId) >= MAX_RIBBON_ACTIONS_PER_PLUGIN) {
            throw new Error(
                `Plugin ${pluginId} exceeded maximum ribbon actions (${MAX_RIBBON_ACTIONS_PER_PLUGIN}).`
            );
        }
        const targetList = placement === "bottom" ? state.ribbonBottomActions : state.ribbonActions;
        const title = sanitizeLabelText(spec.title, actionId);
        const tooltip = sanitizeLabelText(spec.tooltip, title);
        const icon =
            typeof spec.icon === "string" &&
            spec.icon.trim().length > 0 &&
            !CONTROL_CHARS_PATTERN.test(spec.icon)
                ? spec.icon.trim()
                : "plug";
        const entry = {
            icon,
            id: actionId,
            isActive: typeof spec.isActive === "function" ? spec.isActive : null,
            onClick: spec.onClick,
            order: typeof spec.order === "number" && Number.isFinite(spec.order) ? spec.order : 100,
            placement,
            pluginId,
            title,
            tooltip,
        };
        targetList.push(entry);
        renderRibbon();
        context.emit?.("ribbon-actions:changed");
        let disposed = false;
        return () => {
            if (disposed) {
                return;
            }
            disposed = true;
            removeArrayEntry(targetList, entry);
            renderRibbon();
            context.emit?.("ribbon-actions:changed");
        };
    };
}

/**
 * Creates the `registerTopBarStatusItem` handler bound to a single plugin ID with validation,
 * duplicate rejection, per-plugin cap, and idempotent disposal.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {string} pluginId Verified plugin identifier.
 * @returns {ShellPluginApi["registerTopBarStatusItem"]}
 */
export function createTopBarStatusItemRegistrar(context, pluginId) {
    const { documentObject, renderTopBar, state } = context;
    return (spec) => {
        if (!isPlainSpecObject(spec)) {
            throw new Error("Top bar status item spec must be a plain object.");
        }
        const itemId = validateRegistrationId(spec.id, "Top bar status item");
        if (typeof spec.mount !== "function") {
            throw new Error("Top bar status item mount must be a function.");
        }
        let ownedCount = 0;
        for (const existing of state.topBarItems) {
            if (existing.pluginId !== pluginId) {
                continue;
            }
            if (existing.id === itemId) {
                throw new Error(
                    `Duplicate top bar status item ID ${itemId} for plugin ${pluginId}.`
                );
            }
            ownedCount += 1;
        }
        if (ownedCount >= MAX_TOP_BAR_ITEMS_PER_PLUGIN) {
            throw new Error(
                `Plugin ${pluginId} exceeded maximum top bar status items (${MAX_TOP_BAR_ITEMS_PER_PLUGIN}).`
            );
        }
        const container = documentObject.createElement("div");
        container.className = "tile-topbar-plugin-item";
        container.setAttribute("data-plugin-id", pluginId);
        container.setAttribute("data-topbar-item-id", itemId);
        const cleanup = runMount(spec.mount, container);
        /** @type {ShellTopBarItemEntry} */
        const entry = {
            container,
            id: itemId,
            order: typeof spec.order === "number" && Number.isFinite(spec.order) ? spec.order : 100,
            pluginId,
        };
        state.topBarItems.push(entry);
        renderTopBar();
        let disposed = false;
        return () => {
            if (disposed) {
                return;
            }
            disposed = true;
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
 * Creates the manifest-driven `mountWindowSlot` handler exposed on `context.shell`, resolving
 * window metadata (`id`, `title`, `icon`, `windowMode`, `placement`, `capabilities`, `minWidth`,
 * `minHeight`, `order`, `default`, `description`) strictly from `plugin.nom` `uiSlots` while
 * wiring runtime callbacks (`mount`, `canRestore`, `findWindowForVaultFile`, `mobileLabel`,
 * `onOpenEntity`, `onOpenLink`, `onOpenSystemFile`, `onOpenVaultFile`, `ribbonVisible`).
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @returns {ShellPluginApi["mountWindowSlot"]}
 */
export function createWindowSlotMounter(context, plugin) {
    const registerWindowType = createWindowTypeRegistrar(context, plugin);
    const pluginId = String(plugin?.id ?? "");

    return (slotId, mountOrOptions) => {
        if (typeof slotId !== "string" || slotId.trim().length === 0) {
            throw new Error("Window slot ID must be a non-empty string.");
        }
        const trimmedSlotId = slotId.trim();
        const declaredSlot = findDeclaredWindowSlot(plugin, trimmedSlotId);
        if (declaredSlot === null) {
            throw new Error(
                `Window slot "${trimmedSlotId}" is not declared in plugin.nom for ${pluginId}.`
            );
        }
        /** @type {WindowSlotMountOptions} */
        let options;
        if (typeof mountOrOptions === "function") {
            options = { mount: mountOrOptions };
        } else if (
            isPlainSpecObject(mountOrOptions) &&
            typeof mountOrOptions.mount === "function"
        ) {
            options = mountOrOptions;
        } else {
            throw new Error(
                "mountWindowSlot requires a mount function or plain options object with a mount function."
            );
        }

        const resolvedTypeId =
            pluginId.length > 0 && !declaredSlot.id.startsWith(`${pluginId}:`)
                ? `${pluginId}:${declaredSlot.id}`
                : declaredSlot.id;
        /** @type {"bottom" | "none" | "top"} */
        const placement =
            declaredSlot.placement === "bottom" || declaredSlot.placement === "none"
                ? declaredSlot.placement
                : "top";
        /** @type {TileWindowMode} */
        const windowMode = declaredSlot.windowMode === "single" ? "single" : "multi";
        const ribbonVisible =
            options.ribbonVisible !== undefined ? options.ribbonVisible : placement !== "none";
        const rawSlotDescription =
            typeof (/** @type {{ description?: unknown }} */ (declaredSlot).description) === "string"
                ? /** @type {{ description: string }} */ (declaredSlot).description
                : "";

        return registerWindowType({
            canRestore: options.canRestore,
            capabilities: Array.isArray(declaredSlot.capabilities)
                ? [...declaredSlot.capabilities]
                : [],
            default: Boolean(declaredSlot.default),
            description: rawSlotDescription || plugin.description || plugin.name || pluginId,
            findWindowForVaultFile: options.findWindowForVaultFile,
            icon: declaredSlot.icon ?? "plug",
            id: resolvedTypeId,
            minHeight: declaredSlot.minHeight ?? undefined,
            minWidth: declaredSlot.minWidth ?? undefined,
            mobileLabel: options.mobileLabel,
            mount: options.mount,
            onOpenEntity: options.onOpenEntity,
            onOpenLink: options.onOpenLink,
            onOpenSystemFile: options.onOpenSystemFile,
            onOpenVaultFile: options.onOpenVaultFile,
            order: Number.isFinite(declaredSlot.order) ? declaredSlot.order : 100,
            placement,
            ribbonVisible,
            title: declaredSlot.title || plugin.name || resolvedTypeId,
            windowMode,
        });
    };
}

/**
 * Creates the host-internal `registerWindowType` handler (used strictly by `declarative_views.js`,
 * `iframe_slots.js`, and `createWindowSlotMounter`) enforcing unique window type IDs, reserved
 * prefixes, non-Core `${pluginId}:` scoping, Core-only bottom placement, single vs multi window
 * cardinality, and manifest capability verification.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @param {{ allowDeclarativeViewPrefix?: boolean }} [registrarOptions] Internal host registrar options.
 * @returns {HostWindowTypeRegistrar}
 */
export function createWindowTypeRegistrar(context, plugin, registrarOptions = {}) {
    const { workspaceStore } = context;
    const isCore = plugin.origin === "core";
    const pluginId = plugin.id;
    const allowDeclarativeViewPrefix = Boolean(registrarOptions?.allowDeclarativeViewPrefix);

    return (spec) => {
        if (!isPlainSpecObject(spec)) {
            throw new Error("Window type spec must be a plain object.");
        }
        const typeId = validateRegistrationId(spec.id, "Window type");
        if (typeof spec.mount !== "function") {
            throw new Error("Window type mount must be a function.");
        }
        if (typeId.startsWith(DECLARATIVE_VIEW_PREFIX) && !allowDeclarativeViewPrefix) {
            throw new Error(
                `Window type ID prefix ${DECLARATIVE_VIEW_PREFIX} is reserved for host declarative views.`
            );
        }
        if (
            !allowDeclarativeViewPrefix &&
            !isCore &&
            typeof pluginId === "string" &&
            pluginId.length > 0 &&
            !typeId.startsWith(`${pluginId}:`)
        ) {
            throw new Error(`External plugin window type ID must start with "${pluginId}:".`);
        }
        if (workspaceStore.getWindowType(typeId) !== null) {
            throw new Error(`Window type ID ${typeId} is already registered.`);
        }
        /** @type {"top" | "bottom" | "none"} */
        const placement =
            spec.placement === "bottom" || spec.placement === "none" ? spec.placement : "top";
        if (placement === "bottom" && !canUseCoreBottomPlacementForSlot(plugin, typeId)) {
            throw new Error(
                "Only verified Core plugins declaring a bottom placement slot may register bottom ribbon windows."
            );
        }
        const hasDeclaredWindowSlots =
            Array.isArray(plugin?.uiSlots) &&
            plugin.uiSlots.some((slot) => slot?.region === "window");
        const declaredCapabilities = collectDeclaredWindowCapabilities(plugin, typeId);
        const requestedCapabilities = Array.isArray(spec.capabilities) ? spec.capabilities : [];
        const verifiedCapabilities = requestedCapabilities.filter(
            (cap) =>
                typeof cap === "string" &&
                (declaredCapabilities.has(cap) || (isCore && !hasDeclaredWindowSlots))
        );

        const windowMode = spec.windowMode === "single" ? "single" : "multi";
        const icon =
            typeof spec.icon === "string" &&
            spec.icon.trim().length > 0 &&
            !CONTROL_CHARS_PATTERN.test(spec.icon)
                ? spec.icon.trim()
                : "plug";
        workspaceStore.registerWindowType({
            canRestore: typeof spec.canRestore === "function" ? spec.canRestore : null,
            capabilities: verifiedCapabilities,
            default: Boolean(spec.default),
            description: sanitizeLabelText(spec.description, ""),
            findWindowForVaultFile:
                typeof spec.findWindowForVaultFile === "function"
                    ? spec.findWindowForVaultFile
                    : null,
            icon,
            minHeightPx: spec.minHeight,
            minWidthPx: spec.minWidth,
            mobileLabel:
                typeof spec.mobileLabel === "string" && spec.mobileLabel.trim().length > 0
                    ? sanitizeLabelText(spec.mobileLabel, "").slice(0, 24)
                    : null,
            mount: spec.mount,
            onOpenEntity: typeof spec.onOpenEntity === "function" ? spec.onOpenEntity : null,
            onOpenLink: typeof spec.onOpenLink === "function" ? spec.onOpenLink : null,
            onOpenSystemFile:
                typeof spec.onOpenSystemFile === "function" ? spec.onOpenSystemFile : null,
            onOpenVaultFile:
                typeof spec.onOpenVaultFile === "function" ? spec.onOpenVaultFile : null,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            origin: plugin.origin ?? "external",
            placement,
            pluginId,
            ribbonVisible:
                typeof spec.ribbonVisible === "function"
                    ? spec.ribbonVisible
                    : spec.ribbonVisible !== false,
            singleton: windowMode === "single",
            title: sanitizeLabelText(spec.title, typeId),
            typeId,
            windowMode,
        });

        let disposed = false;
        return () => {
            if (disposed) {
                return;
            }
            disposed = true;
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

function canUseCoreBottomPlacementForSlot(plugin, typeId) {
    if (plugin?.origin !== "core") {
        return false;
    }
    if (!Array.isArray(plugin?.uiSlots) || plugin.uiSlots.length === 0) {
        return true;
    }
    return plugin.uiSlots.some(
        (slot) =>
            slot?.region === "window" &&
            slot?.placement === "bottom" &&
            (slot.id === typeId || `${plugin.id}:${slot.id}` === typeId)
    );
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

function countOwnedRibbonActions(state, pluginId) {
    let count = 0;
    for (const entry of state.ribbonActions) {
        if (entry.pluginId === pluginId) {
            count += 1;
        }
    }
    for (const entry of state.ribbonBottomActions) {
        if (entry.pluginId === pluginId) {
            count += 1;
        }
    }
    return count;
}

function findDeclaredWindowSlot(plugin, slotId) {
    if (!Array.isArray(plugin?.uiSlots)) {
        return null;
    }
    const pluginId = String(plugin?.id ?? "");
    for (const slot of plugin.uiSlots) {
        if (!slot || slot.region !== "window" || typeof slot.id !== "string") {
            continue;
        }
        if (slot.id === slotId || (pluginId.length > 0 && `${pluginId}:${slot.id}` === slotId)) {
            return slot;
        }
    }
    return null;
}

function hasDuplicateRibbonAction(state, pluginId, actionId) {
    for (const entry of state.ribbonActions) {
        if (entry.pluginId === pluginId && entry.id === actionId) {
            return true;
        }
    }
    for (const entry of state.ribbonBottomActions) {
        if (entry.pluginId === pluginId && entry.id === actionId) {
            return true;
        }
    }
    return false;
}

function isPlainSpecObject(spec) {
    if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(spec);
    return prototype === Object.prototype || prototype === null;
}

function sanitizeLabelText(rawText, fallback) {
    if (typeof rawText !== "string") {
        return fallback;
    }
    const cleaned = rawText
        .replace(CONTROL_CHARS_STRIP_PATTERN, " ")
        .replace(WHITESPACE_COLLAPSE_PATTERN, " ")
        .trim();
    if (cleaned.length === 0) {
        return fallback;
    }
    return cleaned.slice(0, MAX_LABEL_LENGTH);
}

function validateRegistrationId(rawId, label) {
    if (typeof rawId !== "string") {
        throw new Error(`${label} ID must be a non-empty string.`);
    }
    const trimmed = rawId.trim();
    if (
        trimmed.length === 0 ||
        trimmed.length > MAX_REGISTRATION_ID_LENGTH ||
        CONTROL_CHARS_PATTERN.test(trimmed)
    ) {
        throw new Error(
            `${label} ID must be a non-empty string up to ${MAX_REGISTRATION_ID_LENGTH} characters without control characters.`
        );
    }
    return trimmed;
}
