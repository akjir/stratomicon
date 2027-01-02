// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unified context-aware Shell Action Registry powering the Command Palette (`global` scope),
 * classic and radial context menus, and cross-plugin contextual actions with strict namespace,
 * cap, fault-isolation, and permission-filtered context delivery guarantees.
 */

export const MAX_COMMANDS_PER_EXTERNAL_PLUGIN = 32;

export const STANDARD_ACTION_CONTEXTS = Object.freeze([
    "bookmark",
    "global",
    "graph-node",
    "log-entry",
    "nom-block",
    "nom-entity",
    "tag",
    "text-input",
    "vault-file",
    "vault-folder",
    "window",
    "workspace-pill",
    "workspace-surface",
]);

export const DEFAULT_MENU_GROUP_ORDER = Object.freeze({
    clipboard: 40,
    create: 55,
    danger: 100,
    edit: 30,
    format: 35,
    insert: 50,
    navigation: 60,
    open: 20,
    plugin: 90,
    primary: 10,
    tools: 80,
    view: 70,
});

const CONTROL_CHARS_PATTERN = /[\u0000-\u001F\u007F]/;
const CONTROL_CHARS_STRIP_PATTERN = /[\u0000-\u001F\u007F]+/g;
const CUSTOM_CONTEXT_PATTERN = /^[a-z][a-z0-9-]{0,31}:[a-z][a-z0-9_-]{0,31}$/;
const DEFAULT_MENU_ORDER = 100;
const DEFAULT_UNGROUPED_MENU_RANK = 85;
const FILE_READ_PROTECTED_CONTEXT_KEYS = new Set([
    "blockDirective",
    "blockId",
    "blockIndex",
    "directive",
    "entityId",
    "extension",
    "folderPath",
    "relativePath",
    "tagKey",
    "tagPath",
    "target",
]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_CATEGORY_LENGTH = 64;
const MAX_COMMAND_ID_LENGTH = 128;
const MAX_CONTEXT_DATA_KEYS = 32;
const MAX_CONTEXT_STRING_LENGTH = 512;
const MAX_CONTEXTS_PER_ACTION = 8;
const MAX_DESCRIPTION_LENGTH = 200;
const MAX_KEYWORD_LENGTH = 48;
const MAX_KEYWORDS_COUNT = 12;
const MAX_MENU_ORDER = 10_000;
const MAX_SHORT_LABEL_LENGTH = 32;
const MAX_SHORTCUTS_COUNT = 4;
const MAX_SHORTCUT_LENGTH = 32;
const MAX_TITLE_LENGTH = 120;
const MAX_WHEN_CONTEXT_ENTRIES = 8;
const MAX_WHEN_CONTEXT_VALUE_LENGTH = 128;
const MENU_GROUP_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const MIN_MENU_ORDER = -10_000;
const OWNER_ONLY_CONTEXT_KEYS = new Set(["selectedText"]);
const STANDARD_ACTION_CONTEXT_SET = new Set(STANDARD_ACTION_CONTEXTS);
const VALID_ACTION_ROUTINGS = new Set(["focused_window", "spawn_or_focus"]);
const WHEN_CONTEXT_KEY_PATTERN = /^[a-zA-Z0-9_.-]{1,32}$/;
const WHITESPACE_COLLAPSE_PATTERN = /\s+/g;

/**
 * Creates the unified context-aware Shell Action Registry.
 * @param {{
 *   getPluginPermissions?: (pluginId: string) => ReadonlyArray<string> | null | undefined,
 *   onCommandError?: (actionId: string, error: unknown) => void,
 * }} [options] Registry options.
 * @returns {ShellActionRegistry}
 */
export function createShellActionRegistry(options = {}) {
    const getPluginPermissions =
        typeof options?.getPluginPermissions === "function" ? options.getPluginPermissions : null;
    const onCommandError =
        typeof options?.onCommandError === "function" ? options.onCommandError : null;

    /** @type {Map<string, InternalActionEntry>} */
    const actions = new Map();
    /** @type {Set<(version: number) => void>} */
    const subscribers = new Set();
    let version = 0;

    const notifySubscribers = () => {
        version += 1;
        for (const listener of [...subscribers]) {
            try {
                listener(version);
            } catch {
                // Isolate action registry subscriber failures.
            }
        }
    };

    const resolveExternalPermissions = (entry) => {
        if (entry.pluginId === null || entry.isCore || entry.isBuiltIn) {
            return null;
        }
        const livePermissions = getPluginPermissions?.(entry.pluginId);
        if (Array.isArray(livePermissions)) {
            return livePermissions;
        }
        return entry.permissions;
    };

    const buildEffectiveContext = (entry, rawContext, sanitizedPublic) => {
        if (sanitizedPublic === null) {
            return null;
        }
        if (entry.pluginId !== null && !entry.isCore && !entry.isBuiltIn) {
            const permissions = resolveExternalPermissions(entry);
            return filterActionContextForExternalPlugin(
                sanitizedPublic,
                entry.pluginId,
                permissions
            );
        }
        const canReceiveOwnerData =
            entry.isBuiltIn ||
            (entry.isCore &&
                sanitizedPublic.ownerPluginId !== null &&
                sanitizedPublic.ownerPluginId === entry.pluginId);
        if (canReceiveOwnerData && rawContext?.ownerData !== undefined) {
            return Object.freeze({
                data: sanitizedPublic.data,
                kind: sanitizedPublic.kind,
                ownerData: rawContext.ownerData,
                ownerPluginId: sanitizedPublic.ownerPluginId,
            });
        }
        return Object.freeze({
            data: sanitizedPublic.data,
            kind: sanitizedPublic.kind,
            ownerPluginId: sanitizedPublic.ownerPluginId,
        });
    };

    const registerAction = (pluginId, spec, registerOptions = {}) => {
        if (!isPlainSpecObject(spec)) {
            throw new Error("Action spec must be a plain object.");
        }
        if (typeof spec.run !== "function") {
            throw new Error("Action run handler must be a function.");
        }
        const isBuiltIn = Boolean(registerOptions?.isBuiltIn);
        const isCore = Boolean(registerOptions?.isCore);
        const normalizedPluginId =
            typeof pluginId === "string" && pluginId.trim().length > 0 ? pluginId.trim() : null;
        if (normalizedPluginId === null && !isBuiltIn) {
            throw new Error("Non-built-in actions must specify a non-empty plugin ID.");
        }
        const isExternal = normalizedPluginId !== null && !isCore && !isBuiltIn;
        const rawId = validateCommandId(spec.id);
        const resolvedId =
            isExternal && !rawId.startsWith(`${normalizedPluginId}:`)
                ? `${normalizedPluginId}:${rawId}`
                : rawId;
        if (resolvedId.length > MAX_COMMAND_ID_LENGTH * 2 || FORBIDDEN_KEYS.has(resolvedId)) {
            throw new Error(`Invalid action ID ${resolvedId}.`);
        }
        if (actions.has(resolvedId)) {
            throw new Error(`Action ID ${resolvedId} is already registered.`);
        }
        if (
            isExternal &&
            countActionsForPlugin(actions, normalizedPluginId) >= MAX_COMMANDS_PER_EXTERNAL_PLUGIN
        ) {
            throw new Error(
                `Plugin ${normalizedPluginId} exceeded maximum commands (${MAX_COMMANDS_PER_EXTERNAL_PLUGIN}).`
            );
        }
        const title = sanitizeBoundedText(spec.title, MAX_TITLE_LENGTH);
        if (title.length === 0) {
            throw new Error(`Action ${resolvedId} must declare a non-empty title.`);
        }
        const contexts = normalizeActionContexts(spec.contexts, normalizedPluginId, isExternal);
        const menuGroup = normalizeMenuGroup(spec.menuGroup, isExternal);
        const menuOrder = normalizeMenuOrder(spec.menuOrder);
        const routing = normalizeActionRouting(spec.routing, isExternal);
        const whenContext = normalizeWhenContext(spec.whenContext);
        const windowTypeId = normalizeActionWindowTypeId(
            spec.windowTypeId,
            normalizedPluginId,
            registerOptions?.declaredWindowSlotIds ?? null
        );
        const shortcuts = normalizeActionShortcuts(spec.shortcut, spec.shortcuts);
        const allowDynamicCallbacks = !isExternal;

        /** @type {InternalActionEntry} */
        const entry = {
            category: sanitizeBoundedText(spec.category, MAX_CATEGORY_LENGTH),
            contextSet: new Set(contexts),
            contexts,
            danger: Boolean(spec.danger),
            description: sanitizeBoundedText(spec.description, MAX_DESCRIPTION_LENGTH),
            icon: sanitizeIconName(spec.icon),
            id: resolvedId,
            isBuiltIn,
            isChecked:
                allowDynamicCallbacks && typeof spec.isChecked === "function"
                    ? spec.isChecked
                    : null,
            isCore,
            isDisabled:
                allowDynamicCallbacks && typeof spec.isDisabled === "function"
                    ? spec.isDisabled
                    : null,
            keywords: sanitizeKeywords(spec.keywords),
            menuGroup,
            menuOrder,
            permissions: Array.isArray(registerOptions?.permissions)
                ? Object.freeze([...registerOptions.permissions])
                : null,
            pluginId: normalizedPluginId,
            resolveLabel:
                allowDynamicCallbacks && typeof spec.resolveLabel === "function"
                    ? spec.resolveLabel
                    : null,
            routing,
            run: spec.run,
            shortLabel: sanitizeBoundedText(spec.shortLabel, MAX_SHORT_LABEL_LENGTH),
            shortcut: shortcuts[0] ?? "",
            shortcuts,
            title,
            when: allowDynamicCallbacks && typeof spec.when === "function" ? spec.when : null,
            whenContext,
            windowTypeId,
        };
        actions.set(resolvedId, entry);
        notifySubscribers();

        let disposed = false;
        return () => {
            if (disposed) {
                return;
            }
            disposed = true;
            if (actions.get(resolvedId) === entry) {
                actions.delete(resolvedId);
                notifySubscribers();
            }
        };
    };

    const unregisterPluginCommands = (pluginId) => {
        const normalizedPluginId =
            typeof pluginId === "string" && pluginId.trim().length > 0 ? pluginId.trim() : null;
        if (normalizedPluginId === null) {
            return 0;
        }
        let removedCount = 0;
        for (const [actionId, entry] of [...actions.entries()]) {
            if (entry.pluginId === normalizedPluginId) {
                actions.delete(actionId);
                removedCount += 1;
            }
        }
        if (removedCount > 0) {
            notifySubscribers();
        }
        return removedCount;
    };

    const getCommands = () => {
        /** @type {Array<Readonly<ShellCommandSnapshot>>} */
        const snapshots = [];
        for (const entry of actions.values()) {
            if (!entry.contextSet.has("global")) {
                continue;
            }
            if (entry.whenContext !== null) {
                continue;
            }
            if (entry.when !== null && !evaluatePredicate(entry.when, null, false)) {
                continue;
            }
            snapshots.push(
                Object.freeze({
                    category: entry.category,
                    description: entry.description,
                    icon: entry.icon,
                    id: entry.id,
                    keywords: entry.keywords,
                    pluginId: entry.pluginId,
                    shortcut: entry.shortcut,
                    title: entry.title,
                })
            );
        }
        snapshots.sort(compareActionSnapshots);
        return Object.freeze(snapshots);
    };

    const listAllActions = (filter = {}) => {
        const filterCategory =
            typeof filter?.category === "string" && filter.category.trim().length > 0
                ? filter.category.trim().toLowerCase()
                : null;
        const filterContext =
            typeof filter?.context === "string" && filter.context.trim().length > 0
                ? filter.context.trim()
                : null;
        const filterPluginId =
            typeof filter?.pluginId === "string" && filter.pluginId.trim().length > 0
                ? filter.pluginId.trim()
                : null;

        /** @type {Array<Readonly<ShellActionSnapshot>>} */
        const snapshots = [];
        for (const entry of actions.values()) {
            if (filterCategory !== null && entry.category.toLowerCase() !== filterCategory) {
                continue;
            }
            if (filterContext !== null && !entry.contextSet.has(filterContext)) {
                continue;
            }
            if (filterPluginId !== null && entry.pluginId !== filterPluginId) {
                continue;
            }
            snapshots.push(toActionSnapshot(entry));
        }
        snapshots.sort(compareActionSnapshots);
        return Object.freeze(snapshots);
    };

    const resolveContextActions = (rawContexts, resolveOptions = {}) => {
        const contextPairs = normalizeContextInputPairs(rawContexts);
        const includeGlobal = Boolean(resolveOptions?.includeGlobal);
        const excludeSet = buildExcludeIdSet(resolveOptions?.excludeActionIds);
        const fallbackGlobalContext = includeGlobal
            ? {
                  publicContext: Object.freeze({
                      data: Object.freeze({}),
                      kind: "global",
                      ownerPluginId: null,
                  }),
                  rawContext: { data: {}, kind: "global" },
              }
            : null;

        /** @type {Array<{ contextPriority: number, groupRank: number, menuOrder: number, resolved: Readonly<ResolvedShellAction> }>} */
        const ranked = [];
        for (const entry of actions.values()) {
            if (excludeSet.has(entry.id)) {
                continue;
            }
            /** @type {{ publicContext: Readonly<SanitizedPublicActionContext>, rawContext: ShellActionContext } | null} */
            let matchedPair = null;
            let contextPriority = contextPairs.length;
            for (let index = 0; index < contextPairs.length; index += 1) {
                if (entry.contextSet.has(contextPairs[index].publicContext.kind)) {
                    matchedPair = contextPairs[index];
                    contextPriority = index;
                    break;
                }
            }
            if (matchedPair === null && fallbackGlobalContext !== null && entry.contextSet.has("global")) {
                matchedPair = fallbackGlobalContext;
                contextPriority = contextPairs.length;
            }
            if (matchedPair === null) {
                continue;
            }

            const effectiveContext = buildEffectiveContext(
                entry,
                matchedPair.rawContext,
                matchedPair.publicContext
            );
            if (!matchesWhenContext(entry.whenContext, effectiveContext?.data ?? null)) {
                continue;
            }
            if (entry.when !== null && !evaluatePredicate(entry.when, effectiveContext, false)) {
                continue;
            }

            const checked =
                entry.isChecked !== null
                    ? evaluatePredicate(entry.isChecked, effectiveContext, false)
                    : false;
            const disabled =
                entry.isDisabled !== null
                    ? evaluatePredicate(entry.isDisabled, effectiveContext, false)
                    : false;
            const label =
                entry.resolveLabel !== null
                    ? evaluateDynamicLabel(entry.resolveLabel, effectiveContext, entry.title)
                    : entry.title;
            const isCrossPlugin =
                entry.pluginId !== null &&
                matchedPair.publicContext.ownerPluginId !== null &&
                entry.pluginId !== matchedPair.publicContext.ownerPluginId;
            const capturedRawContext = matchedPair.rawContext;

            ranked.push({
                contextPriority,
                groupRank: resolveMenuGroupRank(entry.menuGroup, entry.danger),
                menuOrder: entry.menuOrder,
                resolved: Object.freeze({
                    actionId: entry.id,
                    category: entry.category,
                    checked,
                    contextKind: matchedPair.publicContext.kind,
                    danger: entry.danger,
                    disabled,
                    icon: entry.icon,
                    isCrossPlugin,
                    label,
                    menuGroup: entry.menuGroup,
                    menuOrder: entry.menuOrder,
                    pluginId: entry.pluginId,
                    run: () => executeAction(entry.id, capturedRawContext),
                    shortLabel: entry.shortLabel,
                    shortcut: entry.shortcut,
                }),
            });
        }

        ranked.sort(compareRankedResolvedActions);
        return Object.freeze(ranked.map((item) => item.resolved));
    };

    /**
     * @param {string} actionId
     * @param {ShellActionContext | null} [rawContext]
     */
    const executeAction = (actionId, rawContext = null) => {
        if (typeof actionId !== "string" || actionId.length === 0) {
            return false;
        }
        const entry = actions.get(actionId);
        if (!entry) {
            return false;
        }
        const sanitizedPublic =
            rawContext !== null && rawContext !== undefined
                ? sanitizePublicActionContext(rawContext)
                : null;
        if (rawContext !== null && rawContext !== undefined && sanitizedPublic === null) {
            return false;
        }
        if (sanitizedPublic !== null && !entry.contextSet.has(sanitizedPublic.kind)) {
            return false;
        }
        if (sanitizedPublic === null && !entry.contextSet.has("global")) {
            return false;
        }
        const effectiveContext = buildEffectiveContext(entry, rawContext, sanitizedPublic);
        if (!matchesWhenContext(entry.whenContext, effectiveContext?.data ?? null)) {
            return false;
        }
        if (entry.when !== null && !evaluatePredicate(entry.when, effectiveContext, false)) {
            return false;
        }
        if (entry.isDisabled !== null && evaluatePredicate(entry.isDisabled, effectiveContext, false)) {
            return false;
        }
        try {
            const result =
                effectiveContext !== null ? entry.run(effectiveContext) : entry.run();
            const maybePromise = /** @type {{ then?: unknown } | null} */ (result);
            if (
                maybePromise !== null &&
                typeof maybePromise === "object" &&
                typeof maybePromise.then === "function"
            ) {
                void Promise.resolve(result).catch((error) => {
                    onCommandError?.(actionId, error);
                });
            }
            return true;
        } catch (error) {
            onCommandError?.(actionId, error);
            return false;
        }
    };

    const executeCommand = (commandId) => executeAction(commandId, null);

    const subscribe = (listener) => {
        if (typeof listener !== "function") {
            return () => {};
        }
        subscribers.add(listener);
        let unsubscribed = false;
        return () => {
            if (unsubscribed) {
                return;
            }
            unsubscribed = true;
            subscribers.delete(listener);
        };
    };

    return {
        executeAction,
        executeCommand,
        getCommands,
        getVersion: () => version,
        listAllActions,
        registerAction,
        registerCommand: registerAction,
        resolveContextActions,
        subscribe,
        unregisterPluginCommands,
        get version() {
            return version;
        },
    };
}

/**
 * Produces a permission-filtered frozen context payload safe to deliver to an external plugin.
 * Strips protected vault identifiers unless `file:read` is granted, strips foreign `windowId`
 * values, and strips owner-private fields such as `selectedText` from other plugins' surfaces.
 * @param {Readonly<SanitizedPublicActionContext>} publicContext Sanitized public action context.
 * @param {string} targetPluginId Receiving external plugin ID.
 * @param {ReadonlyArray<string> | Set<string> | null | undefined} permissions Declared permissions for `targetPluginId`.
 * @returns {Readonly<{ data: Readonly<Record<string, boolean | number | string | null>>, kind: string }>}
 */
export function filterActionContextForExternalPlugin(publicContext, targetPluginId, permissions) {
    const normalized = sanitizePublicActionContext(publicContext);
    if (normalized === null) {
        return Object.freeze({ data: Object.freeze({}), kind: "global" });
    }
    const permissionSet =
        permissions instanceof Set
            ? permissions
            : Array.isArray(permissions)
              ? new Set(permissions)
              : new Set();
    const hasFileRead = permissionSet.has("file:read");
    const isSamePlugin =
        typeof targetPluginId === "string" &&
        targetPluginId.length > 0 &&
        normalized.ownerPluginId === targetPluginId;

    /** @type {Record<string, boolean | number | string | null>} */
    const filteredData = {};
    for (const [key, value] of Object.entries(normalized.data)) {
        if (FORBIDDEN_KEYS.has(key)) {
            continue;
        }
        if (!hasFileRead && FILE_READ_PROTECTED_CONTEXT_KEYS.has(key)) {
            continue;
        }
        if (!isSamePlugin && OWNER_ONLY_CONTEXT_KEYS.has(key)) {
            continue;
        }
        if (key === "windowId" && !isSamePlugin) {
            continue;
        }
        filteredData[key] = value;
    }
    return Object.freeze({
        data: Object.freeze(filteredData),
        kind: normalized.kind,
    });
}

/**
 * Validates and freezes a public action context snapshot, stripping `ownerData`, functions,
 * non-primitive values, and prototype-pollution keys.
 * @param {unknown} rawContext Candidate action context object.
 * @returns {Readonly<SanitizedPublicActionContext> | null}
 */
export function sanitizePublicActionContext(rawContext) {
    if (!isPlainSpecObject(rawContext)) {
        return null;
    }
    const contextRecord = /** @type {Record<string, any>} */ (rawContext);
    const rawKind = typeof contextRecord.kind === "string" ? contextRecord.kind.trim() : "";
    if (!isValidContextKind(rawKind)) {
        return null;
    }
    const ownerPluginId =
        typeof contextRecord.ownerPluginId === "string" &&
        contextRecord.ownerPluginId.trim().length > 0
            ? contextRecord.ownerPluginId.trim().slice(0, 64)
            : null;

    /** @type {Record<string, boolean | number | string | null>} */
    const sanitizedData = {};
    if (isPlainSpecObject(contextRecord.data)) {
        const dataRecord = /** @type {Record<string, unknown>} */ (contextRecord.data);
        let acceptedCount = 0;
        for (const key of Object.keys(dataRecord)) {
            if (acceptedCount >= MAX_CONTEXT_DATA_KEYS) {
                break;
            }
            if (FORBIDDEN_KEYS.has(key) || !WHEN_CONTEXT_KEY_PATTERN.test(key)) {
                continue;
            }
            const rawValue = dataRecord[key];
            if (rawValue === null) {
                sanitizedData[key] = null;
                acceptedCount += 1;
            } else if (typeof rawValue === "boolean") {
                sanitizedData[key] = rawValue;
                acceptedCount += 1;
            } else if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
                sanitizedData[key] = rawValue;
                acceptedCount += 1;
            } else if (typeof rawValue === "string") {
                sanitizedData[key] = rawValue
                    .replace(CONTROL_CHARS_STRIP_PATTERN, " ")
                    .slice(0, MAX_CONTEXT_STRING_LENGTH);
                acceptedCount += 1;
            }
        }
    }

    return Object.freeze({
        data: Object.freeze(sanitizedData),
        kind: rawKind,
        ownerPluginId,
    });
}

