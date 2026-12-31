// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Expandable plugin card, metadata grid, toggle switch, WASM approval, and live-state
 * desktop host-permission approval builders for the unified Plugins settings panel.
 */

import { createShellIcon } from "../shared/icons.js";
import {
    createButton,
    createIconButton,
    createToggle,
} from "../stratomicon-ui/components.js";
import {
    CODE_AUDITABILITY_LABELS,
    EXECUTION_MODEL_LABELS,
    HOST_PERMISSION_LABELS,
    ISOLATION_LEVEL_LABELS,
    STATUS_LABELS,
    TRUST_REQUIREMENT_LABELS,
    WASM_MODE_DESCRIPTIONS,
    WASM_MODE_LABELS,
    appendSummaryStatusBadges,
    buildPluginBadgesRow,
    buildPluginDevModeNotice,
    buildPluginTrustNotice,
    collectDeclaredHostPermissions,
    collectHandlerExtensions,
    createStyledSpan,
    formatWasmMode,
    isPluginEffectiveActive,
    resolvePluginTrustProfile,
} from "./plugins_trust.js";

const UNSAFE_DOM_ID_CHARS_PATTERN = /[^a-zA-Z0-9_-]+/g;

let pluginDetailsIdSequence = 0;

export {
    CODE_AUDITABILITY_LABELS,
    EXECUTION_MODEL_LABELS,
    ISOLATION_LEVEL_LABELS,
    STATUS_LABELS,
    WASM_MODE_LABELS,
    collectHandlerExtensions,
    formatWasmMode,
    resolvePluginTrustProfile,
};

/**
 * Builds one compact expandable plugin card row with an accessible dedicated disclosure button
 * sibling to the card's action controls (zero nested interactive elements).
 * @param {Document} documentObject DOM document factory.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {{ allowExternalPlugins: boolean, expandedPluginIds: Set<string>, onOpenPluginSettings: ((tabId: string) => void) | null, onSetHostPermissions: ((pluginId: string, permissions: Array<string>) => void) | null, onToggleExpanded: ((pluginId: string, expanded: boolean) => void) | null, onToggleExternalApproval: (pluginId: string, approved: boolean) => void, onTogglePluginEnabled: ((pluginId: string, enabled: boolean) => void) | null, pluginNamesById?: Map<string, string> | null, settingsTabId: string | null }} cardOptions Card state and callbacks.
 * @returns {HTMLElement}
 */
export function buildPluginRowCard(documentObject, plugin, cardOptions) {
    const effectiveActive = isPluginEffectiveActive(plugin);
    let isExpanded = cardOptions.expandedPluginIds.has(plugin.id);

    pluginDetailsIdSequence += 1;
    const safeIdSegment =
        String(plugin.id ?? "plugin").replace(UNSAFE_DOM_ID_CHARS_PATTERN, "-") || "plugin";
    const detailsId = `plugin-details-${safeIdSegment}-${pluginDetailsIdSequence}`;

    const card = documentObject.createElement("article");
    card.className = "plugin-row-card";
    card.setAttribute("data-plugin-id", plugin.id);
    card.setAttribute("data-expanded", String(isExpanded));
    if (isExpanded) {
        card.classList.add("plugin-row-card-expanded");
    }
    if (!effectiveActive) {
        card.classList.add("plugin-row-card-inactive");
    }

    const details = documentObject.createElement("div");
    details.id = detailsId;
    details.className = "plugin-row-details";
    details.hidden = !isExpanded;

    const { disclosureButton, summary } = buildPluginSummaryRow(
        documentObject,
        plugin,
        effectiveActive,
        isExpanded,
        detailsId,
        cardOptions
    );
    card.appendChild(summary);

    const wasmModeKey = formatWasmMode(plugin);
    const trustProfile = resolvePluginTrustProfile(plugin);
    const declaredHostPermissions = collectDeclaredHostPermissions(plugin);
    const approvedHostPermissions =
        plugin.origin === "core"
            ? [...declaredHostPermissions]
            : Array.isArray(plugin.approvedHostPermissions)
              ? plugin.approvedHostPermissions.filter((permission) =>
                    declaredHostPermissions.includes(permission)
                )
              : [];

    const devModeNotice = buildPluginDevModeNotice(documentObject, plugin);
    details.append(
        buildPluginBadgesRow(documentObject, plugin, wasmModeKey, trustProfile),
        buildPluginTrustNotice(documentObject, plugin, trustProfile)
    );
    if (devModeNotice !== null) {
        details.appendChild(devModeNotice);
    }
    details.appendChild(
        buildPluginDetailGrid(
            documentObject,
            plugin,
            wasmModeKey,
            trustProfile,
            declaredHostPermissions,
            approvedHostPermissions,
            cardOptions.pluginNamesById ?? null
        )
    );

    const wasmActionRow = buildExternalWasmActionRow(documentObject, plugin, cardOptions);
    if (wasmActionRow !== null) {
        details.appendChild(wasmActionRow);
    }
    const onSetHostPermissions = cardOptions.onSetHostPermissions;
    if (plugin.origin === "core" && declaredHostPermissions.length > 0) {
        details.appendChild(
            buildCoreHostPermissionsSection(documentObject, declaredHostPermissions)
        );
    } else if (
        typeof onSetHostPermissions === "function" &&
        canManagePluginHostPermissions(plugin, declaredHostPermissions, cardOptions)
    ) {
        details.appendChild(
            buildHostPermissionsSection(
                documentObject,
                plugin.id,
                declaredHostPermissions,
                approvedHostPermissions,
                onSetHostPermissions
            )
        );
    }
    card.appendChild(details);

    const toggleExpansion = () => {
        isExpanded = !isExpanded;
        card.setAttribute("data-expanded", String(isExpanded));
        disclosureButton.setAttribute("aria-expanded", String(isExpanded));
        card.classList.toggle("plugin-row-card-expanded", isExpanded);
        details.hidden = !isExpanded;
        if (isExpanded) {
            cardOptions.expandedPluginIds.add(plugin.id);
        } else {
            cardOptions.expandedPluginIds.delete(plugin.id);
        }
        cardOptions.onToggleExpanded?.(plugin.id, isExpanded);
    };

    disclosureButton.addEventListener("click", () => {
        toggleExpansion();
    });
    return card;
}

