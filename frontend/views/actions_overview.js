// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Central Actions Overview mounted inside `Settings -> Actions`.
 *
 * Displays all registered built-in shell and active plugin actions with persistent focus-safe
 * search, owner and context filters, duplicate shortcut collision detection, direct global
 * execution, and expandable copyable metadata inspection built strictly with `stratomicon-ui`.
 */

import { createShellIcon } from "../shared/icons.js";
import {
    createBadge,
    createButton,
    createCard,
    createChipList,
    createEmptyState,
    createKeyValueList,
    createSearchInput,
    createSelect,
    createToolbar,
} from "../stratomicon-ui/components.js";
import { createKbdBadge, preserveScrollPosition } from "../stratomicon-ui/dom_helpers.js";
import {
    FILTER_CONTEXT_ALL,
    FILTER_CONTEXT_GLOBAL_RUNNABLE,
    FILTER_OWNER_ALL,
    FILTER_OWNER_SHELL,
    ORIGIN_LABELS,
    SOURCE_KIND_BADGE_LABELS,
    SOURCE_KIND_LABELS,
    buildPluginInfoMap,
    buildShortcutCollisionMap,
    collectCollidingActions,
    formatActionsCountLabel,
    matchesActionFilters,
    normalizeActionsCatalog,
    normalizeShortcutKey,
    sortActionsCatalog,
    splitShortcutTokens,
} from "./actions_overview_model.js";

const DEFAULT_SEARCH_DEBOUNCE_MS = 80;
const UNSAFE_DOM_ID_CHARS_PATTERN = /[^a-zA-Z0-9_-]+/g;

let actionsDetailsIdSequence = 0;

/**
 * Creates the Settings `Actions` overview controller mounted into `#actions-overview-container`.
 * @param {{
 *   container: HTMLElement | null,
 *   documentObject: Document,
 *   formatError?: (error: unknown) => string,
 *   getActions?: () => ReadonlyArray<Record<string, any>>,
 *   getPlugins?: () => ReadonlyArray<PluginDescriptor>,
 *   onCloseSettings?: (options?: { restoreFocus?: boolean }) => void,
 *   onCopyText?: ((text: string) => Promise<boolean> | boolean) | null,
 *   onExecuteAction?: ((actionId: string) => Promise<boolean> | boolean) | null,
 *   onNotify?: (message: string, tone?: string) => void,
 *   searchDebounceMs?: number,
 * }} options Controller dependencies.
 * @returns {{ dispose: () => void, refresh: () => void }}
 */
