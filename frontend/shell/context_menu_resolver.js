// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Context-menu trigger normalization and Action Registry merge resolver bridging caller-provided
 * menu descriptors with cross-plugin registered actions and future radial pie presentation modes.
 */

const ALLOWED_TRIGGER_SOURCES = new Set(["contextmenu", "keyboard", "pointer"]);

/**
 * Normalizes a DOM event or trigger descriptor into a frozen context-menu trigger snapshot.
 * Preserves modifier keys (`altKey`, `ctrlKey`, `metaKey`, `shiftKey`) for radial-mode dispatch.
 * @param {unknown} rawTriggerOrEvent Triggering DOM event or explicit trigger object.
 * @returns {Readonly<ContextMenuTriggerInfo>}
 */
export function normalizeContextMenuTrigger(rawTriggerOrEvent) {
    const candidate =
        rawTriggerOrEvent !== null && typeof rawTriggerOrEvent === "object"
            ? /** @type {Record<string, unknown>} */ (rawTriggerOrEvent)
            : null;
    const rawSource =
        typeof candidate?.source === "string"
            ? candidate.source
            : typeof candidate?.type === "string"
              ? candidate.type === "keydown"
                  ? "keyboard"
                  : candidate.type === "contextmenu"
                    ? "contextmenu"
                    : "pointer"
              : "contextmenu";
    const source = ALLOWED_TRIGGER_SOURCES.has(rawSource)
        ? /** @type {"contextmenu" | "keyboard" | "pointer"} */ (rawSource)
        : "contextmenu";

    const buttons =
        typeof candidate?.buttons === "number" &&
        Number.isFinite(candidate.buttons) &&
        candidate.buttons >= 0
            ? candidate.buttons
            : null;

    return Object.freeze({
        altKey: Boolean(candidate?.altKey),
        buttons,
        ctrlKey: Boolean(candidate?.ctrlKey),
        metaKey: Boolean(candidate?.metaKey),
        shiftKey: Boolean(candidate?.shiftKey),
        source,
    });
}

/**
 * Resolves the final ordered `ContextMenuItem[]` by combining caller-provided menu items with
 * matching contextual actions from `actionRegistry`, deduplicating by `actionId` and separating
 * cross-plugin contributions cleanly.
 * @param {ShellActionRegistry | null | undefined} actionRegistry Active Shell Action Registry.
 * @param {ShellActionContext | ReadonlyArray<ShellActionContext> | null | undefined} contexts Target context(s).
 * @param {{
 *   includeGlobal?: boolean,
 *   items?: ReadonlyArray<ContextMenuItem> | null,
 *   mergeMode?: "all" | "cross-plugin",
 *   ownerPluginId?: string | null,
 * }} [options] Merge options.
 * @returns {Array<ContextMenuItem>}
 */
export function resolveContextMenuItemsWithRegistry(actionRegistry, contexts, options = {}) {
    const callerItems = Array.isArray(options?.items) ? [...options.items] : [];
    const ownerPluginId =
        typeof options?.ownerPluginId === "string" && options.ownerPluginId.trim().length > 0
            ? options.ownerPluginId.trim()
            : null;

    if (!actionRegistry || typeof actionRegistry.resolveContextActions !== "function") {
        return callerItems;
    }

    const normalizedContexts = attachOwnerPluginId(contexts, ownerPluginId);
    const excludeActionIds = collectExistingActionIds(callerItems);
    const resolvedActions = actionRegistry.resolveContextActions(normalizedContexts, {
        excludeActionIds,
        includeGlobal: Boolean(options?.includeGlobal),
    });

    if (resolvedActions.length === 0) {
        return callerItems;
    }

    if (callerItems.length === 0) {
        return buildGroupedItemsFromResolvedActions(resolvedActions);
    }

    const mergeMode =
        options?.mergeMode === "all" || options?.mergeMode === "cross-plugin"
            ? options.mergeMode
            : ownerPluginId !== null
              ? "cross-plugin"
              : "all";
    const additionalActions =
        mergeMode === "cross-plugin" && ownerPluginId !== null
            ? resolvedActions.filter((action) => action.pluginId !== ownerPluginId)
            : resolvedActions;

    const appendedItems = buildGroupedItemsFromResolvedActions(additionalActions);
    if (appendedItems.length === 0) {
        return callerItems;
    }
    return [...callerItems, { type: "separator" }, ...appendedItems];
}

function attachOwnerPluginId(contexts, ownerPluginId) {
    if (contexts === null || contexts === undefined) {
        return [];
    }
    const list = Array.isArray(contexts) ? contexts : [contexts];
    if (ownerPluginId === null) {
        return list;
    }
    return list.map((entry) => {
        if (entry === null || typeof entry !== "object") {
            return entry;
        }
        if (typeof entry.ownerPluginId === "string" && entry.ownerPluginId.trim().length > 0) {
            return entry;
        }
        return { ...entry, ownerPluginId };
    });
}

function buildGroupedItemsFromResolvedActions(resolvedActions) {
    /** @type {Array<ContextMenuItem>} */
    const items = [];
    /** @type {string | null} */
    let previousGroupKey = null;

    for (const action of resolvedActions) {
        const groupKey = action.danger ? "danger" : action.menuGroup || "default";
        if (previousGroupKey !== null && groupKey !== previousGroupKey) {
            items.push({ type: "separator" });
        }
        previousGroupKey = groupKey;
        items.push({
            actionId: action.actionId,
            checked: action.checked || undefined,
            danger: action.danger || undefined,
            disabled: action.disabled || undefined,
            icon: action.icon || undefined,
            label: action.label,
            onSelect: () => {
                action.run();
            },
            shortLabel: action.shortLabel || undefined,
            shortcut: action.shortcut || undefined,
        });
    }
    return items;
}

function collectExistingActionIds(items) {
    /** @type {Set<string>} */
    const ids = new Set();
    const visit = (list) => {
        for (const item of list) {
            if (!item || item.type === "separator") {
                continue;
            }
            if (typeof item.actionId === "string" && item.actionId.length > 0) {
                ids.add(item.actionId);
            }
            if (Array.isArray(item.children) && item.children.length > 0) {
                visit(item.children);
            }
        }
    };
    visit(items);
    return ids;
}