/**
 * Creates a controlled accessible pill toggle switch (`role="switch"`) backed by `stratomicon-ui`.
 * @param {Document} documentObject DOM document factory.
 * @param {{ action: string, ariaLabel: string, checked: boolean, disabled: boolean, onToggle: (event: Event) => void, pluginId?: string, title: string }} switchSpec Switch configuration.
 * @returns {HTMLButtonElement}
 */
export function buildToggleSwitch(documentObject, switchSpec) {
    const expectedChecked = Boolean(switchSpec.checked);
    const toggle = createToggle(documentObject, {
        ariaLabel: switchSpec.ariaLabel,
        checked: expectedChecked,
        disabled: Boolean(switchSpec.disabled),
        onChange(_nextChecked, event) {
            // Keep controlled switch aligned to authoritative props until parent state commits.
            toggle.setChecked(expectedChecked);
            switchSpec.onToggle(event);
        },
    });
    const button = toggle.button;
    button.className = "skit-toggle toggle-switch";
    button.setAttribute("data-action", switchSpec.action);
    if (typeof switchSpec.pluginId === "string" && switchSpec.pluginId.length > 0) {
        button.setAttribute("data-plugin-id", switchSpec.pluginId);
    }
    button.title = switchSpec.title;
    if (switchSpec.disabled) {
        button.setAttribute("disabled", "");
        button.setAttribute("aria-disabled", "true");
    }
    const thumb = button.querySelector(".skit-toggle-thumb");
    if (thumb !== null) {
        thumb.className = "skit-toggle-thumb toggle-switch-thumb";
        thumb.setAttribute("aria-hidden", "true");
    }
    return button;
}

function appendDetailRow(documentObject, gridElement, label, value, monospace = false) {
    const row = documentObject.createElement("div");
    row.className = "plugin-detail-row";
    const valueClass = monospace ? "plugin-detail-value plugin-detail-mono" : "plugin-detail-value";
    row.append(
        createStyledSpan(documentObject, "plugin-detail-label", label),
        createStyledSpan(documentObject, valueClass, value)
    );
    gridElement.appendChild(row);
}

/**
 * Builds a read-only built-in host-permissions display for verified Core plugins without revoke controls.
 * @param {Document} documentObject DOM document factory.
 * @param {Array<string>} declaredHostPermissions Declared host permissions from `plugin.nom`.
 * @returns {HTMLDivElement}
 */
