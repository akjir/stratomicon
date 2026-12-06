// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM unified Plugins settings panel with global policy switches, search filtering,
 * alphabetical sorting, and TierTask-style expandable plugin rows.
 */

import { createShellIcon } from "./shell_icons.js";

const HOST_PERMISSION_LABELS = new Map([
    ["os:launch", "Launch apps and terminal (os:launch)"],
    ["system_fs:read", "Read host filesystem (system_fs:read)"],
    ["system_fs:trash", "Move to and manage OS Trash (system_fs:trash)"],
    ["system_fs:write", "Modify host filesystem (system_fs:write)"],
]);

const INTERACTIVE_CARD_TAGS = new Set(["A", "BUTTON", "INPUT", "LABEL", "SELECT", "TEXTAREA"]);

const RISK_BADGE_CLASSES = new Map([
    ["high", "plugin-badge plugin-badge-risk-high"],
    ["low", "plugin-badge plugin-badge-risk-low"],
    ["medium", "plugin-badge plugin-badge-risk-medium"],
]);

const STATUS_BADGE_CLASSES = new Map([
    ["active", "plugin-badge plugin-badge-status"],
    ["active_without_wasm", "plugin-badge plugin-badge-status"],
    ["disabled", "plugin-badge plugin-badge-muted"],
    ["disabled_by_external_policy", "plugin-badge plugin-badge-muted"],
    ["disabled_by_wasm", "plugin-badge plugin-badge-muted"],
    ["pending_wasm_approval", "plugin-badge plugin-badge-pending"],
]);

const STATUS_LABELS = new Map([
    ["active", "Active"],
    ["active_without_wasm", "Active (WASM off)"],
    ["disabled", "Disabled"],
    ["disabled_by_external_policy", "External plugins disabled"],
    ["disabled_by_wasm", "Disabled (WASM required)"],
    ["pending_wasm_approval", "Pending WASM approval"],
]);

const SUMMARY_HINT_LABELS = new Map([
    ["disabled_by_external_policy", "External off"],
    ["disabled_by_wasm", "WASM required"],
    ["pending_wasm_approval", "Pending WASM approval"],
]);

const WASM_MODE_DESCRIPTIONS = new Map([
    ["none", "No WebAssembly module"],
    ["optional", "Optional (works when WASM is off)"],
    ["required", "Required (disables automatically when WASM is off)"],
]);

const WASM_MODE_LABELS = new Map([
    ["none", "WASM: None"],
    ["optional", "WASM: Optional"],
    ["required", "WASM: Required"],
]);

/**
 * Renders the unified Plugins settings pane with top policy switches, search bar, and expandable rows.
 * @param {HTMLElement} container Target panel container.
 * @param {Array<PluginDescriptor>} plugins Plugin descriptor DTOs returned by `listPlugins`.
 * @param {{ allowExternalPlugins?: boolean, expandedPluginIds?: Set<string>, externalPluginsPath?: string | null, globalWasmEnabled: boolean, onOpenPluginSettings?: (tabId: string) => void, onSearchChange?: (query: string) => void, onSetHostPermissions?: (pluginId: string, permissions: Array<string>) => void, onToggleAllowExternal?: (allowed: boolean) => void, onToggleExpanded?: (pluginId: string, expanded: boolean) => void, onToggleExternalApproval: (pluginId: string, approved: boolean) => void, onToggleGlobalWasm: (enabled: boolean) => void, onTogglePluginEnabled?: (pluginId: string, enabled: boolean) => void, pluginSettingsTabIds?: Map<string, string>, searchQuery?: string }} options Interaction callbacks and policy state.
 */
