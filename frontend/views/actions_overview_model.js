// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure data normalization, sorting, filtering, and duplicate shortcut collision model
 * backing the Central Actions Overview in `Settings -> Actions`.
 */

export const FILTER_CONTEXT_ALL = "";
export const FILTER_CONTEXT_GLOBAL_RUNNABLE = "__global_runnable__";
export const FILTER_OWNER_ALL = "";
export const FILTER_OWNER_SHELL = "__shell__";
export const ORIGIN_LABELS = Object.freeze({
    core: "Core plugin",
    external: "External plugin",
    shell: "Shell (built-in)",
});
export const SOURCE_KIND_BADGE_LABELS = Object.freeze({
    clipboard: "Clipboard",
    ribbon: "Ribbon",
    shortcut: "Shortcut",
});
export const SOURCE_KIND_LABELS = Object.freeze({
    action: "Action",
    clipboard: "Clipboard",
    command: "Command",
    ribbon: "Ribbon",
    shortcut: "Shortcut",
});

const ORIGIN_RANK = Object.freeze({
    core: 1,
    external: 2,
    shell: 0,
});

/**
 * @typedef {{
 *   canExecuteGlobally: boolean,
 *   category: string,
 *   contexts: Array<string>,
 *   danger: boolean,
 *   description: string,
 *   hasDynamicCondition: boolean,
 *   icon: string,
 *   id: string,
 *   keywords: Array<string>,
 *   menuGroup: string,
 *   menuOrder: number | null,
 *   origin: "core" | "external" | "shell",
 *   ownerLabel: string,
 *   placements: Array<string>,
 *   pluginId: string | null,
 *   routing: string,
 *   searchHaystack: string,
 *   shortLabel: string,
 *   shortcut: string | null,
 *   shortcuts: Array<string>,
 *   sourceKind: "action" | "clipboard" | "command" | "ribbon" | "shortcut",
 *   title: string,
 *   windowTypeId: string,
 * }} NormalizedActionEntry
 */

/**
 * Indexes discovered plugin names and origins by plugin ID for display-name resolution.
 * @param {ReadonlyArray<PluginDescriptor>} plugins Active or discovered plugins list.
 * @returns {Map<string, { name: string, origin: "core" | "external" }>}
 */
export function buildPluginInfoMap(plugins) {
    /** @type {Map<string, { name: string, origin: "core" | "external" }>} */
    const map = new Map();
    if (!Array.isArray(plugins)) {
        return map;
    }
    for (const plugin of plugins) {
        if (!plugin || typeof plugin.id !== "string" || plugin.id.length === 0) {
            continue;
        }
        const name =
            typeof plugin.name === "string" && plugin.name.trim().length > 0
                ? plugin.name.trim()
                : plugin.id;
        const origin = plugin.origin === "external" ? "external" : "core";
        map.set(plugin.id, { name, origin });
    }
    return map;
}

/**
 * Builds a collision map indexing normalized shortcut strings to all actions claiming them.
 * @param {Array<NormalizedActionEntry>} actions Full catalog of normalized actions.
 * @returns {Map<string, Array<{ id: string, title: string }>>}
 */
export function buildShortcutCollisionMap(actions) {
    /** @type {Map<string, Array<{ id: string, title: string }>>} */
    const map = new Map();
    for (const action of actions) {
        for (const shortcut of action.shortcuts) {
            const key = normalizeShortcutKey(shortcut);
            if (key.length === 0) {
                continue;
            }
            const bucket = map.get(key) ?? [];
            if (!bucket.some((entry) => entry.id === action.id)) {
                bucket.push({ id: action.id, title: action.title });
            }
            map.set(key, bucket);
        }
    }
    return map;
}

/**
 * Collects distinct other actions sharing any shortcut with `action`.
 * @param {NormalizedActionEntry} action Target action entry.
 * @param {Map<string, Array<{ id: string, title: string }>>} collisionMap Global shortcut collision index.
 * @returns {Array<{ id: string, title: string }>}
 */
export function collectCollidingActions(action, collisionMap) {
    /** @type {Map<string, { id: string, title: string }>} */
    const unique = new Map();
    for (const shortcut of action.shortcuts) {
        const key = normalizeShortcutKey(shortcut);
        const matches = collisionMap.get(key) ?? [];
        for (const match of matches) {
            if (match.id !== action.id && !unique.has(match.id)) {
                unique.set(match.id, match);
            }
        }
    }
    return [...unique.values()];
}

/**
 * Formats the tabular filtered/total action counter badge text.
 * @param {number} shownCount Filtered visible count.
 * @param {number} totalCount Total registered action count.
 * @returns {string}
 */
export function formatActionsCountLabel(shownCount, totalCount) {
    const noun = totalCount === 1 ? "action" : "actions";
    return `${shownCount} of ${totalCount} ${noun}`;
}

/**
 * Evaluates whether a normalized action satisfies search, owner, and context filter criteria.
 * @param {NormalizedActionEntry} action Normalized catalog entry.
 * @param {string} normalizedQuery Trimmed lowercase search query.
 * @param {string} ownerFilter Selected owner filter value.
 * @param {string} contextFilter Selected context filter value.
 * @returns {boolean}
 */