function buildCoreHostPermissionsSection(documentObject, declaredHostPermissions) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "plugin-host-permissions-box plugin-host-permissions-readonly";
    wrapper.setAttribute("data-role", "core-host-permissions");

    const list = documentObject.createElement("div");
    list.className = "plugin-host-permissions-list";
    for (const permission of declaredHostPermissions) {
        const item = documentObject.createElement("div");
        item.className = "plugin-host-permission-readonly-item";
        item.setAttribute("data-permission", permission);
        item.textContent = `${HOST_PERMISSION_LABELS.get(permission) ?? permission} (Built-in)`;
        list.appendChild(item);
    }
    wrapper.appendChild(list);
    return wrapper;
}

/**
 * Builds the external WASM approval or revocation action bar when applicable.
 * @param {Document} documentObject DOM document factory.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {{ allowExternalPlugins: boolean, onToggleExternalApproval: (pluginId: string, approved: boolean) => void }} cardOptions Card callbacks and policy flags.
 * @returns {HTMLDivElement | null}
 */
function buildExternalWasmActionRow(documentObject, plugin, cardOptions) {
    if (
        plugin.origin !== "external" ||
        !plugin.wasmDeclared ||
        !cardOptions.allowExternalPlugins ||
        plugin.status === "disabled_by_external_policy"
    ) {
        return null;
    }
    const actionRow = documentObject.createElement("div");
    actionRow.className = "plugin-detail-actions";
    actionRow.setAttribute("data-no-expand", "true");

    const isApproved =
        typeof plugin.wasmApproved === "boolean"
            ? plugin.wasmApproved
            : plugin.status !== "pending_wasm_approval";
    const isPending = !isApproved;
    const wasmButton = createButton(documentObject, {
        attrs: { "data-action": isPending ? "approve-wasm" : "revoke-wasm" },
        className: isPending ? "btn btn-primary btn-xs" : "btn btn-xs",
        label: isPending ? "Approve WASM" : "Revoke WASM",
        onClick: (event) => {
            event.stopPropagation?.();
            cardOptions.onToggleExternalApproval(plugin.id, isPending);
        },
        size: "xs",
        variant: isPending ? "primary" : "default",
    });
    actionRow.appendChild(wasmButton);
    return actionRow;
}

/**
 * Builds hash-pinned host-permission approval controls reading live checkbox states so
 * rapid sequential toggles never overwrite earlier selections.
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
    /** @type {Map<string, HTMLInputElement>} */
    const checkboxByPermission = new Map();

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
        checkboxByPermission.set(permission, checkbox);
        checkbox.addEventListener("change", (event) => {
            event.stopPropagation?.();
            syncReadWriteCoupling(checkboxByPermission, permission, checkbox.checked);
            onSetHostPermissions(pluginId, collectCheckedPermissions(checkboxByPermission));
        });
        label.append(
            checkbox,
            createStyledSpan(documentObject, "", HOST_PERMISSION_LABELS.get(permission) ?? permission)
        );
        toggleList.appendChild(label);
    }

    const actionRow = documentObject.createElement("div");
    actionRow.className = "plugin-detail-actions";
    const actionButton = createButton(documentObject, {
        attrs: {
            "data-action": allApproved ? "revoke-host-permissions" : "approve-host-permissions",
            "data-plugin-id": pluginId,
        },
        className: allApproved ? "btn btn-xs" : "btn btn-primary btn-xs",
        label: allApproved ? "Revoke host access" : "Approve host access",
        onClick: (event) => {
            event.stopPropagation?.();
            const grantAll = !allApproved;
            for (const checkbox of checkboxByPermission.values()) {
                checkbox.checked = grantAll;
            }
            onSetHostPermissions(pluginId, grantAll ? [...declaredHostPermissions] : []);
        },
        size: "xs",
        variant: allApproved ? "default" : "primary",
    });
    actionRow.appendChild(actionButton);
    wrapper.append(toggleList, actionRow);
    return wrapper;
}

/**
 * Builds the key-value metadata details grid for an expanded plugin card.
 * @param {Document} documentObject DOM document factory.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {"none" | "optional" | "required"} wasmModeKey Normalized WASM mode key.
 * @param {{ codeAuditability: string, executionModel: string, isolationLevel: string, trustRequirement: string }} trustProfile Resolved trust and isolation metadata.
 * @param {Array<string>} declaredHostPermissions Declared host permissions.
 * @param {Array<string>} approvedHostPermissions Approved host permissions.
 * @param {Map<string, string> | null} [pluginNamesById] Optional plugin ID to display-name map.
 * @returns {HTMLDivElement}
 */