export function renderPluginsOverview(container, plugins, options) {
    const documentObject = container.ownerDocument;
    const fragment = documentObject.createDocumentFragment();
    const allowExternalPlugins = Boolean(options.allowExternalPlugins);
    const externalPluginsPath =
        typeof options.externalPluginsPath === "string" &&
        options.externalPluginsPath.trim().length > 0
            ? options.externalPluginsPath.trim()
            : null;
    const globalWasmEnabled = Boolean(options.globalWasmEnabled);
    const expandedPluginIds =
        options.expandedPluginIds instanceof Set ? options.expandedPluginIds : new Set();
    const pluginSettingsTabIds = options.pluginSettingsTabIds ?? null;
    const onOpenPluginSettings = options.onOpenPluginSettings ?? null;
    const sortedPlugins = sortPluginsAlphabetically(Array.isArray(plugins) ? plugins : []);
    let currentQuery = typeof options.searchQuery === "string" ? options.searchQuery : "";

    const policyList = documentObject.createElement("div");
    policyList.className = "plugins-policy-list";
    policyList.appendChild(
        buildPolicyToggleRow(documentObject, {
            action: "toggle-allow-external",
            checked: allowExternalPlugins,
            description: "Load plugins installed inside the active vault.",
            onToggle: () => {
                if (typeof options.onToggleAllowExternal === "function") {
                    options.onToggleAllowExternal(!allowExternalPlugins);
                }
            },
            pathFallbackText: "Open a vault to view the .stratomicon/plugins folder.",
            pathLabel: "Folder:",
            pathRole: "external-plugins-path",
            pathValue: externalPluginsPath,
            title: "Allow external plugins",
        })
    );
    policyList.appendChild(
        buildPolicyToggleRow(documentObject, {
            action: "toggle-global-wasm",
            checked: globalWasmEnabled,
            description:
                "Run sandboxed WebAssembly modules in trusted plugins. Plugins requiring WASM disable automatically when off.",
            onToggle: () => {
                options.onToggleGlobalWasm(!globalWasmEnabled);
            },
            title: "Allow WASM execution",
        })
    );
    fragment.appendChild(policyList);

    const panel = documentObject.createElement("div");
    panel.className = "plugins-panel";

    const searchRow = documentObject.createElement("div");
    searchRow.className = "plugins-search-row";
    searchRow.appendChild(createShellIcon(documentObject, "search", "ui-icon-xs plugins-search-icon"));

    const searchInput = documentObject.createElement("input");
    searchInput.type = "search";
    searchInput.className = "plugins-search-input";
    searchInput.value = currentQuery;
    searchInput.setAttribute("placeholder", "Search plugins...");
    searchInput.setAttribute("aria-label", "Search plugins");
    searchInput.setAttribute("data-action", "search-plugins");
    searchRow.appendChild(searchInput);
    panel.appendChild(searchRow);

    const rowList = documentObject.createElement("div");
    rowList.className = "plugins-row-list";
    panel.appendChild(rowList);

    const rowOptions = {
        allowExternalPlugins,
        expandedPluginIds,
        onOpenPluginSettings,
        onSetHostPermissions: options.onSetHostPermissions ?? null,
        onToggleExpanded: options.onToggleExpanded ?? null,
        onToggleExternalApproval: options.onToggleExternalApproval,
        onTogglePluginEnabled: options.onTogglePluginEnabled ?? null,
        pluginSettingsTabIds,
    };

    renderPluginRows(rowList, sortedPlugins, currentQuery, rowOptions);

    searchInput.addEventListener("input", () => {
        currentQuery = String(searchInput.value ?? "");
        if (typeof options.onSearchChange === "function") {
            options.onSearchChange(currentQuery);
        }
        renderPluginRows(rowList, sortedPlugins, currentQuery, rowOptions);
    });

    fragment.appendChild(panel);
    container.replaceChildren(fragment);
}

/**
 * Appends one labeled key-value row to a plugin details metadata grid.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} gridElement Target details grid container.
 * @param {string} label Row label text.
 * @param {string} value Row value text.
 * @param {boolean} [monospace] Render value using monospace font when true.
 */
function appendDetailRow(documentObject, gridElement, label, value, monospace = false) {
    const row = documentObject.createElement("div");
    row.className = "plugin-detail-row";

    const term = documentObject.createElement("span");
    term.className = "plugin-detail-label";
    term.textContent = label;
    row.appendChild(term);

    const content = documentObject.createElement("span");
    content.className = monospace ? "plugin-detail-value plugin-detail-mono" : "plugin-detail-value";
    content.textContent = value;
    row.appendChild(content);

    gridElement.appendChild(row);
}

/**
 * Builds one compact, background-clickable expandable plugin card row.
 * @param {Document} documentObject DOM document factory.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {{ allowExternalPlugins: boolean, expandedPluginIds: Set<string>, onOpenPluginSettings: ((tabId: string) => void) | null, onSetHostPermissions: ((pluginId: string, permissions: Array<string>) => void) | null, onToggleExpanded: ((pluginId: string, expanded: boolean) => void) | null, onToggleExternalApproval: (pluginId: string, approved: boolean) => void, onTogglePluginEnabled: ((pluginId: string, enabled: boolean) => void) | null, settingsTabId: string | null }} cardOptions Card state and callbacks.
 * @returns {HTMLElement}
 */