export function createActionsOverviewController(options) {
    const {
        container,
        documentObject,
        formatError = formatActionOverviewError,
        getActions = () => [],
        getPlugins = () => [],
        onCloseSettings,
        onCopyText = null,
        onExecuteAction = null,
        onNotify = () => {},
        searchDebounceMs = DEFAULT_SEARCH_DEBOUNCE_MS,
    } = options;

    if (!container) {
        return { dispose() {}, refresh() {} };
    }

    const abortController = new AbortController();
    const state = {
        contextFilter: FILTER_CONTEXT_ALL,
        disposed: false,
        /** @type {Set<string>} */
        expandedActionIds: new Set(),
        lastContextOptionsSignature: "",
        lastOwnerOptionsSignature: "",
        mounted: false,
        ownerFilter: FILTER_OWNER_ALL,
        /** @type {Set<string>} */
        runningActionIds: new Set(),
        searchQuery: "",
    };

    const root = documentObject.createElement("div");
    root.className = "actions-overview-root";
    root.setAttribute("data-section", "actions-overview");

    const intro = documentObject.createElement("p");
    intro.className = "muted-note actions-overview-intro";
    intro.textContent =
        "Inspect built-in shell commands and active plugin actions, check keyboard shortcuts and scopes, or run global actions directly.";

    const applySearchQuery = (nextQuery) => {
        if (state.disposed) {
            return;
        }
        const normalizedQuery = String(nextQuery ?? "");
        if (normalizedQuery === state.searchQuery) {
            return;
        }
        state.searchQuery = normalizedQuery;
        renderList();
    };

    const searchControl = createSearchInput(documentObject, {
        ariaLabel: "Search actions",
        className: "actions-overview-search",
        debounceMs:
            typeof searchDebounceMs === "number" &&
            Number.isFinite(searchDebounceMs) &&
            searchDebounceMs >= 0
                ? searchDebounceMs
                : DEFAULT_SEARCH_DEBOUNCE_MS,
        onChange: (value) => applySearchQuery(value),
        onClear: () => applySearchQuery(""),
        onInput: (value) => applySearchQuery(value),
        placeholder: "Search actions, shortcuts, or IDs...",
        signal: abortController.signal,
        size: "sm",
        value: "",
    });
    searchControl.input.setAttribute("data-action", "search-actions");

    const ownerSelect = createSelect(documentObject, {
        ariaLabel: "Filter actions by owner",
        attrs: { "data-action": "filter-actions-owner" },
        className: "actions-overview-filter-select",
        onChange: (value) => {
            if (state.disposed) {
                return;
            }
            state.ownerFilter = String(value ?? FILTER_OWNER_ALL);
            renderList();
        },
        options: [
            { label: "All owners", value: FILTER_OWNER_ALL },
            { label: "Shell (built-in)", value: FILTER_OWNER_SHELL },
        ],
        signal: abortController.signal,
        size: "sm",
        value: FILTER_OWNER_ALL,
    });

    const contextSelect = createSelect(documentObject, {
        ariaLabel: "Filter actions by context",
        attrs: { "data-action": "filter-actions-context" },
        className: "actions-overview-filter-select",
        onChange: (value) => {
            if (state.disposed) {
                return;
            }
            state.contextFilter = String(value ?? FILTER_CONTEXT_ALL);
            renderList();
        },
        options: [
            { label: "All contexts", value: FILTER_CONTEXT_ALL },
            { label: "Global (runnable)", value: FILTER_CONTEXT_GLOBAL_RUNNABLE },
        ],
        signal: abortController.signal,
        size: "sm",
        value: FILTER_CONTEXT_ALL,
    });

    const countBadge = createBadge(documentObject, {
        attrs: { "data-role": "actions-count-badge" },
        className: "actions-overview-count",
        label: "0 of 0 actions",
        tabular: true,
    });

    const toolbar = createToolbar(documentObject, {
        className: "actions-overview-toolbar",
        compact: true,
        left: searchControl.root,
        right: [ownerSelect, contextSelect, countBadge],
    });

    const listHost = documentObject.createElement("div");
    listHost.className = "actions-overview-list";
    listHost.setAttribute("role", "list");

    const panel = createCard(documentObject, {
        children: listHost,
        className: "actions-overview-panel",
        padding: "none",
    });

    root.append(intro, toolbar, panel);

    const copyTextValue = async (text) => {
        if (state.disposed || typeof text !== "string" || text.length === 0) {
            return;
        }
        try {
            let copied = false;
            if (typeof onCopyText === "function") {
                copied = Boolean(await onCopyText(text));
            } else if (typeof navigator?.clipboard?.writeText === "function") {
                await navigator.clipboard.writeText(text);
                copied = true;
            }
            if (!state.disposed) {
                onNotify(
                    copied ? "Copied to clipboard." : "Could not copy to clipboard.",
                    copied ? "success" : "warn"
                );
            }
        } catch (error) {
            if (!state.disposed) {
                onNotify(formatError(error), "error");
            }
        }
    };

    const runAction = async (action) => {
        if (state.disposed || !action.canExecuteGlobally || state.runningActionIds.has(action.id)) {
            return;
        }
        if (typeof onExecuteAction !== "function") {
            onNotify("Action execution is unavailable.", "warn");
            return;
        }
        const shouldCloseBeforeRun = action.id !== "shell:open-settings";
        state.runningActionIds.add(action.id);
        renderList();
        if (shouldCloseBeforeRun) {
            onCloseSettings?.({ restoreFocus: false });
        }
        try {
            const result = await onExecuteAction(action.id);
            if (state.disposed) {
                return;
            }
            state.runningActionIds.delete(action.id);
            if (result === false) {
                renderList();
                onNotify(`Action "${action.title}" could not run in the current context.`, "warn");
                return;
            }
            if (!shouldCloseBeforeRun) {
                renderList();
            }
        } catch (error) {
            state.runningActionIds.delete(action.id);
            if (!state.disposed) {
                renderList();
                onNotify(formatError(error), "error");
            }
        }
    };

    const renderList = () => {
        if (state.disposed) {
            return;
        }
        if (!state.mounted || root.parentNode !== container) {
            container.replaceChildren(root);
            state.mounted = true;
        }

        const pluginsById = buildPluginInfoMap(getPlugins());
        const normalizedActions = sortActionsCatalog(
            normalizeActionsCatalog(getActions(), pluginsById)
        );
        const collisionMap = buildShortcutCollisionMap(normalizedActions);

        syncOwnerFilterOptions(documentObject, ownerSelect, normalizedActions, state);
        syncContextFilterOptions(documentObject, contextSelect, normalizedActions, state);

        const normalizedQuery = state.searchQuery.trim().toLowerCase();
        const filteredActions = normalizedActions.filter((action) =>
            matchesActionFilters(action, normalizedQuery, state.ownerFilter, state.contextFilter)
        );

        countBadge.textContent = formatActionsCountLabel(
            filteredActions.length,
            normalizedActions.length
        );

        preserveScrollPosition(container, () => {
            if (filteredActions.length === 0) {
                listHost.replaceChildren(
                    createEmptyState(documentObject, {
                        compact: true,
                        description:
                            normalizedActions.length === 0
                                ? "No actions registered."
                                : "No actions match the current filters.",
                        title: "",
                    })
                );
                return;
            }

            const fragment = documentObject.createDocumentFragment();
            for (const action of filteredActions) {
                fragment.appendChild(
                    buildActionRow(documentObject, action, {
                        collisionMap,
                        expandedActionIds: state.expandedActionIds,
                        isRunning: state.runningActionIds.has(action.id),
                        onCopyText: (value) => {
                            void copyTextValue(value);
                        },
                        onRunAction: (entry) => {
                            void runAction(entry);
                        },
                        signal: abortController.signal,
                    })
                );
            }
            listHost.replaceChildren(fragment);
        });
    };

    return {
        dispose() {
            if (state.disposed) {
                return;
            }
            state.disposed = true;
            searchControl.dispose();
            abortController.abort();
            state.expandedActionIds.clear();
            state.runningActionIds.clear();
        },
        refresh() {
            if (!state.disposed) {
                renderList();
            }
        },
    };
}