function buildPluginDetailGrid(
    documentObject,
    plugin,
    wasmModeKey,
    trustProfile,
    declaredHostPermissions,
    approvedHostPermissions,
    pluginNamesById = null
) {
    const detailGrid = documentObject.createElement("div");
    detailGrid.className = "plugin-detail-grid";
    appendDetailRow(
        documentObject,
        detailGrid,
        "Plugin ID",
        `${plugin.id} (v${plugin.version || "0.0.0"})`,
        true
    );
    if (plugin.devMode === true) {
        appendDetailRow(
            documentObject,
            detailGrid,
            "Development mode",
            plugin.devTrustActive === true
                ? "Active (in-memory session trust)"
                : "Active (session trust not yet approved)"
        );
    }
    const requiresList = Array.isArray(plugin.requires)
        ? plugin.requires.filter((entry) => typeof entry === "string" && entry.length > 0)
        : [];
    if (requiresList.length > 0) {
        const missingSet = new Set(
            Array.isArray(plugin.missingDependencies) ? plugin.missingDependencies : []
        );
        const formattedDependencies = requiresList.map((depId) => {
            const label = formatDependencyLabel(depId, pluginNamesById);
            return missingSet.has(depId) ? `${label} (inactive)` : label;
        });
        appendDetailRow(documentObject, detailGrid, "Requires", formattedDependencies.join(", "));
    }
    appendDetailRow(
        documentObject,
        detailGrid,
        "Execution model",
        EXECUTION_MODEL_LABELS.get(trustProfile.executionModel) ?? trustProfile.executionModel
    );
    appendDetailRow(
        documentObject,
        detailGrid,
        "Technical isolation",
        ISOLATION_LEVEL_LABELS.get(trustProfile.isolationLevel) ?? trustProfile.isolationLevel
    );
    appendDetailRow(
        documentObject,
        detailGrid,
        "Code auditability",
        CODE_AUDITABILITY_LABELS.get(trustProfile.codeAuditability) ?? trustProfile.codeAuditability
    );
    appendDetailRow(
        documentObject,
        detailGrid,
        "Trust requirement",
        TRUST_REQUIREMENT_LABELS.get(trustProfile.trustRequirement) ?? trustProfile.trustRequirement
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
    const globalReadDomains = Array.isArray(plugin.globalReadDomains)
        ? plugin.globalReadDomains.filter((domain) => typeof domain === "string" && domain.length > 0)
        : [];
    if (globalReadDomains.length > 0) {
        appendDetailRow(
            documentObject,
            detailGrid,
            "Global read domains",
            globalReadDomains.join(", "),
            true
        );
    }
    const globalWriteDomains = Array.isArray(plugin.globalWriteDomains)
        ? plugin.globalWriteDomains.filter(
              (domain) => typeof domain === "string" && domain.length > 0
          )
        : [];
    if (globalWriteDomains.length > 0) {
        appendDetailRow(
            documentObject,
            detailGrid,
            "Global write domains",
            globalWriteDomains.join(", "),
            true
        );
    }
    const settingsSections = Array.isArray(plugin.configSections)
        ? plugin.configSections
              .filter((entry) => typeof entry?.section === "string" && entry.section.length > 0)
              .map((entry) => `${entry.section} (${entry.storageBucket || "device"})`)
        : [];
    if (settingsSections.length > 0) {
        appendDetailRow(
            documentObject,
            detailGrid,
            "Settings sections",
            settingsSections.join(", "),
            true
        );
    }
    if (declaredHostPermissions.length > 0) {
        const hostSummary =
            plugin.origin === "core"
                ? `Built-in (always granted): ${declaredHostPermissions.join(", ")}`
                : approvedHostPermissions.length > 0
                  ? `Approved: ${approvedHostPermissions.join(", ")}`
                  : "Not approved";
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
    const declarativeViews = Array.isArray(plugin.declarativeViews)
        ? plugin.declarativeViews
              .map((entry) =>
                  typeof entry?.title === "string" && entry.title.length > 0
                      ? `${entry.title} (${entry.viewType})`
                      : ""
              )
              .filter((label) => label.length > 0)
        : [];
    if (declarativeViews.length > 0) {
        appendDetailRow(
            documentObject,
            detailGrid,
            "Declarative views",
            declarativeViews.join(", ")
        );
    }
    const viewDiagnostics = Array.isArray(plugin.declarativeViewDiagnostics)
        ? plugin.declarativeViewDiagnostics
        : [];
    if (viewDiagnostics.length > 0) {
        appendDetailRow(
            documentObject,
            detailGrid,
            "View diagnostics",
            `${viewDiagnostics.length} invalid view definition(s)`
        );
    }
    return detailGrid;
}

/**
 * Builds the top always-visible summary row of a plugin card with a dedicated disclosure `<button>`
 * sibling to `.plugin-row-controls`.
 * @param {Document} documentObject DOM document factory.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {boolean} effectiveActive True when the plugin is currently active.
 * @param {boolean} isExpanded True when details are initially expanded.
 * @param {string} detailsId Controlled `.plugin-row-details` element ID.
 * @param {{ allowExternalPlugins: boolean, onOpenPluginSettings: ((tabId: string) => void) | null, onTogglePluginEnabled: ((pluginId: string, enabled: boolean) => void) | null, pluginNamesById?: Map<string, string> | null, settingsTabId: string | null }} cardOptions Card state and callbacks.
 * @returns {{ disclosureButton: HTMLButtonElement, summary: HTMLDivElement }}
 */
function buildPluginSummaryRow(
    documentObject,
    plugin,
    effectiveActive,
    isExpanded,
    detailsId,
    cardOptions
) {
    const summary = documentObject.createElement("div");
    summary.className = "plugin-row-summary";

    const disclosureButton = documentObject.createElement("button");
    disclosureButton.type = "button";
    disclosureButton.className = "plugin-row-main plugin-row-disclosure";
    disclosureButton.setAttribute("data-action", "toggle-plugin-details");
    disclosureButton.setAttribute("aria-expanded", String(isExpanded));
    disclosureButton.setAttribute("aria-controls", detailsId);

    const titleLine = documentObject.createElement("span");
    titleLine.className = "plugin-row-title-line";
    titleLine.appendChild(
        createStyledSpan(documentObject, "plugin-row-title", plugin.name || plugin.id)
    );
    appendSummaryStatusBadges(documentObject, titleLine, plugin, resolvePluginTrustProfile(plugin));
    disclosureButton.appendChild(titleLine);

    if (typeof plugin.description === "string" && plugin.description.length > 0) {
        const description = documentObject.createElement("span");
        description.className = "plugin-row-description";
        description.textContent = plugin.description;
        disclosureButton.appendChild(description);
    }

    const controls = documentObject.createElement("div");
    controls.className = "plugin-row-controls";
    controls.setAttribute("data-no-expand", "true");

    const settingsTabId = cardOptions.settingsTabId;
    const onOpenPluginSettings = cardOptions.onOpenPluginSettings;
    if (
        effectiveActive &&
        typeof settingsTabId === "string" &&
        settingsTabId.length > 0 &&
        typeof onOpenPluginSettings === "function"
    ) {
        const optionsButton = createIconButton(documentObject, {
            ariaLabel: `Options for ${plugin.name || plugin.id}`,
            attrs: {
                "data-action": "open-plugin-options",
                "data-settings-tab": settingsTabId,
            },
            className: "icon-btn icon-btn-sm plugin-options-btn",
            icon: createShellIcon(documentObject, "settings", "ui-icon-xs"),
            onClick: (event) => {
                event.stopPropagation?.();
                onOpenPluginSettings(settingsTabId);
            },
            size: "sm",
            title: "Options",
        });
        controls.appendChild(optionsButton);
    }

    const switchState = resolvePluginSwitchState(
        plugin,
        cardOptions.allowExternalPlugins,
        cardOptions.pluginNamesById ?? null
    );
    controls.appendChild(
        buildToggleSwitch(documentObject, {
            action: "toggle-plugin-enabled",
            ariaLabel: `${switchState.checked ? "Disable" : "Enable"} ${plugin.name || plugin.id}`,
            checked: switchState.checked,
            disabled: switchState.disabled,
            onToggle: (event) => {
                event.stopPropagation?.();
                if (!switchState.disabled) {
                    cardOptions.onTogglePluginEnabled?.(plugin.id, !switchState.checked);
                }
            },
            pluginId: plugin.id,
            title: switchState.title,
        })
    );
    summary.append(disclosureButton, controls);
    return { disclosureButton, summary };
}

/**
 * Returns true when interactive host-permission approval controls should render for `plugin`.
 * Only external plugins allow granting or revoking host permissions; Core plugins hold them permanently.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {Array<string>} declaredHostPermissions Declared host permissions.
 * @param {{ allowExternalPlugins: boolean, onSetHostPermissions: unknown }} cardOptions Card state and callbacks.
 * @returns {boolean}
 */
function canManagePluginHostPermissions(plugin, declaredHostPermissions, cardOptions) {
    return (
        plugin.origin === "external" &&
        declaredHostPermissions.length > 0 &&
        typeof cardOptions.onSetHostPermissions === "function" &&
        cardOptions.allowExternalPlugins &&
        plugin.status !== "disabled_by_external_policy"
    );
}

function collectCheckedPermissions(checkboxByPermission) {
    const selected = [];
    for (const [permission, checkbox] of checkboxByPermission) {
        if (checkbox.checked) {
            selected.push(permission);
        }
    }
    return selected.sort();
}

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
 * Formats one required plugin identifier with its human-readable name when discovered.
 * @param {string} dependencyId Canonical plugin identifier.
 * @param {Map<string, string> | null} pluginNamesById Optional map of discovered plugin display names.
 * @returns {string}
 */
function formatDependencyLabel(dependencyId, pluginNamesById) {
    const displayName = pluginNamesById?.get(dependencyId);
    return displayName && displayName !== dependencyId
        ? `${displayName} (${dependencyId})`
        : dependencyId;
}

/**
 * Computes the right-aligned toggle switch state and tooltip for one plugin row.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {boolean} allowExternalPlugins Current global external-plugin policy flag.
 * @param {Map<string, string> | null} [pluginNamesById] Discovered plugin display names by ID.
 * @returns {{ checked: boolean, disabled: boolean, title: string }}
 */
function resolvePluginSwitchState(plugin, allowExternalPlugins, pluginNamesById = null) {
    if (plugin.required) {
        return { checked: true, disabled: true, title: "Required core plugin cannot be disabled." };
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
    const missingDependencies = Array.isArray(plugin.missingDependencies)
        ? plugin.missingDependencies.filter((entry) => typeof entry === "string" && entry.length > 0)
        : [];
    if (plugin.status === "disabled_by_dependency" || missingDependencies.length > 0) {
        const dependencySummary =
            missingDependencies.length > 0
                ? missingDependencies
                      .map((depId) => formatDependencyLabel(depId, pluginNamesById))
                      .join(", ")
                : "required plugins";
        return {
            checked: false,
            disabled: true,
            title: `Requires ${dependencySummary}. Enable required plugin(s) first.`,
        };
    }
    const checked =
        typeof plugin.enabled === "boolean" ? plugin.enabled : plugin.status !== "disabled";
    return {
        checked,
        disabled: false,
        title: checked ? `Disable ${plugin.name || plugin.id}` : `Enable ${plugin.name || plugin.id}`,
    };
}

/**
 * Enforces `system_fs:write` -> `system_fs:read` and `system_devices:manage` -> `system_devices:read`
 * coupling directly on live permission checkboxes.
 * @param {Map<string, HTMLInputElement>} checkboxByPermission Live checkbox map.
 * @param {string} permission Changed permission key.
 * @param {boolean} checked Next checked state of `permission`.
 */
function syncReadWriteCoupling(checkboxByPermission, permission, checked) {
    if (permission === "system_fs:write" && checked) {
        const readCheckbox = checkboxByPermission.get("system_fs:read");
        if (readCheckbox) {
            readCheckbox.checked = true;
        }
    } else if (permission === "system_fs:read" && !checked) {
        const writeCheckbox = checkboxByPermission.get("system_fs:write");
        if (writeCheckbox) {
            writeCheckbox.checked = false;
        }
    } else if (permission === "system_devices:manage" && checked) {
        const readDevicesCheckbox = checkboxByPermission.get("system_devices:read");
        if (readDevicesCheckbox) {
            readDevicesCheckbox.checked = true;
        }
    } else if (permission === "system_devices:read" && !checked) {
        const manageDevicesCheckbox = checkboxByPermission.get("system_devices:manage");
        if (manageDevicesCheckbox) {
            manageDevicesCheckbox.checked = false;
        }
    }
}