function buildPluginRowCard(documentObject, plugin, cardOptions) {
    const effectiveActive = isPluginEffectiveActive(plugin);
    let isExpanded = cardOptions.expandedPluginIds.has(plugin.id);

    const card = documentObject.createElement("article");
    card.className = "plugin-row-card";
    card.tabIndex = 0;
    card.setAttribute("data-plugin-id", plugin.id);
    card.setAttribute("data-expanded", String(isExpanded));
    if (isExpanded) {
        card.classList.add("plugin-row-card-expanded");
    }
    if (!effectiveActive) {
        card.classList.add("plugin-row-card-inactive");
    }

    const summary = documentObject.createElement("div");
    summary.className = "plugin-row-summary";

    const mainColumn = documentObject.createElement("div");
    mainColumn.className = "plugin-row-main";

    const titleLine = documentObject.createElement("div");
    titleLine.className = "plugin-row-title-line";

    const title = documentObject.createElement("span");
    title.className = "plugin-row-title";
    title.textContent = plugin.name || plugin.id;
    titleLine.appendChild(title);

    if (plugin.required) {
        const requiredHint = documentObject.createElement("span");
        requiredHint.className = "plugin-badge plugin-badge-required";
        requiredHint.textContent = "Required";
        titleLine.appendChild(requiredHint);
    } else if (SUMMARY_HINT_LABELS.has(plugin.status)) {
        const statusHint = documentObject.createElement("span");
        statusHint.className =
            STATUS_BADGE_CLASSES.get(plugin.status) ?? "plugin-badge plugin-badge-muted";
        statusHint.textContent = SUMMARY_HINT_LABELS.get(plugin.status);
        titleLine.appendChild(statusHint);
    } else if (hasPendingHostPermissions(plugin)) {
        const hostHint = documentObject.createElement("span");
        hostHint.className = "plugin-badge plugin-badge-pending";
        hostHint.textContent = "Pending host approval";
        titleLine.appendChild(hostHint);
    }
    mainColumn.appendChild(titleLine);

    if (typeof plugin.description === "string" && plugin.description.length > 0) {
        const description = documentObject.createElement("p");
        description.className = "plugin-row-description";
        description.textContent = plugin.description;
        mainColumn.appendChild(description);
    }
    summary.appendChild(mainColumn);

    const controls = documentObject.createElement("div");
    controls.className = "plugin-row-controls";
    controls.setAttribute("data-no-expand", "true");

    const hasOptionsTab =
        effectiveActive &&
        typeof cardOptions.settingsTabId === "string" &&
        cardOptions.settingsTabId.length > 0 &&
        typeof cardOptions.onOpenPluginSettings === "function";
    if (hasOptionsTab) {
        const optionsButton = documentObject.createElement("button");
        optionsButton.type = "button";
        optionsButton.className = "icon-btn icon-btn-sm plugin-options-btn";
        optionsButton.setAttribute("data-action", "open-plugin-options");
        optionsButton.setAttribute("data-settings-tab", cardOptions.settingsTabId);
        optionsButton.setAttribute("aria-label", `Options for ${plugin.name || plugin.id}`);
        optionsButton.title = "Options";
        optionsButton.appendChild(createShellIcon(documentObject, "settings", "ui-icon-xs"));
        optionsButton.addEventListener("click", (event) => {
            event.stopPropagation();
            cardOptions.onOpenPluginSettings(cardOptions.settingsTabId);
        });
        controls.appendChild(optionsButton);
    }

    const switchState = resolvePluginSwitchState(plugin, cardOptions.allowExternalPlugins);
    const pluginSwitch = buildToggleSwitch(documentObject, {
        action: "toggle-plugin-enabled",
        ariaLabel: `${switchState.checked ? "Disable" : "Enable"} ${plugin.name || plugin.id}`,
        checked: switchState.checked,
        disabled: switchState.disabled,
        onToggle: (event) => {
            event.stopPropagation();
            if (!switchState.disabled && typeof cardOptions.onTogglePluginEnabled === "function") {
                cardOptions.onTogglePluginEnabled(plugin.id, !switchState.checked);
            }
        },
        pluginId: plugin.id,
        title: switchState.title,
    });
    controls.appendChild(pluginSwitch);
    summary.appendChild(controls);
    card.appendChild(summary);

    const details = documentObject.createElement("div");
    details.className = "plugin-row-details";
    details.hidden = !isExpanded;

    const badges = documentObject.createElement("div");
    badges.className = "plugin-badge-row";

    const originBadge = documentObject.createElement("span");
    originBadge.className =
        plugin.origin === "core"
            ? "plugin-badge plugin-badge-core"
            : "plugin-badge plugin-badge-external";
    originBadge.textContent = plugin.origin === "core" ? "Core" : "External";
    badges.appendChild(originBadge);

    if (plugin.required) {
        const requiredBadge = documentObject.createElement("span");
        requiredBadge.className = "plugin-badge plugin-badge-required";
        requiredBadge.textContent = "Required";
        badges.appendChild(requiredBadge);
    }

    const riskBadge = documentObject.createElement("span");
    riskBadge.className =
        RISK_BADGE_CLASSES.get(plugin.riskLevel) ?? "plugin-badge plugin-badge-risk-low";
    riskBadge.textContent = formatRiskLabel(plugin);
    badges.appendChild(riskBadge);

    const statusBadge = documentObject.createElement("span");
    statusBadge.className =
        STATUS_BADGE_CLASSES.get(plugin.status) ?? "plugin-badge plugin-badge-status";
    statusBadge.textContent = STATUS_LABELS.get(plugin.status) ?? plugin.status;
    badges.appendChild(statusBadge);

    const wasmModeKey = formatWasmMode(plugin);
    const wasmModeBadge = documentObject.createElement("span");
    wasmModeBadge.className =
        wasmModeKey === "required"
            ? "plugin-badge plugin-badge-wasm"
            : "plugin-badge plugin-badge-status";
    wasmModeBadge.textContent = WASM_MODE_LABELS.get(wasmModeKey) ?? "WASM: None";
    badges.appendChild(wasmModeBadge);
    details.appendChild(badges);

    const detailGrid = documentObject.createElement("div");
    detailGrid.className = "plugin-detail-grid";
    appendDetailRow(
        documentObject,
        detailGrid,
        "Plugin ID",
        `${plugin.id} (v${plugin.version || "0.0.0"})`,
        true
    );
    appendDetailRow(
        documentObject,
        detailGrid,
        "WASM support",
        WASM_MODE_DESCRIPTIONS.get(wasmModeKey) ?? "No WebAssembly module"
    );

    const permissions = Array.isArray(plugin.permissions) ? plugin.permissions : [];
    if (permissions.length > 0) {
        appendDetailRow(documentObject, detailGrid, "Permissions", permissions.join(", "), true);
    }

    const declaredHostPermissions = collectDeclaredHostPermissions(plugin);
    const approvedHostPermissions = Array.isArray(plugin.approvedHostPermissions)
        ? plugin.approvedHostPermissions.filter((perm) => declaredHostPermissions.includes(perm))
        : [];
    if (declaredHostPermissions.length > 0) {
        const hostSummary =
            approvedHostPermissions.length > 0
                ? `Approved: ${approvedHostPermissions.join(", ")}`
                : "Not approved (Vault mode only)";
        appendDetailRow(documentObject, detailGrid, "Host access", hostSummary, true);
    }

    const extensions = collectHandlerExtensions(plugin.fileHandlers);
    if (extensions.length > 0) {
        appendDetailRow(documentObject, detailGrid, "Handles", extensions.join(", "), true);
    }

    const regions = collectSlotRegions(plugin.uiSlots);
    if (regions.length > 0) {
        appendDetailRow(documentObject, detailGrid, "UI regions", regions.join(", "), true);
    }

    const rulesets = Array.isArray(plugin.rulesets)
        ? plugin.rulesets
              .map((entry) => (typeof entry?.path === "string" ? entry.path : ""))
              .filter((path) => path.length > 0)
        : [];
    if (rulesets.length > 0) {
        appendDetailRow(documentObject, detailGrid, "Rulesets", rulesets.join(", "), true);
    }
    details.appendChild(detailGrid);

    if (
        plugin.origin === "external" &&
        plugin.wasmDeclared &&
        cardOptions.allowExternalPlugins &&
        plugin.status !== "disabled_by_external_policy"
    ) {
        const actionRow = documentObject.createElement("div");
        actionRow.className = "plugin-detail-actions";
        actionRow.setAttribute("data-no-expand", "true");

        const isApproved =
            typeof plugin.wasmApproved === "boolean"
                ? plugin.wasmApproved
                : plugin.status !== "pending_wasm_approval";
        const isPending = !isApproved;
        const wasmButton = documentObject.createElement("button");
        wasmButton.type = "button";
        wasmButton.className = isPending ? "btn btn-primary btn-xs" : "btn btn-subtle btn-xs";
        wasmButton.setAttribute("data-action", isPending ? "approve-wasm" : "revoke-wasm");
        wasmButton.textContent = isPending ? "Approve WASM" : "Revoke WASM";
        wasmButton.addEventListener("click", (event) => {
            event.stopPropagation();
            cardOptions.onToggleExternalApproval(plugin.id, isPending);
        });
        actionRow.appendChild(wasmButton);
        details.appendChild(actionRow);
    }

    const canManageHostPermissions =
        declaredHostPermissions.length > 0 &&
        typeof cardOptions.onSetHostPermissions === "function" &&
        (plugin.origin === "core" ||
            (cardOptions.allowExternalPlugins &&
                plugin.status !== "disabled_by_external_policy"));
    if (canManageHostPermissions) {
        details.appendChild(
            buildHostPermissionsSection(
                documentObject,
                plugin.id,
                declaredHostPermissions,
                approvedHostPermissions,
                cardOptions.onSetHostPermissions
            )
        );
    }

    card.appendChild(details);

    const toggleExpansion = () => {
        isExpanded = !isExpanded;
        card.setAttribute("data-expanded", String(isExpanded));
        card.classList.toggle("plugin-row-card-expanded", isExpanded);
        details.hidden = !isExpanded;
        if (isExpanded) {
            cardOptions.expandedPluginIds.add(plugin.id);
        } else {
            cardOptions.expandedPluginIds.delete(plugin.id);
        }
        if (typeof cardOptions.onToggleExpanded === "function") {
            cardOptions.onToggleExpanded(plugin.id, isExpanded);
        }
    };

    card.addEventListener("click", (event) => {
        if (isInteractiveCardTarget(event.target, card)) {
            return;
        }
        toggleExpansion();
    });

    card.addEventListener("keydown", (event) => {
        if (event.target === card && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            toggleExpansion();
        }
    });

    return card;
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
 * Creates an accessible pill toggle switch control (`role="switch"`).
 * @param {Document} documentObject DOM document factory.
 * @param {{ action: string, ariaLabel: string, checked: boolean, disabled: boolean, onToggle: (event: Event) => void, pluginId?: string, title: string }} switchSpec Switch configuration.
 * @returns {HTMLButtonElement}
 */
function buildToggleSwitch(documentObject, switchSpec) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "toggle-switch";
    button.setAttribute("role", "switch");
    button.setAttribute("aria-checked", String(Boolean(switchSpec.checked)));
    button.setAttribute("aria-label", switchSpec.ariaLabel);
    button.setAttribute("data-action", switchSpec.action);
    if (typeof switchSpec.pluginId === "string" && switchSpec.pluginId.length > 0) {
        button.setAttribute("data-plugin-id", switchSpec.pluginId);
    }
    button.title = switchSpec.title;
    button.disabled = Boolean(switchSpec.disabled);
    if (switchSpec.disabled) {
        button.setAttribute("disabled", "");
        button.setAttribute("aria-disabled", "true");
    }

    const thumb = documentObject.createElement("span");
    thumb.className = "toggle-switch-thumb";
    thumb.setAttribute("aria-hidden", "true");
    button.appendChild(thumb);

    button.addEventListener("click", (event) => {
        if (button.disabled) {
            event.stopPropagation();
            return;
        }
        switchSpec.onToggle(event);
    });

    return button;
}