/**
 * Builds the copyable `KeyValueList` metadata panel revealed when `Inspect` is expanded.
 * @param {Document} documentObject DOM document factory.
 * @param {import("./actions_overview_model.js").NormalizedActionEntry} action Normalized action record.
 * @param {Array<{ id: string, title: string }>} collidingActions Other actions sharing a shortcut.
 * @param {(text: string) => void} onCopyText Copy handler.
 * @param {AbortSignal} signal Cleanup signal.
 * @returns {HTMLElement}
 */
function buildActionDetailsList(documentObject, action, collidingActions, onCopyText, signal) {
    /** @type {Array<UiKeyValueItem>} */
    const items = [
        {
            copyLabel: "Copy action ID",
            copyValue: action.id,
            label: "Action ID",
            mono: true,
            onCopy: onCopyText,
            value: action.id,
        },
        {
            label: "Owner",
            value:
                action.pluginId !== null && action.ownerLabel !== action.pluginId
                    ? `${action.ownerLabel} (${action.pluginId})`
                    : action.ownerLabel,
        },
        {
            label: "Origin",
            value: ORIGIN_LABELS[action.origin] ?? action.origin,
        },
        {
            label: "Source kind",
            value: SOURCE_KIND_LABELS[action.sourceKind] ?? action.sourceKind,
        },
    ];

    if (action.category.length > 0) {
        items.push({ label: "Category", value: action.category });
    }
    items.push({
        label: "Contexts",
        mono: true,
        value: action.contexts.length > 0 ? action.contexts.join(", ") : "global",
    });
    if (action.placements.length > 0) {
        items.push({
            label: "Placements",
            mono: true,
            value: action.placements.join(", "),
        });
    }
    if (action.routing.length > 0) {
        items.push({ label: "Routing", mono: true, value: action.routing });
    }
    if (action.windowTypeId.length > 0) {
        items.push({ label: "Window type", mono: true, value: action.windowTypeId });
    }
    if (action.shortcuts.length > 0) {
        const joinedShortcuts = action.shortcuts.join(", ");
        const collisionSuffix =
            collidingActions.length > 0
                ? ` (conflicts with ${collidingActions.map((entry) => entry.id).join(", ")})`
                : "";
        items.push({
            copyLabel: "Copy shortcuts",
            copyValue: joinedShortcuts,
            label: "Shortcuts",
            mono: true,
            onCopy: onCopyText,
            tone: collidingActions.length > 0 ? "warn" : "neutral",
            value: `${joinedShortcuts}${collisionSuffix}`,
        });
    }
    if (action.menuGroup.length > 0 || action.menuOrder !== null) {
        const groupText = action.menuGroup || "default";
        const orderText = action.menuOrder !== null ? ` (order ${action.menuOrder})` : "";
        items.push({ label: "Menu group", mono: true, value: `${groupText}${orderText}` });
    }
    if (action.keywords.length > 0) {
        items.push({ label: "Keywords", value: action.keywords.join(", ") });
    }
    if (action.hasDynamicCondition) {
        items.push({ label: "Dynamic condition", value: "Yes" });
    }

    return createKeyValueList(documentObject, {
        className: "actions-overview-kv",
        compact: true,
        items,
        signal,
    }).root;
}

