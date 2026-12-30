// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure custom radial context menu profile builders, cloning helpers, and live Action Registry
 * resolvers shared by the App Shell context menu host and Settings radial menu configurator.
 */

import { ICON_DEFINITIONS } from "./icons.js";

export const DEFAULT_CUSTOM_PROFILE_ID = "custom";
export const MAX_CUSTOM_MENU_DEPTH = 4;
export const MAX_CUSTOM_MENU_RING_ITEMS = 8;

/** @type {ReadonlyArray<Readonly<{ id: string, label: string }>>} */
export const SUPPORTED_CONTEXT_MENU_PROFILES = Object.freeze([
    Object.freeze({ id: "custom", label: "Custom radial menu (trigger / blank canvas)" }),
    Object.freeze({ id: "nom-entity", label: "Document entity" }),
    Object.freeze({ id: "vault-file", label: "Vault file" }),
    Object.freeze({ id: "vault-folder", label: "Vault folder" }),
    Object.freeze({ id: "workspace-pill", label: "Workspace pill" }),
    Object.freeze({ id: "graph-node", label: "Link graph node" }),
]);

/** @type {ReadonlyArray<Readonly<{ angle: number | null, label: string }>>} */
export const RADIAL_ANGLE_PRESETS = Object.freeze([
    Object.freeze({ angle: null, label: "Auto (even spacing)" }),
    Object.freeze({ angle: 270, label: "North (270°)" }),
    Object.freeze({ angle: 315, label: "North-East (315°)" }),
    Object.freeze({ angle: 0, label: "East (0°)" }),
    Object.freeze({ angle: 45, label: "South-East (45°)" }),
    Object.freeze({ angle: 90, label: "South (90°)" }),
    Object.freeze({ angle: 135, label: "South-West (135°)" }),
    Object.freeze({ angle: 180, label: "West (180°)" }),
    Object.freeze({ angle: 225, label: "North-West (225°)" }),
]);

/** @type {ReadonlyArray<string>} */
export const CURATED_RADIAL_ICON_NAMES = Object.freeze(
    [
        "arrow-left",
        "arrow-right",
        "balance",
        "bookmark",
        "check",
        "close",
        "copy",
        "edit",
        "eye",
        "file",
        "folder",
        "graph",
        "grid",
        "maximize",
        "more-vertical",
        "plus",
        "refresh",
        "search",
        "settings",
        "sun",
        "tag",
        "trash",
        "undo",
    ].filter((name) => ICON_DEFINITIONS.has(name))
);

let localNodeSequence = 0;

/**
 * Builds the default editable custom radial configuration mirroring the built-in curated pie menu.
 * @returns {ContextMenusConfig}
 */