/**
 * Builds the hash-pinned desktop host-permission approval controls (`Approve host access` / `Revoke`
 * plus granular per-permission switches) for a plugin declaring `system_fs:*` or `os:launch`.
 * @param {Document} documentObject DOM document factory.
 * @param {string} pluginId Plugin identifier.
 * @param {Array<string>} declaredHostPermissions Declared host permissions from `plugin.nom`.
 * @param {Array<string>} approvedHostPermissions Currently approved host permissions.
 * @param {(pluginId: string, permissions: Array<string>) => void} onSetHostPermissions Update callback.
 * @returns {HTMLDivElement}
 */
function buildHostPermissionsSection(
    documentObject,
    pluginId,
    declaredHostPermissions,
    approvedHostPermissions,
    onSetHostPermissions
) {
    const approvedSet = new Set(approvedHostPermissions);
    const allApproved = declaredHostPermissions.every((permission) => approvedSet.has(permission));

    const wrapper = documentObject.createElement("div");
    wrapper.className = "plugin-host-permissions-box";
    wrapper.setAttribute("data-no-expand", "true");

    const toggleList = documentObject.createElement("div");
    toggleList.className = "plugin-host-permissions-list";
    for (const permission of declaredHostPermissions) {
        const label = documentObject.createElement("label");
        label.className = "plugin-host-permission-toggle";

        const checkbox = documentObject.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = approvedSet.has(permission);
        checkbox.setAttribute("data-action", "toggle-host-permission");
        checkbox.setAttribute("data-plugin-id", pluginId);
        checkbox.setAttribute("data-permission", permission);
        checkbox.addEventListener("change", (event) => {
            event.stopPropagation();
            const nextSet = new Set(approvedHostPermissions);
            if (checkbox.checked) {
                nextSet.add(permission);
                if (permission === "system_fs:write" && declaredHostPermissions.includes("system_fs:read")) {
                    nextSet.add("system_fs:read");
                }
            } else {
                nextSet.delete(permission);
                if (permission === "system_fs:read") {
                    nextSet.delete("system_fs:write");
                }
            }
            onSetHostPermissions(pluginId, [...nextSet].sort());
        });

        const caption = documentObject.createElement("span");
        caption.textContent = HOST_PERMISSION_LABELS.get(permission) ?? permission;
        label.append(checkbox, caption);
        toggleList.appendChild(label);
    }
    wrapper.appendChild(toggleList);

    const actionRow = documentObject.createElement("div");
    actionRow.className = "plugin-detail-actions";
    const actionButton = documentObject.createElement("button");
    actionButton.type = "button";
    actionButton.className = allApproved ? "btn btn-subtle btn-xs" : "btn btn-primary btn-xs";
    actionButton.setAttribute(
        "data-action",
        allApproved ? "revoke-host-permissions" : "approve-host-permissions"
    );
    actionButton.setAttribute("data-plugin-id", pluginId);
    actionButton.textContent = allApproved ? "Revoke host access" : "Approve host access";
    actionButton.addEventListener("click", (event) => {
        event.stopPropagation();
        onSetHostPermissions(pluginId, allApproved ? [] : [...declaredHostPermissions]);
    });
    actionRow.appendChild(actionButton);
    wrapper.appendChild(actionRow);
    return wrapper;
}

