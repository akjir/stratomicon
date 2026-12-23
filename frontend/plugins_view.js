// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM unified Plugins settings panel with global policy switches, focus-preserving search
 * filtering, alphabetical sorting, and expandable plugin rows.
 */

import {
    CODE_AUDITABILITY_LABELS,
    EXECUTION_MODEL_LABELS,
    ISOLATION_LEVEL_LABELS,
    STATUS_LABELS,
    WASM_MODE_LABELS,
    buildPluginRowCard,
    buildToggleSwitch,
    collectHandlerExtensions,
    formatWasmMode,
    resolvePluginTrustProfile,
} from "./plugins_view_card.js";
import { createShellIcon } from "./shell_icons.js";

const MOUNT_STATE_BY_CONTAINER = new WeakMap();

/**
 * Renders the unified Plugins settings pane with top policy switches, search bar, and expandable rows.
 * @param {HTMLElement} container Target panel container.
 * @param {Array<PluginDescriptor>} plugins Plugin descriptor DTOs returned by `listPlugins`.
 * @param {{ allowExternalPlugins?: boolean, expandedPluginIds?: Set<string>, externalPluginsPath?: string | null, globalWasmEnabled: boolean, onOpenPluginSettings?: (tabId: string) => void, onSearchChange?: (query: string) => void, onSetHostPermissions?: (pluginId: string, permissions: Array<string>) => void, onToggleAllowExternal?: (allowed: boolean) => void, onToggleExpanded?: (pluginId: string, expanded: boolean) => void, onToggleExternalApproval: (pluginId: string, approved: boolean) => void, onToggleGlobalWasm: (enabled: boolean) => void, onTogglePluginEnabled?: (pluginId: string, enabled: boolean) => void, pluginSettingsTabIds?: Map<string, string>, searchQuery?: string }} options Interaction callbacks and policy state.
 */