export function matchesActionFilters(action, normalizedQuery, ownerFilter, contextFilter) {
    if (ownerFilter === FILTER_OWNER_SHELL) {
        if (action.origin !== "shell") {
            return false;
        }
    } else if (ownerFilter.length > 0 && action.pluginId !== ownerFilter) {
        return false;
    }

    if (contextFilter === FILTER_CONTEXT_GLOBAL_RUNNABLE) {
        if (!action.canExecuteGlobally) {
            return false;
        }
    } else if (contextFilter.length > 0 && !action.contexts.includes(contextFilter)) {
        return false;
    }

    if (normalizedQuery.length === 0) {
        return true;
    }
    return action.searchHaystack.includes(normalizedQuery);
}

/**
 * Normalizes a raw `ShellActionCatalogEntry` or legacy `ShellActionSnapshot` list into complete,
 * immutable display records.
 * @param {ReadonlyArray<Record<string, any>>} rawActions Raw catalog entries.
 * @param {Map<string, { name: string, origin: "core" | "external" }>} pluginsById Plugin lookup map.
 * @returns {Array<NormalizedActionEntry>}
 */
export function normalizeActionsCatalog(rawActions, pluginsById) {
    if (!Array.isArray(rawActions)) {
        return [];
    }
    /** @type {Set<string>} */
    const seenIds = new Set();
    /** @type {Array<NormalizedActionEntry>} */
    const normalized = [];

    for (const entry of rawActions) {
        if (!entry || typeof entry !== "object") {
            continue;
        }
        const id = typeof entry.id === "string" ? entry.id.trim() : "";
        if (id.length === 0 || seenIds.has(id)) {
            continue;
        }
        seenIds.add(id);

        const pluginId =
            typeof entry.pluginId === "string" && entry.pluginId.trim().length > 0
                ? entry.pluginId.trim()
                : null;
        const pluginInfo = pluginId !== null ? (pluginsById.get(pluginId) ?? null) : null;
        const origin = resolveActionOrigin(entry.origin, pluginId, pluginInfo);
        const ownerLabel =
            origin === "shell" ? "Shell" : (pluginInfo?.name ?? pluginId ?? "Plugin");

        const rawTitle =
            typeof entry.title === "string" && entry.title.trim().length > 0
                ? entry.title.trim()
                : typeof entry.shortLabel === "string" && entry.shortLabel.trim().length > 0
                  ? entry.shortLabel.trim()
                  : id;
        const shortLabel =
            typeof entry.shortLabel === "string" && entry.shortLabel.trim().length > 0
                ? entry.shortLabel.trim()
                : rawTitle;
        const description =
            typeof entry.description === "string" ? entry.description.trim() : "";
        const category = typeof entry.category === "string" ? entry.category.trim() : "";
        const sourceKind = normalizeSourceKind(entry.sourceKind);
        const contexts = normalizeStringList(entry.contexts, ["global"]);
        const placements = normalizeStringList(entry.placements, []);
        const keywords = normalizeStringList(entry.keywords, []);
        const shortcuts = normalizeShortcutList(entry.shortcuts, entry.shortcut);
        const icon =
            typeof entry.icon === "string" && entry.icon.trim().length > 0
                ? entry.icon.trim()
                : "terminal";
        const menuGroup = typeof entry.menuGroup === "string" ? entry.menuGroup.trim() : "";
        const menuOrder =
            typeof entry.menuOrder === "number" && Number.isFinite(entry.menuOrder)
                ? entry.menuOrder
                : null;
        const routing = typeof entry.routing === "string" ? entry.routing.trim() : "";
        const windowTypeId =
            typeof entry.windowTypeId === "string" ? entry.windowTypeId.trim() : "";
        const canExecuteGlobally =
            typeof entry.canExecuteGlobally === "boolean"
                ? entry.canExecuteGlobally
                : contexts.includes("global");

        const searchHaystack = [
            rawTitle,
            shortLabel,
            id,
            description,
            category,
            ownerLabel,
            pluginId ?? "",
            origin,
            sourceKind,
            ...keywords,
            ...shortcuts,
            ...contexts,
            ...placements,
        ]
            .join(" ")
            .toLowerCase();

        normalized.push({
            canExecuteGlobally,
            category,
            contexts,
            danger: Boolean(entry.danger),
            description,
            hasDynamicCondition: Boolean(entry.hasDynamicCondition),
            icon,
            id,
            keywords,
            menuGroup,
            menuOrder,
            origin,
            ownerLabel,
            placements,
            pluginId,
            routing,
            searchHaystack,
            shortLabel,
            shortcut: shortcuts[0] ?? null,
            shortcuts,
            sourceKind,
            title: rawTitle,
            windowTypeId,
        });
    }
    return normalized;
}

/**
 * Normalizes a shortcut string into a collision comparison key.
 * @param {string} shortcut Raw shortcut string.
 * @returns {string}
 */