/**
 * Collects declared desktop host permissions (`system_fs:*`, `os:launch`) in canonical order.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {Array<string>}
 */
function collectDeclaredHostPermissions(plugin) {
    const permissions = Array.isArray(plugin.permissions) ? plugin.permissions : [];
    return permissions
        .filter((permission) => HOST_PERMISSION_LABELS.has(permission))
        .sort();
}

/**
 * Returns true when an active plugin declares host-privileged permissions that are not all approved.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {boolean}
 */
function hasPendingHostPermissions(plugin) {
    const declared = collectDeclaredHostPermissions(plugin);
    if (declared.length === 0 || !isPluginEffectiveActive(plugin)) {
        return false;
    }
    const approved = new Set(
        Array.isArray(plugin.approvedHostPermissions) ? plugin.approvedHostPermissions : []
    );
    return declared.some((permission) => !approved.has(permission));
}

/**
 * Collects unique registered file extensions from a plugin's file handler list.
 * @param {Array<FileHandlerSpec> | undefined} handlers Declared file handlers.
 * @returns {Array<string>}
 */
function collectHandlerExtensions(handlers) {
    const seen = new Set();
    const collected = [];
    for (const handler of handlers ?? []) {
        for (const ext of handler.extensions ?? []) {
            if (!seen.has(ext)) {
                seen.add(ext);
                collected.push(ext);
            }
        }
    }
    return collected;
}