export function buildDefaultCustomRadialConfig() {
    return {
        profiles: {
            custom: {
                items: [
                    {
                        icon: "edit",
                        id: "default-context",
                        kind: "context_slot",
                        label: "Context",
                        shortLabel: "Context",
                    },
                    {
                        children: [
                            {
                                actionId: "shell:clipboard-copy",
                                icon: "copy",
                                id: "default-clip-copy",
                                kind: "action",
                                label: "Copy selection",
                                shortLabel: "Copy",
                            },
                            {
                                actionId: "shell:clipboard-cut",
                                icon: "copy",
                                id: "default-clip-cut",
                                kind: "action",
                                label: "Cut selection",
                                shortLabel: "Cut",
                            },
                            {
                                actionId: "shell:clipboard-paste",
                                icon: "copy",
                                id: "default-clip-paste",
                                kind: "action",
                                label: "Paste",
                                shortLabel: "Paste",
                            },
                            {
                                actionId: "shell:clipboard-paste-as",
                                icon: "copy",
                                id: "default-clip-paste-as",
                                kind: "action",
                                label: "Paste as",
                                shortLabel: "Paste as",
                            },
                        ],
                        icon: "copy",
                        id: "default-clipboard",
                        kind: "submenu",
                        label: "Clipboard",
                        shortLabel: "Clipboard",
                    },
                    {
                        children: [
                            {
                                actionId: "shell:toggle-maximize",
                                icon: "maximize",
                                id: "default-layout-max",
                                kind: "action",
                                label: "Toggle maximum mode",
                                shortLabel: "Maximize",
                            },
                            {
                                actionId: "shell:balance-splits",
                                icon: "balance",
                                id: "default-layout-balance",
                                kind: "action",
                                label: "Balance split ratios",
                                shortLabel: "Balance",
                            },
                            {
                                actionId: "shell:duplicate-window",
                                icon: "grid",
                                id: "default-layout-dup",
                                kind: "action",
                                label: "Duplicate focused window",
                                shortLabel: "Duplicate",
                            },
                            {
                                actionId: "shell:toggle-headers",
                                icon: "eye",
                                id: "default-layout-headers",
                                kind: "action",
                                label: "Toggle window headers",
                                shortLabel: "Headers",
                            },
                            {
                                actionId: "shell:undo-layout",
                                icon: "undo",
                                id: "default-layout-undo",
                                kind: "action",
                                label: "Undo layout action",
                                shortLabel: "Undo",
                            },
                        ],
                        icon: "grid",
                        id: "default-layout",
                        kind: "submenu",
                        label: "Layout",
                        shortLabel: "Layout",
                    },
                    {
                        actionId: "shell:open-command-palette",
                        icon: "search",
                        id: "default-commands",
                        kind: "action",
                        label: "Command palette",
                        shortLabel: "Commands",
                    },
                    {
                        actionId: "shell:open-vaults",
                        icon: "folder",
                        id: "default-vaults",
                        kind: "action",
                        label: "Open vaults",
                        shortLabel: "Vaults",
                    },
                    {
                        actionId: "shell:toggle-theme",
                        icon: "sun",
                        id: "default-theme",
                        kind: "action",
                        label: "Toggle theme",
                        shortLabel: "Theme",
                    },
                    {
                        actionId: "shell:open-settings",
                        icon: "settings",
                        id: "default-settings",
                        kind: "action",
                        label: "Open settings",
                        shortLabel: "Settings",
                    },
                    {
                        actionId: "shell:open-shortcuts",
                        icon: "search",
                        id: "default-shortcuts",
                        kind: "action",
                        label: "Keyboard shortcuts",
                        shortLabel: "Shortcuts",
                    },
                ],
            },
        },
        version: 1,
    };
}

/**
 * Deep-clones a `ContextMenusConfig` into plain mutable JSON objects safe for editor mutations.
 * @param {ContextMenusConfig | null | undefined} config Source config.
 * @returns {ContextMenusConfig}
 */
export function cloneContextMenusConfig(config) {
    if (!config || typeof config !== "object") {
        return buildDefaultCustomRadialConfig();
    }
    /** @type {Record<string, ContextMenuProfile>} */
    const profiles = {};
    const rawProfiles =
        config.profiles && typeof config.profiles === "object" ? config.profiles : {};
    for (const [profileKey, rawProfile] of Object.entries(rawProfiles)) {
        if (
            profileKey === "__proto__" ||
            profileKey === "constructor" ||
            profileKey === "prototype"
        ) {
            continue;
        }
        profiles[profileKey] = {
            items: Array.isArray(rawProfile?.items)
                ? rawProfile.items.map((node) => cloneContextMenuNode(node))
                : [],
        };
    }
    return {
        profiles,
        version: 1,
    };
}

/**
 * Extracts and sanitizes a `ContextMenusConfig` from unified `global:context-menus` settings
 * entries (`version`, `profiles`), returning `null` when no custom profiles are stored.
 * @param {Record<string, unknown> | null | undefined} entries Raw `global:context-menus` entries.
 * @returns {ContextMenusConfig | null}
 */