function buildExcludeIdSet(rawExclude) {
    if (rawExclude instanceof Set) {
        return rawExclude;
    }
    if (Array.isArray(rawExclude) && rawExclude.length > 0) {
        return new Set(rawExclude.filter((value) => typeof value === "string"));
    }
    return new Set();
}

function compareActionSnapshots(left, right) {
    const categoryOrder = left.category.localeCompare(right.category, undefined, {
        sensitivity: "base",
    });
    if (categoryOrder !== 0) {
        return categoryOrder;
    }
    const titleOrder = left.title.localeCompare(right.title, undefined, { sensitivity: "base" });
    if (titleOrder !== 0) {
        return titleOrder;
    }
    return left.id.localeCompare(right.id);
}

function compareRankedResolvedActions(left, right) {
    if (left.groupRank !== right.groupRank) {
        return left.groupRank - right.groupRank;
    }
    if (left.menuOrder !== right.menuOrder) {
        return left.menuOrder - right.menuOrder;
    }
    if (left.contextPriority !== right.contextPriority) {
        return left.contextPriority - right.contextPriority;
    }
    const labelOrder = left.resolved.label.localeCompare(right.resolved.label, undefined, {
        sensitivity: "base",
    });
    if (labelOrder !== 0) {
        return labelOrder;
    }
    return left.resolved.actionId.localeCompare(right.resolved.actionId);
}

