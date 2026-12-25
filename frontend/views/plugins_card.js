// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Expandable plugin card, metadata grid, toggle switch, WASM approval, and live-state
 * desktop host-permission approval builders for the unified Plugins settings panel.
 */

import { createShellIcon } from "../shared/icons.js";

export const CODE_AUDITABILITY_LABELS = new Map([
    ["declarative_data", "Declarative data"],
    ["inspectable_script", "Plain-text script"],
    ["mixed_script_and_opaque_wasm", "Plain-text UI + opaque WASM"],
    ["opaque_binary", "Opaque WASM binary"],
]);
export const EXECUTION_MODEL_LABELS = new Map([
    ["core_integrated", "Core integrated"],
    ["declarative_only", "Declarative only"],
    ["isolated_iframe_context", "Isolated iframe context"],
    ["wasm_sandbox", "WASM sandbox"],
]);
const HOST_PERMISSION_LABELS = new Map([
    ["os:launch", "Launch apps and terminal (os:launch)"],
    ["system_fs:read", "Read host filesystem (system_fs:read)"],
    ["system_fs:trash", "Move to and manage OS Trash (system_fs:trash)"],
    ["system_fs:write", "Modify host filesystem (system_fs:write)"],
]);
const INTERACTIVE_CARD_TAGS = new Set(["A", "BUTTON", "INPUT", "LABEL", "SELECT", "TEXTAREA"]);
const ISOLATION_BADGE_CLASSES = new Map([
    ["data_model_only", "plugin-badge plugin-badge-risk-low"],
    ["iframe_sandbox", "plugin-badge plugin-badge-iframe-sandbox"],
    ["none", "plugin-badge plugin-badge-status"],
    ["wasm_sandbox", "plugin-badge plugin-badge-wasm"],
]);
const ISOLATION_BADGE_LABELS = new Map([
    ["data_model_only", "Isolation: Data only"],
    ["iframe_sandbox", "Isolation: Sandboxed iframe"],
    ["none", "Isolation: Built-in core"],
    ["wasm_sandbox", "Isolation: WASM sandbox"],
]);
export const ISOLATION_LEVEL_LABELS = new Map([
    ["data_model_only", "Data model (No executable code)"],
    ["iframe_sandbox", "Medium (Sandboxed iframe + RPC)"],
    ["none", "None (Built-in core)"],
    ["wasm_sandbox", "High (WASM sandbox)"],
]);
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
export const STATUS_LABELS = new Map([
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
const TRUST_REQUIREMENT_LABELS = new Map([
    ["built_in_trusted", "Built-in (Verified core)"],
    ["explicit_user_trust", "Explicit user trust required"],
    ["explicit_wasm_opt_in", "Explicit WASM approval required"],
    ["minimal_data_only", "Minimal (Data only)"],
]);
const WASM_MODE_DESCRIPTIONS = new Map([
    ["none", "No WebAssembly module"],
    ["optional", "Optional (works when WASM is off)"],
    ["required", "Required (disables automatically when WASM is off)"],
]);
export const WASM_MODE_LABELS = new Map([
    ["none", "WASM: None"],
    ["optional", "WASM: Optional"],
    ["required", "WASM: Required"],
]);

/**
 * Builds one compact, background-clickable expandable plugin card row.
 * @param {Document} documentObject DOM document factory.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {{ allowExternalPlugins: boolean, expandedPluginIds: Set<string>, onOpenPluginSettings: ((tabId: string) => void) | null, onSetHostPermissions: ((pluginId: string, permissions: Array<string>) => void) | null, onToggleExpanded: ((pluginId: string, expanded: boolean) => void) | null, onToggleExternalApproval: (pluginId: string, approved: boolean) => void, onTogglePluginEnabled: ((pluginId: string, enabled: boolean) => void) | null, settingsTabId: string | null }} cardOptions Card state and callbacks.
 * @returns {HTMLElement}
 */
export function buildPluginRowCard(documentObject, plugin, cardOptions) {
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

    card.appendChild(buildPluginSummaryRow(documentObject, plugin, effectiveActive, cardOptions));

    const details = documentObject.createElement("div");
    details.className = "plugin-row-details";
    details.hidden = !isExpanded;

    const wasmModeKey = formatWasmMode(plugin);
    const trustProfile = resolvePluginTrustProfile(plugin);
    const declaredHostPermissions = collectDeclaredHostPermissions(plugin);
    const approvedHostPermissions = Array.isArray(plugin.approvedHostPermissions)
        ? plugin.approvedHostPermissions.filter((perm) => declaredHostPermissions.includes(perm))
        : [];

    details.append(
        buildPluginBadgesRow(documentObject, plugin, wasmModeKey, trustProfile),
        buildPluginTrustNotice(documentObject, plugin, trustProfile),
        buildPluginDetailGrid(
            documentObject,
            plugin,
            wasmModeKey,
            trustProfile,
            declaredHostPermissions,
            approvedHostPermissions
        )
    );

    const wasmActionRow = buildExternalWasmActionRow(documentObject, plugin, cardOptions);
    if (wasmActionRow !== null) {
        details.appendChild(wasmActionRow);
    }
    if (canManagePluginHostPermissions(plugin, declaredHostPermissions, cardOptions)) {
        details.appendChild(
            buildHostPermissionsSection(documentObject, plugin.id, declaredHostPermissions, approvedHostPermissions, cardOptions.onSetHostPermissions)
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
        cardOptions.onToggleExpanded?.(plugin.id, isExpanded);
    };

    card.addEventListener("click", (event) => {
        if (!isInteractiveCardTarget(event.target, card)) {
            toggleExpansion();
        }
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
 * Creates an accessible pill toggle switch control (`role="switch"`).
 * @param {Document} documentObject DOM document factory.
 * @param {{ action: string, ariaLabel: string, checked: boolean, disabled: boolean, onToggle: (event: Event) => void, pluginId?: string, title: string }} switchSpec Switch configuration.
 * @returns {HTMLButtonElement}
 */
export function buildToggleSwitch(documentObject, switchSpec) {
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
 * Collects unique registered file extensions from a plugin's file handler list.
 * @param {Array<FileHandlerSpec> | undefined} handlers Declared file handlers.
 * @returns {Array<string>}
 */
export function collectHandlerExtensions(handlers) {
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
 * Resolves the normalized WASM dependency mode (`none`, `optional`, or `required`).
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {"none" | "optional" | "required"}
 */
export function formatWasmMode(plugin) {
    if (plugin.wasmMode === "required" || plugin.wasmMode === "optional" || plugin.wasmMode === "none") {
        return plugin.wasmMode;
    }
    return plugin.wasmDeclared ? "optional" : "none";
}

/**
 * Resolves the normalized trust profile (`executionModel`, `isolationLevel`, `codeAuditability`,
 * `trustRequirement`) from a plugin descriptor with deterministic fallbacks for partial fixtures.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {{ codeAuditability: string, executionModel: string, isolationLevel: string, trustRequirement: string }}
 */
export function resolvePluginTrustProfile(plugin) {
    const hasUiScript = Boolean(
        plugin?.ui ||
            (Array.isArray(plugin?.uiSlots) && plugin.uiSlots.length > 0) ||
            (Array.isArray(plugin?.entityHandlers) && plugin.entityHandlers.length > 0) ||
            (Array.isArray(plugin?.blockHandlers) && plugin.blockHandlers.length > 0)
    );
    const hasWasm = Boolean(plugin?.wasmDeclared) || formatWasmMode(plugin) !== "none";
    const hasHostAccess = collectDeclaredHostPermissions(plugin).length > 0;
    const isCore = plugin?.origin === "core";

    const executionModel =
        typeof plugin?.executionModel === "string" &&
        EXECUTION_MODEL_LABELS.has(plugin.executionModel)
            ? plugin.executionModel
            : isCore
              ? "core_integrated"
              : hasUiScript
                ? "isolated_iframe_context"
                : hasWasm
                  ? "wasm_sandbox"
                  : "declarative_only";

    const isolationLevel =
        typeof plugin?.isolationLevel === "string" &&
        ISOLATION_LEVEL_LABELS.has(plugin.isolationLevel)
            ? plugin.isolationLevel
            : executionModel === "core_integrated"
              ? "none"
              : executionModel === "declarative_only"
                ? "data_model_only"
                : executionModel === "wasm_sandbox"
                  ? "wasm_sandbox"
                  : "iframe_sandbox";

    const codeAuditability =
        typeof plugin?.codeAuditability === "string" &&
        CODE_AUDITABILITY_LABELS.has(plugin.codeAuditability)
            ? plugin.codeAuditability
            : hasUiScript && hasWasm
              ? "mixed_script_and_opaque_wasm"
              : hasWasm
                ? "opaque_binary"
                : hasUiScript
                  ? "inspectable_script"
                  : "declarative_data";

    const trustRequirement =
        typeof plugin?.trustRequirement === "string" &&
        TRUST_REQUIREMENT_LABELS.has(plugin.trustRequirement)
            ? plugin.trustRequirement
            : isCore
              ? "built_in_trusted"
              : hasUiScript || hasHostAccess
                ? "explicit_user_trust"
                : hasWasm
                  ? "explicit_wasm_opt_in"
                  : "minimal_data_only";

    return { codeAuditability, executionModel, isolationLevel, trustRequirement };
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
    row.append(
        createStyledSpan(documentObject, "plugin-detail-label", label),
        createStyledSpan(documentObject, monospace ? "plugin-detail-value plugin-detail-mono" : "plugin-detail-value", value)
    );
    gridElement.appendChild(row);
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
    return actionRow;
}

/**
 * Builds hash-pinned desktop host-permission approval controls reading live checkbox states so
 * rapid sequential toggles never overwrite earlier selections.
 * @param {Document} documentObject DOM document factory.
 * @param {string} pluginId Plugin identifier.
 * @param {Array<string>} declaredHostPermissions Declared host permissions from `plugin.nom`.
 * @param {Array<string>} approvedHostPermissions Currently approved host permissions.
 * @param {(pluginId: string, permissions: Array<string>) => void} onSetHostPermissions Update callback.
 * @returns {HTMLDivElement}
 */
function buildHostPermissionsSection(documentObject, pluginId, declaredHostPermissions, approvedHostPermissions, onSetHostPermissions) {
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
            event.stopPropagation();
            syncReadWriteCoupling(checkboxByPermission, permission, checkbox.checked);
            onSetHostPermissions(pluginId, collectCheckedPermissions(checkboxByPermission));
        });
        label.append(checkbox, createStyledSpan(documentObject, "", HOST_PERMISSION_LABELS.get(permission) ?? permission));
        toggleList.appendChild(label);
    }

    const actionRow = documentObject.createElement("div");
    actionRow.className = "plugin-detail-actions";
    const actionButton = documentObject.createElement("button");
    actionButton.type = "button";
    actionButton.className = allApproved ? "btn btn-subtle btn-xs" : "btn btn-primary btn-xs";
    actionButton.setAttribute("data-action", allApproved ? "revoke-host-permissions" : "approve-host-permissions");
    actionButton.setAttribute("data-plugin-id", pluginId);
    actionButton.textContent = allApproved ? "Revoke host access" : "Approve host access";
    actionButton.addEventListener("click", (event) => {
        event.stopPropagation();
        const grantAll = !allApproved;
        for (const checkbox of checkboxByPermission.values()) {
            checkbox.checked = grantAll;
        }
        onSetHostPermissions(pluginId, grantAll ? [...declaredHostPermissions] : []);
    });
    actionRow.appendChild(actionButton);
    wrapper.append(toggleList, actionRow);
    return wrapper;
}

/**
 * Builds the badges strip displayed at the top of an expanded plugin details section.
 * @param {Document} documentObject DOM document factory.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {"none" | "optional" | "required"} wasmModeKey Normalized WASM mode key.
 * @param {{ codeAuditability: string, executionModel: string, isolationLevel: string, trustRequirement: string }} trustProfile Resolved trust and isolation metadata.
 * @returns {HTMLDivElement}
 */
function buildPluginBadgesRow(documentObject, plugin, wasmModeKey, trustProfile) {
    const badges = documentObject.createElement("div");
    badges.className = "plugin-badge-row";
    badges.appendChild(
        createStyledSpan(
            documentObject,
            plugin.origin === "core" ? "plugin-badge plugin-badge-core" : "plugin-badge plugin-badge-external",
            plugin.origin === "core" ? "Core" : "External"
        )
    );
    if (plugin.required) {
        badges.appendChild(createStyledSpan(documentObject, "plugin-badge plugin-badge-required", "Required"));
    }
    const isolationBadge = createStyledSpan(
        documentObject,
        ISOLATION_BADGE_CLASSES.get(trustProfile.isolationLevel) ?? "plugin-badge plugin-badge-status",
        ISOLATION_BADGE_LABELS.get(trustProfile.isolationLevel) ?? trustProfile.isolationLevel
    );
    isolationBadge.setAttribute("data-role", "isolation-badge");
    badges.append(
        createStyledSpan(
            documentObject,
            RISK_BADGE_CLASSES.get(plugin.riskLevel) ?? "plugin-badge plugin-badge-risk-low",
            formatRiskLabel(plugin, trustProfile)
        ),
        isolationBadge,
        createStyledSpan(
            documentObject,
            STATUS_BADGE_CLASSES.get(plugin.status) ?? "plugin-badge plugin-badge-status",
            STATUS_LABELS.get(plugin.status) ?? plugin.status
        ),
        createStyledSpan(
            documentObject,
            wasmModeKey === "required" ? "plugin-badge plugin-badge-wasm" : "plugin-badge plugin-badge-status",
            WASM_MODE_LABELS.get(wasmModeKey) ?? "WASM: None"
        )
    );
    return badges;
}

/**
 * Builds an honest runtime execution and isolation notice banner for the expanded plugin card.
 * @param {Document} documentObject DOM document factory.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {{ codeAuditability: string, executionModel: string, isolationLevel: string, trustRequirement: string }} trustProfile Resolved trust and isolation metadata.
 * @returns {HTMLParagraphElement}
 */
function buildPluginTrustNotice(documentObject, plugin, trustProfile) {
    const notice = documentObject.createElement("p");
    notice.setAttribute("data-role", "plugin-trust-notice");
    notice.setAttribute("data-execution-model", trustProfile.executionModel);
    notice.setAttribute("data-isolation-level", trustProfile.isolationLevel);

    if (trustProfile.executionModel === "isolated_iframe_context") {
        const hasWasm = Boolean(plugin.wasmDeclared) || formatWasmMode(plugin) !== "none";
        notice.className = hasWasm
            ? "plugin-trust-notice plugin-trust-notice-warn"
            : "plugin-trust-notice plugin-trust-notice-info";
        notice.textContent = hasWasm
            ? "Runs JavaScript inside a sandboxed iframe over permission-checked plugin-bridge/1 RPC (no host DOM, session tokens, or direct Tauri IPC access) and includes an opaque WASM module executed in an isolated WASM sandbox after approval. Remaining risks: misuse of granted permissions and UI spoofing inside its own panel. Only enable from trusted sources."
            : "Runs JavaScript inside a sandboxed iframe (no host DOM, session tokens, or direct Tauri IPC access) communicating exclusively over permission-checked plugin-bridge/1 RPC. Remaining risks: misuse of granted plugin permissions and UI spoofing inside its own panel. Only enable from trusted sources.";
        return notice;
    }
    if (trustProfile.executionModel === "wasm_sandbox") {
        notice.className = "plugin-trust-notice plugin-trust-notice-info";
        notice.textContent =
            "Runs compiled WebAssembly inside an isolated WASM sandbox with controlled host functions. Binary code is not directly plain-text inspectable and requires explicit hash-pinned approval.";
        return notice;
    }
    if (trustProfile.executionModel === "declarative_only") {
        notice.className = "plugin-trust-notice plugin-trust-notice-safe";
        notice.textContent =
            "Declarative data, rulesets, schemas, and views only. No executable script or binary code runs.";
        return notice;
    }
    notice.className = "plugin-trust-notice plugin-trust-notice-core";
    notice.textContent =
        "Verified first-party Core plugin integrated directly into the application shell (SHA-256 whitelisted).";
    return notice;
}

/**
 * Builds the key-value metadata details grid for an expanded plugin card.
 * @param {Document} documentObject DOM document factory.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {"none" | "optional" | "required"} wasmModeKey Normalized WASM mode key.
 * @param {{ codeAuditability: string, executionModel: string, isolationLevel: string, trustRequirement: string }} trustProfile Resolved trust and isolation metadata.
 * @param {Array<string>} declaredHostPermissions Declared host permissions.
 * @param {Array<string>} approvedHostPermissions Approved host permissions.
 * @returns {HTMLDivElement}
 */
function buildPluginDetailGrid(
    documentObject,
    plugin,
    wasmModeKey,
    trustProfile,
    declaredHostPermissions,
    approvedHostPermissions
) {
    const detailGrid = documentObject.createElement("div");
    detailGrid.className = "plugin-detail-grid";
    appendDetailRow(documentObject, detailGrid, "Plugin ID", `${plugin.id} (v${plugin.version || "0.0.0"})`, true);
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
    appendDetailRow(documentObject, detailGrid, "WASM support", WASM_MODE_DESCRIPTIONS.get(wasmModeKey) ?? "No WebAssembly module");

    const permissions = Array.isArray(plugin.permissions) ? plugin.permissions : [];
    if (permissions.length > 0) {
        appendDetailRow(documentObject, detailGrid, "Permissions", permissions.join(", "), true);
    }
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
        ? plugin.rulesets.map((entry) => (typeof entry?.path === "string" ? entry.path : "")).filter((path) => path.length > 0)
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
 * Builds the top always-visible summary row of a plugin card (title, hints, options gear, switch).
 * @param {Document} documentObject DOM document factory.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {boolean} effectiveActive True when the plugin is currently active.
 * @param {{ allowExternalPlugins: boolean, onOpenPluginSettings: ((tabId: string) => void) | null, onTogglePluginEnabled: ((pluginId: string, enabled: boolean) => void) | null, settingsTabId: string | null }} cardOptions Card state and callbacks.
 * @returns {HTMLDivElement}
 */
function buildPluginSummaryRow(documentObject, plugin, effectiveActive, cardOptions) {
    const summary = documentObject.createElement("div");
    summary.className = "plugin-row-summary";

    const mainColumn = documentObject.createElement("div");
    mainColumn.className = "plugin-row-main";

    const titleLine = documentObject.createElement("div");
    titleLine.className = "plugin-row-title-line";
    titleLine.appendChild(createStyledSpan(documentObject, "plugin-row-title", plugin.name || plugin.id));

    const trustProfile = resolvePluginTrustProfile(plugin);
    if (plugin.required) {
        titleLine.appendChild(createStyledSpan(documentObject, "plugin-badge plugin-badge-required", "Required"));
    } else if (SUMMARY_HINT_LABELS.has(plugin.status)) {
        titleLine.appendChild(
            createStyledSpan(
                documentObject,
                STATUS_BADGE_CLASSES.get(plugin.status) ?? "plugin-badge plugin-badge-muted",
                SUMMARY_HINT_LABELS.get(plugin.status)
            )
        );
    } else if (hasPendingHostPermissions(plugin)) {
        titleLine.appendChild(
            createStyledSpan(documentObject, "plugin-badge plugin-badge-pending", "Pending host approval")
        );
    }
    if (
        plugin.origin === "external" &&
        trustProfile.executionModel === "isolated_iframe_context"
    ) {
        const sandboxBadge = createStyledSpan(
            documentObject,
            "plugin-badge plugin-badge-iframe-sandbox",
            "Sandboxed iframe"
        );
        sandboxBadge.setAttribute("data-role", "isolation-hint");
        titleLine.appendChild(sandboxBadge);
    }
    mainColumn.appendChild(titleLine);

    if (typeof plugin.description === "string" && plugin.description.length > 0) {
        const description = documentObject.createElement("p");
        description.className = "plugin-row-description";
        description.textContent = plugin.description;
        mainColumn.appendChild(description);
    }

    const controls = documentObject.createElement("div");
    controls.className = "plugin-row-controls";
    controls.setAttribute("data-no-expand", "true");

    if (
        effectiveActive &&
        typeof cardOptions.settingsTabId === "string" &&
        cardOptions.settingsTabId.length > 0 &&
        typeof cardOptions.onOpenPluginSettings === "function"
    ) {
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
    controls.appendChild(
        buildToggleSwitch(documentObject, {
            action: "toggle-plugin-enabled",
            ariaLabel: `${switchState.checked ? "Disable" : "Enable"} ${plugin.name || plugin.id}`,
            checked: switchState.checked,
            disabled: switchState.disabled,
            onToggle: (event) => {
                event.stopPropagation();
                if (!switchState.disabled) {
                    cardOptions.onTogglePluginEnabled?.(plugin.id, !switchState.checked);
                }
            },
            pluginId: plugin.id,
            title: switchState.title,
        })
    );
    summary.append(mainColumn, controls);
    return summary;
}

/**
 * Returns true when desktop host-permission controls should render for `plugin`.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {Array<string>} declaredHostPermissions Declared host permissions.
 * @param {{ allowExternalPlugins: boolean, onSetHostPermissions: unknown }} cardOptions Card state and callbacks.
 * @returns {boolean}
 */
function canManagePluginHostPermissions(plugin, declaredHostPermissions, cardOptions) {
    return (
        declaredHostPermissions.length > 0 &&
        typeof cardOptions.onSetHostPermissions === "function" &&
        (plugin.origin === "core" ||
            (cardOptions.allowExternalPlugins && plugin.status !== "disabled_by_external_policy"))
    );
}

/**
 * Collects currently checked host permission keys from live checkbox elements in sorted order.
 * @param {Map<string, HTMLInputElement>} checkboxByPermission Map from permission key to checkbox.
 * @returns {Array<string>}
 */
function collectCheckedPermissions(checkboxByPermission) {
    const selected = [];
    for (const [permission, checkbox] of checkboxByPermission) {
        if (checkbox.checked) {
            selected.push(permission);
        }
    }
    return selected.sort();
}

/**
 * Collects declared desktop host permissions (`system_fs:*`, `os:launch`) in canonical order.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {Array<string>}
 */
function collectDeclaredHostPermissions(plugin) {
    const permissions = Array.isArray(plugin.permissions) ? plugin.permissions : [];
    return permissions.filter((permission) => HOST_PERMISSION_LABELS.has(permission)).sort();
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
 * Creates a styled inline `<span>` element with text content.
 * @param {Document} documentObject DOM document factory.
 * @param {string} className CSS class string (omitted when empty).
 * @param {string} text Visible label text.
 * @returns {HTMLSpanElement}
 */
function createStyledSpan(documentObject, className, text) {
    const element = documentObject.createElement("span");
    if (className.length > 0) {
        element.className = className;
    }
    element.textContent = text;
    return element;
}

/**
 * Formats the display risk badge text (`Low`, `Medium`, `Medium (Sandboxed UI)`, `High (WASM)`, `High (Sandboxed UI + WASM)`, etc.).
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {{ executionModel: string }} trustProfile Resolved trust profile.
 * @returns {string}
 */
function formatRiskLabel(plugin, trustProfile) {
    if (typeof plugin.riskLabel === "string" && plugin.riskLabel.length > 0) {
        return plugin.riskLabel;
    }
    if (plugin.riskLevel === "high") {
        const hasWasm = Boolean(plugin.wasmDeclared) || formatWasmMode(plugin) !== "none";
        if (trustProfile.executionModel === "isolated_iframe_context" && hasWasm) {
            return "High (Sandboxed UI + WASM)";
        }
        return hasWasm ? "High (WASM)" : "High";
    }
    if (plugin.riskLevel === "medium") {
        return trustProfile.executionModel === "isolated_iframe_context"
            ? "Medium (Sandboxed UI)"
            : "Medium";
    }
    return "Low";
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
 * Computes the right-aligned toggle switch state and tooltip for one plugin row.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {boolean} allowExternalPlugins Current global external-plugin policy flag.
 * @returns {{ checked: boolean, disabled: boolean, title: string }}
 */
function resolvePluginSwitchState(plugin, allowExternalPlugins) {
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
    const checked = typeof plugin.enabled === "boolean" ? plugin.enabled : plugin.status !== "disabled";
    return {
        checked,
        disabled: false,
        title: checked ? `Disable ${plugin.name || plugin.id}` : `Enable ${plugin.name || plugin.id}`,
    };
}

/**
 * Enforces `system_fs:write` -> `system_fs:read` coupling directly on live permission checkboxes.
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
    }
}