export function normalizeShortcutKey(shortcut) {
    return String(shortcut ?? "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, "");
}

/**
 * Sorts catalog actions deterministically by origin (`shell`, `core`, `external`), owner name,
 * category, title, and action ID.
 * @param {Array<NormalizedActionEntry>} actions Unsorted normalized entries.
 * @returns {Array<NormalizedActionEntry>}
 */
export function sortActionsCatalog(actions) {
    return [...actions].sort((left, right) => {
        const originDiff = (ORIGIN_RANK[left.origin] ?? 9) - (ORIGIN_RANK[right.origin] ?? 9);
        if (originDiff !== 0) {
            return originDiff;
        }
        const ownerDiff = left.ownerLabel.localeCompare(right.ownerLabel, undefined, {
            sensitivity: "base",
        });
        if (ownerDiff !== 0) {
            return ownerDiff;
        }
        const categoryDiff = left.category.localeCompare(right.category, undefined, {
            sensitivity: "base",
        });
        if (categoryDiff !== 0) {
            return categoryDiff;
        }
        const titleDiff = left.title.localeCompare(right.title, undefined, {
            sensitivity: "base",
        });
        return titleDiff !== 0 ? titleDiff : left.id.localeCompare(right.id);
    });
}

/**
 * Splits a shortcut chord like `"Alt+Shift+P"` or `"Ctrl++"` into individual keycap labels.
 * @param {string} shortcut Display shortcut string.
 * @returns {Array<string>}
 */
export function splitShortcutTokens(shortcut) {
    const trimmed = String(shortcut ?? "").trim();
    if (trimmed.length === 0) {
        return [];
    }
    if (trimmed === "+") {
        return ["+"];
    }
    const rawParts = trimmed.split("+");
    /** @type {Array<string>} */
    const tokens = [];
    for (let index = 0; index < rawParts.length; index += 1) {
        const part = rawParts[index].trim();
        if (part.length > 0) {
            tokens.push(part);
        } else if (index === rawParts.length - 1 && tokens.length > 0) {
            tokens.push("+");
        }
    }
    return tokens.length > 0 ? tokens : [trimmed];
}

/**
 * Deduplicates `shortcuts` array and singular `shortcut` field into clean display strings.
 * @param {unknown} rawShortcuts Optional array of shortcuts.
 * @param {unknown} rawShortcut Optional primary shortcut string.
 * @returns {Array<string>}
 */
function normalizeShortcutList(rawShortcuts, rawShortcut) {
    /** @type {Set<string>} */
    const seenKeys = new Set();
    /** @type {Array<string>} */
    const collected = [];
    const appendCandidate = (candidate) => {
        if (typeof candidate !== "string") {
            return;
        }
        const trimmed = candidate.trim();
        const key = normalizeShortcutKey(trimmed);
        if (key.length === 0 || seenKeys.has(key)) {
            return;
        }
        seenKeys.add(key);
        collected.push(trimmed);
    };
    if (Array.isArray(rawShortcuts)) {
        for (const item of rawShortcuts) {
            appendCandidate(item);
        }
    }
    appendCandidate(rawShortcut);
    return collected;
}

/**
 * Normalizes an action's `sourceKind` token onto the known set.
 * @param {unknown} rawKind Candidate source kind.
 * @returns {"action" | "clipboard" | "command" | "ribbon" | "shortcut"}
 */
function normalizeSourceKind(rawKind) {
    const normalized = typeof rawKind === "string" ? rawKind.trim().toLowerCase() : "";
    if (normalized === "clipboard" || normalized === "clipboard_action") {
        return "clipboard";
    }
    if (normalized === "ribbon" || normalized === "ribbon_action") {
        return "ribbon";
    }
    if (normalized === "command" || normalized === "shortcut") {
        return normalized;
    }
    return "action";
}

/**
 * Extracts unique non-empty trimmed string values from `rawList` or returns `fallback`.
 * @param {unknown} rawList Candidate string array.
 * @param {Array<string>} fallback Fallback array when input is missing or empty.
 * @returns {Array<string>}
 */
function normalizeStringList(rawList, fallback) {
    if (!Array.isArray(rawList)) {
        return [...fallback];
    }
    /** @type {Set<string>} */
    const unique = new Set();
    for (const item of rawList) {
        if (typeof item === "string") {
            const trimmed = item.trim();
            if (trimmed.length > 0) {
                unique.add(trimmed);
            }
        }
    }
    return unique.size > 0 ? [...unique] : [...fallback];
}

/**
 * Resolves canonical action origin (`"shell" | "core" | "external"`).
 * @param {unknown} rawOrigin Explicit origin from catalog entry.
 * @param {string | null} pluginId Owning plugin ID or null.
 * @param {{ name: string, origin: "core" | "external" } | null} pluginInfo Resolved plugin descriptor.
 * @returns {"core" | "external" | "shell"}
 */
function resolveActionOrigin(rawOrigin, pluginId, pluginInfo) {
    if (rawOrigin === "shell" || rawOrigin === "core" || rawOrigin === "external") {
        return rawOrigin;
    }
    if (pluginId === null) {
        return "shell";
    }
    return pluginInfo?.origin ?? "core";
}