export function renderPluginsOverview(container, plugins, options) {
    const documentObject = container.ownerDocument;
    const allowExternalPlugins = Boolean(options.allowExternalPlugins);
    const externalPluginsPath =
        typeof options.externalPluginsPath === "string" &&
        options.externalPluginsPath.trim().length > 0
            ? options.externalPluginsPath.trim()
            : null;
    const globalWasmEnabled = Boolean(options.globalWasmEnabled);
    const expandedPluginIds =
        options.expandedPluginIds instanceof Set ? options.expandedPluginIds : new Set();
    const sortedPlugins = sortPluginsAlphabetically(Array.isArray(plugins) ? plugins : []);

    const rowOptions = {
        allowExternalPlugins,
        expandedPluginIds,
        onOpenPluginSettings: options.onOpenPluginSettings ?? null,
        onSetHostPermissions: options.onSetHostPermissions ?? null,
        onToggleExpanded: options.onToggleExpanded ?? null,
        onToggleExternalApproval: options.onToggleExternalApproval,
        onTogglePluginEnabled: options.onTogglePluginEnabled ?? null,
        pluginSettingsTabIds: options.pluginSettingsTabIds ?? null,
    };

    const policyState = {
        allowExternalPlugins,
        externalPluginsPath,
        globalWasmEnabled,
        onToggleAllowExternal: options.onToggleAllowExternal ?? null,
        onToggleGlobalWasm: options.onToggleGlobalWasm,
    };

    const existing = MOUNT_STATE_BY_CONTAINER.get(container) ?? null;
    if (
        existing !== null &&
        existing.policyList.parentNode === container &&
        existing.panel.parentNode === container
    ) {
        existing.currentPlugins = sortedPlugins;
        existing.currentRowOptions = rowOptions;
        existing.onSearchChange = options.onSearchChange ?? null;
        renderPolicyRows(documentObject, existing.policyList, policyState);
        if (documentObject.activeElement === existing.searchInput) {
            existing.currentQuery = String(existing.searchInput.value ?? "");
        } else {
            existing.currentQuery = typeof options.searchQuery === "string" ? options.searchQuery : "";
            existing.searchInput.value = existing.currentQuery;
        }
        renderPluginRows(
            existing.rowList,
            existing.currentPlugins,
            existing.currentQuery,
            existing.currentRowOptions
        );
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    const initialQuery = typeof options.searchQuery === "string" ? options.searchQuery : "";

    const policyList = documentObject.createElement("div");
    policyList.className = "plugins-policy-list";
    renderPolicyRows(documentObject, policyList, policyState);
    fragment.appendChild(policyList);

    const panel = documentObject.createElement("div");
    panel.className = "plugins-panel";

    const searchRow = documentObject.createElement("div");
    searchRow.className = "plugins-search-row";
    searchRow.appendChild(
        createShellIcon(documentObject, "search", "ui-icon-xs plugins-search-icon")
    );

    const searchInput = documentObject.createElement("input");
    searchInput.type = "search";
    searchInput.className = "plugins-search-input";
    searchInput.value = initialQuery;
    searchInput.setAttribute("placeholder", "Search plugins...");
    searchInput.setAttribute("aria-label", "Search plugins");
    searchInput.setAttribute("data-action", "search-plugins");
    searchRow.appendChild(searchInput);
    panel.appendChild(searchRow);

    const rowList = documentObject.createElement("div");
    rowList.className = "plugins-row-list";
    panel.appendChild(rowList);

    const mountState = {
        currentPlugins: sortedPlugins,
        currentQuery: initialQuery,
        currentRowOptions: rowOptions,
        onSearchChange: options.onSearchChange ?? null,
        panel,
        policyList,
        rowList,
        searchInput,
    };

    searchInput.addEventListener("input", () => {
        mountState.currentQuery = String(searchInput.value ?? "");
        if (typeof mountState.onSearchChange === "function") {
            mountState.onSearchChange(mountState.currentQuery);
        }
        renderPluginRows(
            rowList,
            mountState.currentPlugins,
            mountState.currentQuery,
            mountState.currentRowOptions
        );
    });

    renderPluginRows(rowList, mountState.currentPlugins, mountState.currentQuery, rowOptions);
    fragment.appendChild(panel);
    container.replaceChildren(fragment);
    MOUNT_STATE_BY_CONTAINER.set(container, mountState);
}

/**
 * Builds one top-level policy switch row above the unified plugin list.
 * @param {Document} documentObject DOM document factory.
 * @param {{ action: string, checked: boolean, description: string, onToggle: () => void, pathFallbackText?: string, pathLabel?: string, pathRole?: string, pathValue?: string | null, title: string }} rowSpec Row specification.
 * @returns {HTMLElement}
 */
function buildPolicyToggleRow(documentObject, rowSpec) {
    const row = documentObject.createElement("div");
    row.className = "plugins-policy-row";

    const info = documentObject.createElement("div");
    info.className = "plugins-policy-info";

    const title = documentObject.createElement("div");
    title.className = "plugins-policy-title";
    title.textContent = rowSpec.title;
    info.appendChild(title);

    const description = documentObject.createElement("p");
    description.className = "muted-note plugins-policy-desc";
    description.textContent = rowSpec.description;
    info.appendChild(description);

    if (typeof rowSpec.pathRole === "string" && rowSpec.pathRole.length > 0) {
        const pathRow = documentObject.createElement("div");
        pathRow.className = "plugins-policy-path-row";
        if (typeof rowSpec.pathValue === "string" && rowSpec.pathValue.length > 0) {
            if (typeof rowSpec.pathLabel === "string" && rowSpec.pathLabel.length > 0) {
                const pathLabel = documentObject.createElement("span");
                pathLabel.className = "plugins-policy-path-label";
                pathLabel.textContent = rowSpec.pathLabel;
                pathRow.appendChild(pathLabel);
            }
            const pathCode = documentObject.createElement("code");
            pathCode.className = "plugins-policy-path";
            pathCode.setAttribute("data-role", rowSpec.pathRole);
            pathCode.textContent = rowSpec.pathValue;
            pathRow.appendChild(pathCode);
        } else if (typeof rowSpec.pathFallbackText === "string") {
            const emptyHint = documentObject.createElement("span");
            emptyHint.className = "muted-note plugins-policy-path-empty";
            emptyHint.setAttribute("data-role", rowSpec.pathRole);
            emptyHint.textContent = rowSpec.pathFallbackText;
            pathRow.appendChild(emptyHint);
        }
        info.appendChild(pathRow);
    }

    row.appendChild(info);
    row.appendChild(
        buildToggleSwitch(documentObject, {
            action: rowSpec.action,
            ariaLabel: rowSpec.title,
            checked: rowSpec.checked,
            disabled: false,
            onToggle: rowSpec.onToggle,
            title: rowSpec.title,
        })
    );
    return row;
}

/**
 * Returns true when a plugin descriptor matches the case-insensitive search query.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {string} normalizedQuery Lowercased trimmed search needle.
 * @returns {boolean}
 */
function matchesPluginSearch(plugin, normalizedQuery) {
    if (normalizedQuery.length === 0) {
        return true;
    }
    const trustProfile = resolvePluginTrustProfile(plugin);
    const haystack = [
        plugin.name,
        plugin.id,
        plugin.description,
        plugin.origin,
        STATUS_LABELS.get(plugin.status) ?? plugin.status,
        WASM_MODE_LABELS.get(formatWasmMode(plugin)) ?? "",
        EXECUTION_MODEL_LABELS.get(trustProfile.executionModel) ?? trustProfile.executionModel,
        ISOLATION_LEVEL_LABELS.get(trustProfile.isolationLevel) ?? trustProfile.isolationLevel,
        CODE_AUDITABILITY_LABELS.get(trustProfile.codeAuditability) ??
            trustProfile.codeAuditability,
        ...collectHandlerExtensions(plugin.fileHandlers),
    ]
        .filter((part) => typeof part === "string" && part.length > 0)
        .join(" ")
        .toLowerCase();
    return haystack.includes(normalizedQuery);
}

/**
 * Renders the top global external-plugin and WASM policy rows inside `policyList`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} policyList Target policy list element.
 * @param {{ allowExternalPlugins: boolean, externalPluginsPath: string | null, globalWasmEnabled: boolean, onToggleAllowExternal: ((allowed: boolean) => void) | null, onToggleGlobalWasm: (enabled: boolean) => void }} policyState Policy values and callbacks.
 */
function renderPolicyRows(documentObject, policyList, policyState) {
    const fragment = documentObject.createDocumentFragment();
    fragment.appendChild(
        buildPolicyToggleRow(documentObject, {
            action: "toggle-allow-external",
            checked: policyState.allowExternalPlugins,
            description:
                "Load plugins installed inside the active vault. External JS UI plugins run inside a sandboxed iframe over permission-checked RPC (remaining risks: granted permissions and panel UI spoofing); WASM modules still require individual approval.",
            onToggle: () => {
                if (typeof policyState.onToggleAllowExternal === "function") {
                    policyState.onToggleAllowExternal(!policyState.allowExternalPlugins);
                }
            },
            pathFallbackText: "Open a vault to view the .stratomicon/plugins folder.",
            pathLabel: "Folder:",
            pathRole: "external-plugins-path",
            pathValue: policyState.externalPluginsPath,
            title: "Allow external plugins",
        })
    );
    fragment.appendChild(
        buildPolicyToggleRow(documentObject, {
            action: "toggle-global-wasm",
            checked: policyState.globalWasmEnabled,
            description:
                "Run sandboxed WebAssembly modules in trusted plugins. Plugins requiring WASM disable automatically when off.",
            onToggle: () => {
                policyState.onToggleGlobalWasm(!policyState.globalWasmEnabled);
            },
            title: "Allow WASM execution",
        })
    );
    policyList.replaceChildren(fragment);
}

/**
 * Renders the filtered unified plugin rows inside `rowList`.
 * @param {HTMLElement} rowList Target list container.
 * @param {Array<PluginDescriptor>} sortedPlugins Alphabetically sorted plugin descriptors.
 * @param {string} rawQuery Raw search input text.
 * @param {{ allowExternalPlugins: boolean, expandedPluginIds: Set<string>, onOpenPluginSettings: ((tabId: string) => void) | null, onSetHostPermissions: ((pluginId: string, permissions: Array<string>) => void) | null, onToggleExpanded: ((pluginId: string, expanded: boolean) => void) | null, onToggleExternalApproval: (pluginId: string, approved: boolean) => void, onTogglePluginEnabled: ((pluginId: string, enabled: boolean) => void) | null, pluginSettingsTabIds: Map<string, string> | null }} rowOptions Shared card options and callbacks.
 */
function renderPluginRows(rowList, sortedPlugins, rawQuery, rowOptions) {
    const documentObject = rowList.ownerDocument;
    if (sortedPlugins.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note plugins-empty-note";
        empty.textContent = "No plugins loaded.";
        rowList.replaceChildren(empty);
        return;
    }

    const normalizedQuery = String(rawQuery ?? "").trim().toLowerCase();
    const visiblePlugins = sortedPlugins.filter((plugin) =>
        matchesPluginSearch(plugin, normalizedQuery)
    );
    if (visiblePlugins.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note plugins-empty-note";
        empty.textContent = "No matching plugins.";
        rowList.replaceChildren(empty);
        return;
    }

    const listFragment = documentObject.createDocumentFragment();
    for (const plugin of visiblePlugins) {
        const settingsTabId = rowOptions.pluginSettingsTabIds?.get(plugin.id) ?? null;
        listFragment.appendChild(
            buildPluginRowCard(documentObject, plugin, {
                allowExternalPlugins: rowOptions.allowExternalPlugins,
                expandedPluginIds: rowOptions.expandedPluginIds,
                onOpenPluginSettings: rowOptions.onOpenPluginSettings,
                onSetHostPermissions: rowOptions.onSetHostPermissions,
                onToggleExpanded: rowOptions.onToggleExpanded,
                onToggleExternalApproval: rowOptions.onToggleExternalApproval,
                onTogglePluginEnabled: rowOptions.onTogglePluginEnabled,
                settingsTabId,
            })
        );
    }
    rowList.replaceChildren(listFragment);
}

/**
 * Sorts plugin descriptors alphabetically by display title (`name`), tie-breaking by `id`.
 * @param {Array<PluginDescriptor>} plugins Plugin descriptors.
 * @returns {Array<PluginDescriptor>}
 */
function sortPluginsAlphabetically(plugins) {
    return [...plugins].sort((left, right) => {
        const leftTitle = String(left.name || left.id || "").trim();
        const rightTitle = String(right.name || right.id || "").trim();
        const titleOrder = leftTitle.localeCompare(rightTitle, undefined, {
            sensitivity: "base",
        });
        if (titleOrder !== 0) {
            return titleOrder;
        }
        return String(left.id || "").localeCompare(String(right.id || ""));
    });
}