export function extractContextMenusConfigFromEntries(entries) {
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
        return null;
    }
    const rawVersion = entries.version ?? 1;
    if (typeof rawVersion !== "number" || rawVersion !== 1) {
        return null;
    }
    const rawProfiles = entries.profiles;
    if (!rawProfiles || typeof rawProfiles !== "object" || Array.isArray(rawProfiles)) {
        return null;
    }
    /** @type {Record<string, ContextMenuProfile>} */
    const profiles = {};
    let hasProfile = false;
    for (const [profileKey, rawProfile] of Object.entries(rawProfiles)) {
        if (
            profileKey === "__proto__" ||
            profileKey === "constructor" ||
            profileKey === "prototype" ||
            !rawProfile ||
            typeof rawProfile !== "object" ||
            Array.isArray(rawProfile)
        ) {
            continue;
        }
        const profileRecord = /** @type {Record<string, unknown>} */ (rawProfile);
        profiles[profileKey] = {
            items: sanitizeExtractedContextMenuNodes(profileRecord.items, 1),
        };
        hasProfile = true;
    }
    return hasProfile ? { profiles, version: 1 } : null;
}

/**
 * Generates a unique safe ASCII node ID within `existingIds`.
 * @param {Set<string>} existingIds Node IDs already present in the profile.
 * @param {string} [prefix] Short ASCII prefix.
 * @returns {string}
 */
export function generateRadialNodeId(existingIds, prefix = "node") {
    const safePrefix = prefix.replace(/[^a-z0-9_-]/gi, "").slice(0, 16) || "node";
    for (let attempt = 0; attempt < 256; attempt += 1) {
        localNodeSequence += 1;
        const candidate = `${safePrefix}-${localNodeSequence}`;
        if (!existingIds.has(candidate)) {
            return candidate;
        }
    }
    return `${safePrefix}-${Date.now()}`;
}

/**
 * Collects all node IDs present across a profile tree.
 * @param {ReadonlyArray<ContextMenuNode> | null | undefined} nodes Profile nodes.
 * @param {Set<string>} [target] Accumulator set.
 * @returns {Set<string>}
 */
export function collectProfileNodeIds(nodes, target = new Set()) {
    if (!Array.isArray(nodes)) {
        return target;
    }
    for (const node of nodes) {
        if (typeof node?.id === "string" && node.id.length > 0) {
            target.add(node.id);
        }
        if (Array.isArray(node?.children) && node.children.length > 0) {
            collectProfileNodeIds(node.children, target);
        }
    }
    return target;
}

/**
 * Resolves a persisted `ContextMenuProfile` into live `ContextMenuItem[]` ready for `radial_menu.js`.
 * Skips unavailable/disabled plugin commands silently without breaking remaining slices, expands
 * `context_slot` dynamically from `targetItems`, binds contextual `actionId` slices to matching
 * live `targetItems` closures, and preserves pinned `angle` degrees.
 * @param {ContextMenuProfile | null | undefined} profile Persisted radial menu profile.
 * @param {{
 *   actionsById: Map<string, Readonly<ShellActionSnapshot>>,
 *   allowNonGlobalFallback?: boolean,
 *   executeAction: (actionId: string) => void,
 *   onOpenCommandPalette?: (() => void) | null,
 *   targetItems?: ReadonlyArray<ContextMenuItem> | null,
 * }} deps Live registry lookup and execution callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function resolveCustomRadialProfile(profile, deps) {
    if (!profile || !Array.isArray(profile.items) || profile.items.length === 0) {
        return [];
    }
    const cleanedTargetItems = Array.isArray(deps.targetItems)
        ? deps.targetItems.filter((entry) => entry && entry.type !== "separator")
        : [];
    const targetItemsByActionId = indexTargetItemsByActionId(cleanedTargetItems);
    return resolveNodeRing(
        profile.items,
        1,
        cleanedTargetItems,
        targetItemsByActionId,
        deps
    );
}

/**
 * Indexes live contextual target items by `actionId` for direct invocation from custom profiles.
 * @param {ReadonlyArray<ContextMenuItem>} items Target context menu items.
 * @param {Map<string, Exclude<ContextMenuItem, { type: "separator" }>>} [target] Accumulator map.
 * @returns {Map<string, Exclude<ContextMenuItem, { type: "separator" }>>}
 */