function countActionsForPlugin(actions, pluginId) {
    let count = 0;
    for (const entry of actions.values()) {
        if (entry.pluginId === pluginId) {
            count += 1;
        }
    }
    return count;
}

function evaluateDynamicLabel(resolver, actionContext, fallbackTitle) {
    try {
        const candidate = sanitizeBoundedText(resolver(actionContext), MAX_TITLE_LENGTH);
        return candidate.length > 0 ? candidate : fallbackTitle;
    } catch {
        return fallbackTitle;
    }
}

function evaluatePredicate(predicate, actionContext, fallbackValue) {
    try {
        return Boolean(predicate(actionContext));
    } catch {
        return fallbackValue;
    }
}

function isPlainSpecObject(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function isValidContextKind(kind) {
    return STANDARD_ACTION_CONTEXT_SET.has(kind) || CUSTOM_CONTEXT_PATTERN.test(kind);
}

function matchesWhenContext(whenContext, data) {
    if (whenContext === null) {
        return true;
    }
    if (data === null || typeof data !== "object") {
        return false;
    }
    for (const [key, expected] of Object.entries(whenContext)) {
        if (!Object.hasOwn(data, key) || data[key] !== expected) {
            return false;
        }
    }
    return true;
}

function normalizeActionContexts(rawContexts, pluginId, isExternal) {
    if (rawContexts === undefined || rawContexts === null) {
        return Object.freeze(["global"]);
    }
    if (!Array.isArray(rawContexts)) {
        throw new Error("Action contexts must be an array of context identifiers.");
    }
    if (rawContexts.length === 0) {
        return Object.freeze(["global"]);
    }
    if (rawContexts.length > MAX_CONTEXTS_PER_ACTION) {
        throw new Error(`Action contexts cannot exceed ${MAX_CONTEXTS_PER_ACTION} entries.`);
    }
    /** @type {Array<string>} */
    const normalized = [];
    const seen = new Set();
    for (const rawContext of rawContexts) {
        if (typeof rawContext !== "string") {
            throw new Error("Action context identifier must be a string.");
        }
        const trimmed = rawContext.trim();
        if (!isValidContextKind(trimmed)) {
            throw new Error(`Invalid action context identifier "${trimmed}".`);
        }
        if (isExternal && !STANDARD_ACTION_CONTEXT_SET.has(trimmed)) {
            if (!pluginId || !trimmed.startsWith(`${pluginId}:`)) {
                throw new Error(
                    `External plugin ${pluginId ?? ""} may only declare standard contexts or ${pluginId ?? "<plugin>"}:* custom contexts.`
                );
            }
        }
        if (!seen.has(trimmed)) {
            seen.add(trimmed);
            normalized.push(trimmed);
        }
    }
    return Object.freeze(normalized);
}

function normalizeActionRouting(rawRouting, isExternal) {
    if (rawRouting === undefined || rawRouting === null) {
        return isExternal ? "focused_window" : null;
    }
    if (typeof rawRouting !== "string" || !VALID_ACTION_ROUTINGS.has(rawRouting)) {
        throw new Error('Action routing must be "focused_window" or "spawn_or_focus".');
    }
    return /** @type {"focused_window" | "spawn_or_focus"} */ (rawRouting);
}

function normalizeActionShortcuts(rawShortcut, rawShortcuts) {
    /** @type {Array<string>} */
    const normalized = [];
    const seen = new Set();
    const pushCandidate = (candidate) => {
        if (normalized.length >= MAX_SHORTCUTS_COUNT) {
            return;
        }
        const cleaned = sanitizeBoundedText(candidate, MAX_SHORTCUT_LENGTH);
        if (cleaned.length > 0 && !seen.has(cleaned)) {
            seen.add(cleaned);
            normalized.push(cleaned);
        }
    };
    pushCandidate(rawShortcut);
    if (Array.isArray(rawShortcuts)) {
        for (const candidate of rawShortcuts) {
            pushCandidate(candidate);
        }
    }
    return Object.freeze(normalized);
}

function normalizeActionWindowTypeId(rawWindowTypeId, pluginId, declaredWindowSlotIds) {
    if (rawWindowTypeId === undefined || rawWindowTypeId === null) {
        return null;
    }
    if (typeof rawWindowTypeId !== "string") {
        throw new Error("Action windowTypeId must be a non-empty string.");
    }
    const trimmed = rawWindowTypeId.trim();
    if (
        trimmed.length === 0 ||
        trimmed.length > MAX_COMMAND_ID_LENGTH ||
        CONTROL_CHARS_PATTERN.test(trimmed) ||
        FORBIDDEN_KEYS.has(trimmed)
    ) {
        throw new Error("Action windowTypeId is invalid.");
    }
    if (pluginId !== null && !trimmed.startsWith(`${pluginId}:`)) {
        throw new Error(`Action windowTypeId must start with "${pluginId}:".`);
    }
    if (
        declaredWindowSlotIds instanceof Set &&
        declaredWindowSlotIds.size > 0 &&
        !declaredWindowSlotIds.has(trimmed)
    ) {
        throw new Error(
            `Action windowTypeId "${trimmed}" does not match a declared window slot for ${pluginId ?? "plugin"}.`
        );
    }
    return trimmed;
}

function normalizeContextInputPairs(rawContexts) {
    const rawList = Array.isArray(rawContexts)
        ? rawContexts
        : rawContexts !== null && rawContexts !== undefined
          ? [rawContexts]
          : [];
    /** @type {Array<{ publicContext: Readonly<SanitizedPublicActionContext>, rawContext: ShellActionContext }>} */
    const pairs = [];
    for (const candidate of rawList) {
        const publicContext = sanitizePublicActionContext(candidate);
        if (publicContext !== null) {
            pairs.push({
                publicContext,
                rawContext: /** @type {ShellActionContext} */ (candidate),
            });
        }
    }
    return pairs;
}

function normalizeMenuGroup(rawMenuGroup, isExternal) {
    if (typeof rawMenuGroup !== "string") {
        return isExternal ? "plugin" : "";
    }
    const trimmed = rawMenuGroup.trim().toLowerCase();
    if (trimmed.length === 0) {
        return isExternal ? "plugin" : "";
    }
    if (FORBIDDEN_KEYS.has(trimmed) || !MENU_GROUP_PATTERN.test(trimmed)) {
        return isExternal ? "plugin" : "";
    }
    return trimmed;
}

function normalizeMenuOrder(rawOrder) {
    if (typeof rawOrder !== "number" || !Number.isFinite(rawOrder)) {
        return DEFAULT_MENU_ORDER;
    }
    return Math.max(MIN_MENU_ORDER, Math.min(MAX_MENU_ORDER, Math.round(rawOrder)));
}

function normalizeWhenContext(rawWhenContext) {
    if (rawWhenContext === undefined || rawWhenContext === null) {
        return null;
    }
    if (!isPlainSpecObject(rawWhenContext)) {
        throw new Error("Action whenContext must be a plain object.");
    }
    /** @type {Record<string, boolean | number | string>} */
    const normalized = {};
    let entryCount = 0;
    for (const key of Object.keys(rawWhenContext)) {
        if (entryCount >= MAX_WHEN_CONTEXT_ENTRIES) {
            break;
        }
        if (FORBIDDEN_KEYS.has(key) || !WHEN_CONTEXT_KEY_PATTERN.test(key)) {
            throw new Error(`Invalid whenContext key "${key}".`);
        }
        const value = rawWhenContext[key];
        if (typeof value === "boolean") {
            normalized[key] = value;
        } else if (typeof value === "number" && Number.isFinite(value)) {
            normalized[key] = value;
        } else if (typeof value === "string") {
            normalized[key] = sanitizeBoundedText(value, MAX_WHEN_CONTEXT_VALUE_LENGTH);
        } else {
            throw new Error(`Invalid whenContext value for key "${key}".`);
        }
        entryCount += 1;
    }
    return entryCount > 0 ? Object.freeze(normalized) : null;
}

function resolveMenuGroupRank(menuGroup, danger) {
    if (danger || menuGroup === "danger") {
        return DEFAULT_MENU_GROUP_ORDER.danger;
    }
    if (menuGroup.length > 0 && Object.hasOwn(DEFAULT_MENU_GROUP_ORDER, menuGroup)) {
        return /** @type {Record<string, number>} */ (DEFAULT_MENU_GROUP_ORDER)[menuGroup];
    }
    return DEFAULT_UNGROUPED_MENU_RANK;
}

function sanitizeBoundedText(rawValue, maxLength) {
    if (typeof rawValue !== "string") {
        return "";
    }
    const cleaned = rawValue
        .replace(CONTROL_CHARS_STRIP_PATTERN, " ")
        .replace(WHITESPACE_COLLAPSE_PATTERN, " ")
        .trim();
    return cleaned.slice(0, maxLength);
}

function sanitizeIconName(rawIcon) {
    if (
        typeof rawIcon === "string" &&
        rawIcon.trim().length > 0 &&
        !CONTROL_CHARS_PATTERN.test(rawIcon)
    ) {
        return rawIcon.trim().slice(0, 48);
    }
    return "terminal";
}

function sanitizeKeywords(rawKeywords) {
    if (!Array.isArray(rawKeywords) || rawKeywords.length === 0) {
        return Object.freeze([]);
    }
    /** @type {Array<string>} */
    const cleaned = [];
    for (const item of rawKeywords) {
        if (cleaned.length >= MAX_KEYWORDS_COUNT) {
            break;
        }
        const keyword = sanitizeBoundedText(item, MAX_KEYWORD_LENGTH);
        if (keyword.length > 0) {
            cleaned.push(keyword);
        }
    }
    return Object.freeze(cleaned);
}

function toActionSnapshot(entry) {
    const hasGlobalContext = entry.contexts.includes("global");
    const hasNonGlobalContext = entry.contexts.some((contextKind) => contextKind !== "global");
    /** @type {Array<string>} */
    const placements = [];
    if (hasGlobalContext && entry.whenContext === null) {
        placements.push("command_palette");
    }
    if (hasNonGlobalContext) {
        placements.push("context_menu");
    }
    if (entry.shortcuts.length > 0) {
        placements.push("shortcut");
    }
    return Object.freeze({
        canExecuteGlobally:
            hasGlobalContext && entry.when === null && entry.whenContext === null,
        category: entry.category,
        contexts: entry.contexts,
        danger: entry.danger,
        description: entry.description,
        hasDynamicCondition: entry.when !== null || entry.whenContext !== null,
        icon: entry.icon,
        id: entry.id,
        isBuiltIn: entry.isBuiltIn,
        isCore: entry.isCore,
        keywords: entry.keywords,
        menuGroup: entry.menuGroup,
        menuOrder: entry.menuOrder,
        origin: /** @type {"shell" | "core" | "external"} */ (
            entry.isBuiltIn ? "shell" : entry.isCore ? "core" : "external"
        ),
        placements: Object.freeze(placements),
        pluginId: entry.pluginId,
        routing: entry.routing,
        shortLabel: entry.shortLabel,
        shortcut: entry.shortcut,
        shortcuts: entry.shortcuts,
        sourceKind: /** @type {"command" | "context_action"} */ (
            hasGlobalContext ? "command" : "context_action"
        ),
        title: entry.title,
        windowTypeId: entry.windowTypeId,
    });
}

function validateCommandId(rawId) {
    if (typeof rawId !== "string") {
        throw new Error("Command ID must be a non-empty string.");
    }
    const trimmed = rawId.trim();
    if (
        trimmed.length === 0 ||
        trimmed.length > MAX_COMMAND_ID_LENGTH ||
        CONTROL_CHARS_PATTERN.test(trimmed) ||
        FORBIDDEN_KEYS.has(trimmed)
    ) {
        throw new Error(
            `Invalid command ID: must be a non-empty string up to ${MAX_COMMAND_ID_LENGTH} characters without control characters.`
        );
    }
    return trimmed;
}