/**
 * Builds one action catalog row with summary badges, shortcut keycaps, `Run`, and `Inspect` drawer.
 * @param {Document} documentObject DOM document factory.
 * @param {import("./actions_overview_model.js").NormalizedActionEntry} action Normalized catalog entry.
 * @param {{
 *   collisionMap: Map<string, Array<{ id: string, title: string }>>,
 *   expandedActionIds: Set<string>,
 *   isRunning: boolean,
 *   onCopyText: (text: string) => void,
 *   onRunAction: (action: import("./actions_overview_model.js").NormalizedActionEntry) => void,
 *   signal: AbortSignal,
 * }} rowOptions Row state and callbacks.
 * @returns {HTMLElement}
 */
function buildActionRow(documentObject, action, rowOptions) {
    const { collisionMap, expandedActionIds, isRunning, onCopyText, onRunAction, signal } =
        rowOptions;
    let isExpanded = expandedActionIds.has(action.id);
    actionsDetailsIdSequence += 1;
    const safeIdSegment = action.id.replace(UNSAFE_DOM_ID_CHARS_PATTERN, "-") || "action";
    const detailsId = `actions-overview-details-${safeIdSegment}-${actionsDetailsIdSequence}`;

    const row = documentObject.createElement("article");
    row.className = isExpanded
        ? "actions-overview-row actions-overview-row-expanded"
        : "actions-overview-row";
    row.setAttribute("role", "listitem");
    row.setAttribute("data-action-id", action.id);
    row.setAttribute("data-origin", action.origin);
    row.setAttribute("data-expanded", String(isExpanded));

    const summary = documentObject.createElement("div");
    summary.className = "actions-overview-row-main";

    const leading = documentObject.createElement("div");
    leading.className = "actions-overview-row-leading";
    leading.appendChild(
        createShellIcon(documentObject, action.icon, "ui-icon-xs actions-overview-row-icon")
    );

    const info = documentObject.createElement("div");
    info.className = "actions-overview-row-info";

    const titleLine = documentObject.createElement("div");
    titleLine.className = "actions-overview-title-line";

    const titleNode = documentObject.createElement("span");
    titleNode.className = "actions-overview-title";
    titleNode.textContent = action.title;
    titleLine.appendChild(titleNode);

    titleLine.appendChild(
        createBadge(documentObject, {
            attrs: { "data-role": "action-id-chip" },
            label: action.id,
            mono: true,
        })
    );

    const ownerTone =
        action.origin === "core" ? "accent" : action.origin === "external" ? "template" : "neutral";
    titleLine.appendChild(
        createBadge(documentObject, {
            attrs: { "data-origin": action.origin, "data-role": "action-owner-badge" },
            label: action.ownerLabel,
            tone: ownerTone,
        })
    );

    if (Object.hasOwn(SOURCE_KIND_BADGE_LABELS, action.sourceKind)) {
        titleLine.appendChild(
            createBadge(documentObject, {
                attrs: { "data-role": "action-source-badge" },
                label: SOURCE_KIND_BADGE_LABELS[action.sourceKind],
                tone: "neutral",
            })
        );
    }

    if (action.danger) {
        titleLine.appendChild(
            createBadge(documentObject, {
                attrs: { "data-role": "action-danger-badge" },
                label: "Danger",
                tone: "danger",
            })
        );
    }

    const collidingActions = collectCollidingActions(action, collisionMap);
    if (collidingActions.length > 0) {
        const conflictList = collidingActions.map((entry) => entry.title).join(", ");
        titleLine.appendChild(
            createBadge(documentObject, {
                attrs: { "data-role": "action-shortcut-conflict-badge" },
                label: "Shortcut conflict",
                title: `Duplicate shortcut shared with: ${conflictList}`,
                tone: "warn",
            })
        );
    }

    info.appendChild(titleLine);

    if (action.description.length > 0) {
        const descriptionNode = documentObject.createElement("p");
        descriptionNode.className = "actions-overview-desc";
        descriptionNode.textContent = action.description;
        info.appendChild(descriptionNode);
    }

    if (action.contexts.length > 0) {
        const contextChips = createChipList(documentObject, {
            ariaLabel: `Contexts for ${action.title}`,
            className: "skit-chip-list-compact actions-overview-context-chips",
            items: action.contexts.map((contextName) => ({
                id: contextName,
                label: contextName,
                tone: contextName === "global" ? "accent" : "neutral",
            })),
            maxVisible: 3,
        });
        info.appendChild(contextChips.root);
    }

    leading.appendChild(info);

    const controls = documentObject.createElement("div");
    controls.className = "actions-overview-row-controls";

    for (const shortcut of action.shortcuts) {
        controls.appendChild(
            buildShortcutKeycapGroup(documentObject, shortcut, action.id, collisionMap)
        );
    }

    const runButton = createButton(documentObject, {
        attrs: {
            "data-action": "run-catalog-action",
            "data-action-id": action.id,
        },
        disabled: !action.canExecuteGlobally || isRunning,
        label: isRunning ? "Running..." : "Run",
        onClick: () => onRunAction(action),
        signal,
        size: "xs",
        title: action.canExecuteGlobally
            ? `Run ${action.title}`
            : "Requires an active target context to run",
    });
    controls.appendChild(runButton);

    const details = documentObject.createElement("div");
    details.id = detailsId;
    details.className = "actions-overview-details";
    details.hidden = !isExpanded;
    details.appendChild(
        buildActionDetailsList(documentObject, action, collidingActions, onCopyText, signal)
    );

    const inspectButton = createButton(documentObject, {
        attrs: {
            "aria-controls": detailsId,
            "aria-expanded": String(isExpanded),
            "data-action": "inspect-catalog-action",
            "data-action-id": action.id,
        },
        label: "Inspect",
        onClick: () => {
            isExpanded = !isExpanded;
            row.setAttribute("data-expanded", String(isExpanded));
            row.classList.toggle("actions-overview-row-expanded", isExpanded);
            inspectButton.setAttribute("aria-expanded", String(isExpanded));
            details.hidden = !isExpanded;
            if (isExpanded) {
                expandedActionIds.add(action.id);
            } else {
                expandedActionIds.delete(action.id);
            }
        },
        signal,
        size: "xs",
        variant: "ghost",
    });
    controls.appendChild(inspectButton);

    summary.append(leading, controls);
    row.append(summary, details);
    return row;
}