function indexTargetItemsByActionId(items, target = new Map()) {
    for (const item of items) {
        if (!item || item.type === "separator") {
            continue;
        }
        if (
            typeof item.actionId === "string" &&
            item.actionId.length > 0 &&
            !target.has(item.actionId)
        ) {
            target.set(item.actionId, item);
        }
        if (Array.isArray(item.children) && item.children.length > 0) {
            indexTargetItemsByActionId(item.children, target);
        }
    }
    return target;
}

/**
 * @param {ContextMenuNode} node
 * @returns {ContextMenuNode}
 */
function cloneContextMenuNode(node) {
    /** @type {ContextMenuNode} */
    const cloned = {
        id: String(node.id ?? ""),
        kind: node.kind,
    };
    if (typeof node.actionId === "string" && node.actionId.length > 0) {
        cloned.actionId = node.actionId;
    }
    if (typeof node.angle === "number" && Number.isInteger(node.angle)) {
        cloned.angle = node.angle;
    }
    if (Array.isArray(node.children) && node.children.length > 0) {
        cloned.children = node.children.map((child) => cloneContextMenuNode(child));
    }
    if (typeof node.icon === "string" && node.icon.length > 0) {
        cloned.icon = node.icon;
    }
    if (typeof node.label === "string" && node.label.length > 0) {
        cloned.label = node.label;
    }
    if (typeof node.shortLabel === "string" && node.shortLabel.length > 0) {
        cloned.shortLabel = node.shortLabel;
    }
    return cloned;
}

/**
 * @param {ReadonlyArray<ContextMenuNode>} nodes
 * @param {number} depth
 * @param {Array<ContextMenuItem>} cleanedTargetItems
 * @param {Map<string, Exclude<ContextMenuItem, { type: "separator" }>>} targetItemsByActionId
 * @param {{
 *   actionsById: Map<string, Readonly<ShellActionSnapshot>>,
 *   allowNonGlobalFallback?: boolean,
 *   executeAction: (actionId: string) => void,
 *   onOpenCommandPalette?: (() => void) | null,
 * }} deps
 * @returns {Array<ContextMenuItem>}
 */