/**
 * Collects unique UI shell region identifiers declared by a plugin's `uiSlots`.
 * @param {Array<UiSlotSpec> | undefined} uiSlots Declared UI slot specifications.
 * @returns {Array<string>}
 */
function collectSlotRegions(uiSlots) {
    const seen = new Set();
    const collected = [];
    for (const slot of uiSlots ?? []) {
        if (typeof slot?.region === "string" && !seen.has(slot.region)) {
            seen.add(slot.region);
            collected.push(slot.region);
        }
    }
    return collected;
}

/**
 * Formats the display risk badge text (`Low`, `Medium`, or `High (WASM)`).
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {string}
 */
function formatRiskLabel(plugin) {
    if (typeof plugin.riskLabel === "string" && plugin.riskLabel.length > 0) {
        return plugin.riskLabel;
    }
    if (plugin.riskLevel === "high") {
        return "High (WASM)";
    }
    if (plugin.riskLevel === "medium") {
        return "Medium";
    }
    return "Low";
}

/**
 * Resolves the normalized WASM dependency mode (`none`, `optional`, or `required`).
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {"none" | "optional" | "required"}
 */
function formatWasmMode(plugin) {
    if (plugin.wasmMode === "required" || plugin.wasmMode === "optional" || plugin.wasmMode === "none") {
        return plugin.wasmMode;
    }
    return plugin.wasmDeclared ? "optional" : "none";
}