/**
 * Builds a `<kbd>` keycap group for one keyboard shortcut chord with collision highlighting.
 * @param {Document} documentObject DOM document factory.
 * @param {string} shortcut Display shortcut string (for example `"Alt+Shift+P"`).
 * @param {string} actionId Owning action identifier.
 * @param {Map<string, Array<{ id: string, title: string }>>} collisionMap Global shortcut collision index.
 * @returns {HTMLElement}
 */
function buildShortcutKeycapGroup(documentObject, shortcut, actionId, collisionMap) {
    const key = normalizeShortcutKey(shortcut);
    const matches = collisionMap.get(key) ?? [];
    const conflictingOthers = matches.filter((entry) => entry.id !== actionId);
    const hasCollision = conflictingOthers.length > 0;

    const group = documentObject.createElement("span");
    group.className = hasCollision
        ? "actions-overview-shortcut-group is-collision"
        : "actions-overview-shortcut-group";
    if (hasCollision) {
        group.setAttribute("data-shortcut-collision", "true");
        group.title = `Duplicate shortcut shared with: ${conflictingOthers.map((entry) => entry.title).join(", ")}`;
    }

    const parts = splitShortcutTokens(shortcut);
    for (let index = 0; index < parts.length; index += 1) {
        if (index > 0) {
            const separator = documentObject.createElement("span");
            separator.className = "actions-overview-shortcut-sep";
            separator.setAttribute("aria-hidden", "true");
            separator.textContent = "+";
            group.appendChild(separator);
        }
        group.appendChild(createKbdBadge(documentObject, parts[index]));
    }
    return group;
}