function resolveNodeRing(nodes, depth, cleanedTargetItems, targetItemsByActionId, deps) {
    if (depth > MAX_CUSTOM_MENU_DEPTH) {
        return [];
    }
    /** @type {Array<ContextMenuItem>} */
    const resolved = [];
    for (const node of nodes.slice(0, MAX_CUSTOM_MENU_RING_ITEMS)) {
        if (!node || typeof node !== "object") {
            continue;
        }
        const angleProp =
            typeof node.angle === "number" &&
            Number.isInteger(node.angle) &&
            node.angle >= 0 &&
            node.angle <= 359
                ? { angle: node.angle }
                : {};

        if (node.kind === "context_slot") {
            if (cleanedTargetItems.length === 0) {
                continue;
            }
            const label = node.label || "Context";
            resolved.push(
                /** @type {ContextMenuItem} */ ({
                    ...angleProp,
                    actionId: `shell:custom-context:${node.id}`,
                    children: [...cleanedTargetItems],
                    icon: node.icon || "edit",
                    label,
                    shortLabel: node.shortLabel || label,
                })
            );
            continue;
        }

        if (node.kind === "submenu") {
            const childItems = Array.isArray(node.children)
                ? resolveNodeRing(
                      node.children,
                      depth + 1,
                      cleanedTargetItems,
                      targetItemsByActionId,
                      deps
                  )
                : [];
            if (childItems.length === 0) {
                continue;
            }
            const label = node.label || "Submenu";
            resolved.push(
                /** @type {ContextMenuItem} */ ({
                    ...angleProp,
                    actionId: `shell:custom-submenu:${node.id}`,
                    children: childItems,
                    icon: node.icon || "folder",
                    label,
                    shortLabel: node.shortLabel || label,
                })
            );
            continue;
        }

        if (node.kind === "action" && typeof node.actionId === "string" && node.actionId.length > 0) {
            if (
                node.actionId === "shell:open-command-palette" &&
                typeof deps.onOpenCommandPalette === "function"
            ) {
                const label = node.label || "Command palette";
                resolved.push(
                    /** @type {ContextMenuItem} */ ({
                        ...angleProp,
                        actionId: node.actionId,
                        icon: node.icon || "search",
                        label,
                        onSelect: () => deps.onOpenCommandPalette?.(),
                        shortLabel: node.shortLabel || "Commands",
                        shortcut: "Alt+Shift+P",
                    })
                );
                continue;
            }

            const matchedTargetItem = targetItemsByActionId.get(node.actionId) ?? null;
            if (matchedTargetItem !== null) {
                const label = node.label || matchedTargetItem.label;
                resolved.push(
                    /** @type {ContextMenuItem} */ ({
                        ...matchedTargetItem,
                        ...angleProp,
                        icon: node.icon || matchedTargetItem.icon || undefined,
                        label,
                        shortLabel: node.shortLabel || matchedTargetItem.shortLabel || label,
                    })
                );
                continue;
            }

            const action = deps.actionsById.get(node.actionId) ?? null;
            if (action === null) {
                continue;
            }
            const isGlobalAction =
                !Array.isArray(action.contexts) ||
                action.contexts.length === 0 ||
                action.contexts.includes("global");
            if (!isGlobalAction && deps.allowNonGlobalFallback !== true) {
                continue;
            }
            const label = node.label || action.title;
            resolved.push(
                /** @type {ContextMenuItem} */ ({
                    ...angleProp,
                    actionId: action.id,
                    danger: Boolean(action.danger),
                    icon: node.icon || action.icon || undefined,
                    label,
                    onSelect: () => deps.executeAction(action.id),
                    shortLabel: node.shortLabel || action.shortLabel || label,
                    shortcut: action.shortcut || undefined,
                })
            );
        }
    }
    return resolved;
}

/**
 * Sanitizes raw persisted radial menu nodes read from `global:context-menus`.
 * @param {unknown} rawNodes Candidate node list.
 * @param {number} depth Current submenu nesting depth (1-based).
 * @returns {Array<ContextMenuNode>}
 */
function sanitizeExtractedContextMenuNodes(rawNodes, depth) {
    if (!Array.isArray(rawNodes) || depth > MAX_CUSTOM_MENU_DEPTH) {
        return [];
    }
    /** @type {Array<ContextMenuNode>} */
    const result = [];
    for (const rawNode of rawNodes.slice(0, MAX_CUSTOM_MENU_RING_ITEMS)) {
        if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) {
            continue;
        }
        const record = /** @type {Record<string, unknown>} */ (rawNode);
        const kind = record.kind;
        if (kind !== "action" && kind !== "context_slot" && kind !== "submenu") {
            continue;
        }
        const id = typeof record.id === "string" ? record.id.trim() : "";
        if (id.length === 0) {
            continue;
        }
        /** @type {ContextMenuNode} */
        const node = { id, kind };
        if (typeof record.actionId === "string" && record.actionId.trim().length > 0) {
            node.actionId = record.actionId.trim();
        }
        if (
            typeof record.angle === "number" &&
            Number.isInteger(record.angle) &&
            record.angle >= 0 &&
            record.angle <= 359
        ) {
            node.angle = record.angle;
        }
        if (typeof record.icon === "string" && record.icon.trim().length > 0) {
            node.icon = record.icon.trim();
        }
        if (typeof record.label === "string" && record.label.trim().length > 0) {
            node.label = record.label.trim();
        }
        if (typeof record.shortLabel === "string" && record.shortLabel.trim().length > 0) {
            node.shortLabel = record.shortLabel.trim();
        }
        if (kind === "submenu") {
            node.children = sanitizeExtractedContextMenuNodes(record.children, depth + 1);
        }
        result.push(node);
    }
    return result;
}