/**
 * Returns true when `target` is inside an interactive control or `[data-no-expand]` region of `card`.
 * @param {EventTarget | Node | null | undefined} target Event target node.
 * @param {HTMLElement} card Owning plugin row card element.
 * @returns {boolean}
 */
function isInteractiveCardTarget(target, card) {
    let current = /** @type {Node | null} */ (target ?? null);
    while (current !== null && current !== undefined && current !== card) {
        if (current.nodeType === 1) {
            const element = /** @type {Element} */ (current);
            if (
                INTERACTIVE_CARD_TAGS.has(element.tagName) ||
                element.getAttribute?.("data-no-expand") === "true"
            ) {
                return true;
            }
        }
        current = current.parentNode ?? null;
    }
    return false;
}

/**
 * Returns true when a plugin is effectively active in the current session.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {boolean}
 */
function isPluginEffectiveActive(plugin) {
    if (typeof plugin.active === "boolean") {
        return plugin.active;
    }
    return (
        plugin.status === "active" ||
        plugin.status === "active_without_wasm" ||
        (plugin.status === "pending_wasm_approval" && formatWasmMode(plugin) !== "required")
    );
}

/**
 * Returns true when a plugin is not explicitly disabled by the user.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {boolean}
 */
function isPluginUserEnabled(plugin) {
    if (typeof plugin.enabled === "boolean") {
        return plugin.enabled;
    }
    return plugin.status !== "disabled";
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
    const haystack = [
        plugin.name,
        plugin.id,
        plugin.description,
        plugin.origin,
        STATUS_LABELS.get(plugin.status) ?? plugin.status,
        WASM_MODE_LABELS.get(formatWasmMode(plugin)) ?? "",
        ...collectHandlerExtensions(plugin.fileHandlers),
    ]
        .filter((part) => typeof part === "string" && part.length > 0)
        .join(" ")
        .toLowerCase();
    return haystack.includes(normalizedQuery);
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
 * Computes the right-aligned toggle switch state and tooltip for one plugin row.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {boolean} allowExternalPlugins Current global external-plugin policy flag.
 * @returns {{ checked: boolean, disabled: boolean, title: string }}
 */
function resolvePluginSwitchState(plugin, allowExternalPlugins) {
    if (plugin.required) {
        return {
            checked: true,
            disabled: true,
            title: "Required core plugin cannot be disabled.",
        };
    }
    if (
        plugin.origin === "external" &&
        (!allowExternalPlugins || plugin.status === "disabled_by_external_policy")
    ) {
        return {
            checked: false,
            disabled: true,
            title: "Enable Allow external plugins above to use this plugin.",
        };
    }
    if (plugin.status === "disabled_by_wasm") {
        return {
            checked: false,
            disabled: true,
            title: "Requires WASM execution. Enable Allow WASM execution above to activate this plugin.",
        };
    }
    const checked = isPluginUserEnabled(plugin);
    return {
        checked,
        disabled: false,
        title: checked ? `Disable ${plugin.name || plugin.id}` : `Enable ${plugin.name || plugin.id}`,
    };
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