/**
 * Formats an unknown error into a concise Sentence-case message.
 * @param {unknown} error Caught error value.
 * @returns {string}
 */
function formatActionOverviewError(error) {
    return error instanceof Error && error.message.length > 0
        ? error.message
        : "Action execution failed.";
}

/**
 * Reconciles `<option>` children of a persistent `<select>` element while preserving its value.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLSelectElement} selectElement Target select element.
 * @param {Array<{ label: string, value: string }>} options Desired options list.
 * @param {string} currentValue Currently active filter value.
 * @returns {string} Retained or fallback selected value.
 */
function reconcileSelectOptions(documentObject, selectElement, options, currentValue) {
    const fragment = documentObject.createDocumentFragment();
    let hasCurrentValue = false;
    for (const item of options) {
        const optionElement = documentObject.createElement("option");
        optionElement.value = item.value;
        optionElement.textContent = item.label;
        if (item.value === currentValue) {
            hasCurrentValue = true;
        }
        fragment.appendChild(optionElement);
    }
    selectElement.replaceChildren(fragment);
    const nextValue = hasCurrentValue ? currentValue : "";
    selectElement.value = nextValue;
    return nextValue;
}

/**
 * Updates the Context filter `<select>` options incrementally when distinct contexts change.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLSelectElement} contextSelect Target context filter select.
 * @param {Array<import("./actions_overview_model.js").NormalizedActionEntry>} actions Full catalog entries.
 * @param {Record<string, any>} state Controller filter state.
 */
function syncContextFilterOptions(documentObject, contextSelect, actions, state) {
    /** @type {Set<string>} */
    const distinctContexts = new Set();
    for (const action of actions) {
        for (const contextName of action.contexts) {
            distinctContexts.add(contextName);
        }
    }
    const sortedContexts = [...distinctContexts].sort((left, right) =>
        left.localeCompare(right, undefined, { sensitivity: "base" })
    );
    const options = [
        { label: "All contexts", value: FILTER_CONTEXT_ALL },
        { label: "Global (runnable)", value: FILTER_CONTEXT_GLOBAL_RUNNABLE },
        ...sortedContexts.map((contextName) => ({ label: contextName, value: contextName })),
    ];
    const signature = options.map((entry) => `${entry.value}:${entry.label}`).join("|");
    if (signature !== state.lastContextOptionsSignature) {
        state.lastContextOptionsSignature = signature;
        state.contextFilter = reconcileSelectOptions(
            documentObject,
            contextSelect,
            options,
            state.contextFilter
        );
    }
}

/**
 * Updates the Owner filter `<select>` options incrementally when action owners change.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLSelectElement} ownerSelect Target owner filter select.
 * @param {Array<import("./actions_overview_model.js").NormalizedActionEntry>} actions Full catalog entries.
 * @param {Record<string, any>} state Controller filter state.
 */
function syncOwnerFilterOptions(documentObject, ownerSelect, actions, state) {
    /** @type {Map<string, string>} */
    const pluginOwners = new Map();
    for (const action of actions) {
        if (action.pluginId !== null && !pluginOwners.has(action.pluginId)) {
            pluginOwners.set(action.pluginId, action.ownerLabel);
        }
    }
    const sortedOwners = [...pluginOwners.entries()].sort((left, right) => {
        const labelDiff = left[1].localeCompare(right[1], undefined, { sensitivity: "base" });
        return labelDiff !== 0 ? labelDiff : left[0].localeCompare(right[0]);
    });
    const options = [
        { label: "All owners", value: FILTER_OWNER_ALL },
        { label: "Shell (built-in)", value: FILTER_OWNER_SHELL },
        ...sortedOwners.map(([pluginId, label]) => ({ label, value: pluginId })),
    ];
    const signature = options.map((entry) => `${entry.value}:${entry.label}`).join("|");
    if (signature !== state.lastOwnerOptionsSignature) {
        state.lastOwnerOptionsSignature = signature;
        state.ownerFilter = reconcileSelectOptions(
            documentObject,
            ownerSelect,
            options,
            state.ownerFilter
        );
    }
}
