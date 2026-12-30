// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Plugin trust-profile classification, WASM mode formatting, host-permission summaries, and
 * origin/isolation/risk/status badge builders shared by the unified Plugins settings cards.
 */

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
export const HOST_PERMISSION_LABELS = new Map([
    ["clipboard:read", "Read Stratomicon and OS clipboard (clipboard:read)"],
    ["clipboard:write", "Write Stratomicon and OS clipboard (clipboard:write)"],
    ["os:launch", "Launch apps and terminal (os:launch)"],
    ["secrets:read", "Read plugin's own OS keyring secrets (secrets:read)"],
    ["secrets:write", "Store and delete plugin's own OS keyring secrets (secrets:write)"],
    ["system_devices:manage", "Mount, unmount, and eject removable devices (system_devices:manage)"],
    ["system_devices:read", "List and watch attached storage devices (system_devices:read)"],
    ["system_fs:read", "Read host filesystem (system_fs:read)"],
    ["system_fs:trash", "Move to and manage OS Trash (system_fs:trash)"],
    ["system_fs:write", "Modify host filesystem (system_fs:write)"],
]);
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
    ["disabled_by_dependency", "plugin-badge plugin-badge-muted"],
    ["disabled_by_external_policy", "plugin-badge plugin-badge-muted"],
    ["disabled_by_wasm", "plugin-badge plugin-badge-muted"],
    ["pending_wasm_approval", "plugin-badge plugin-badge-pending"],
]);
export const STATUS_LABELS = new Map([
    ["active", "Active"],
    ["active_without_wasm", "Active (WASM off)"],
    ["disabled", "Disabled"],
    ["disabled_by_dependency", "Disabled (Missing dependency)"],
    ["disabled_by_external_policy", "External plugins disabled"],
    ["disabled_by_wasm", "Disabled (WASM required)"],
    ["pending_wasm_approval", "Pending WASM approval"],
]);
const SUMMARY_HINT_LABELS = new Map([
    ["disabled_by_dependency", "Dependency required"],
    ["disabled_by_external_policy", "External off"],
    ["disabled_by_wasm", "WASM required"],
    ["pending_wasm_approval", "Pending WASM approval"],
]);
export const TRUST_REQUIREMENT_LABELS = new Map([
    ["built_in_trusted", "Built-in (Verified core)"],
    ["explicit_user_trust", "Explicit user trust required"],
    ["explicit_wasm_opt_in", "Explicit WASM approval required"],
    ["minimal_data_only", "Minimal (Data only)"],
]);
export const WASM_MODE_DESCRIPTIONS = new Map([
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
 * Appends compact status, host-approval, and iframe-sandbox badges onto a collapsed summary title line.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} titleLine Summary title container.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {{ executionModel: string }} trustProfile Resolved trust profile.
 */
export function appendSummaryStatusBadges(documentObject, titleLine, plugin, trustProfile) {
    if (plugin.devMode === true) {
        const devBadge = createStyledSpan(documentObject, "plugin-badge plugin-dev-badge", "DEV");
        devBadge.setAttribute("data-role", "plugin-dev-badge");
        devBadge.title =
            "Development mode: in-memory dev session trust survives live code reloads without modifying saved settings.";
        titleLine.appendChild(devBadge);
    }
    const summaryHintLabel = SUMMARY_HINT_LABELS.get(plugin.status);
    if (plugin.required) {
        titleLine.appendChild(createStyledSpan(documentObject, "plugin-badge plugin-badge-required", "Required"));
    } else if (summaryHintLabel !== undefined) {
        const badgeClass = STATUS_BADGE_CLASSES.get(plugin.status) ?? "plugin-badge plugin-badge-muted";
        titleLine.appendChild(createStyledSpan(documentObject, badgeClass, summaryHintLabel));
    } else if (hasPendingHostPermissions(plugin)) {
        titleLine.appendChild(createStyledSpan(documentObject, "plugin-badge plugin-badge-pending", "Pending host approval"));
    }
    if (plugin.origin === "external" && trustProfile.executionModel === "isolated_iframe_context") {
        const sandboxBadge = createStyledSpan(documentObject, "plugin-badge plugin-badge-iframe-sandbox", "Sandboxed iframe");
        sandboxBadge.setAttribute("data-role", "isolation-hint");
        titleLine.appendChild(sandboxBadge);
    }
}

/**
 * Builds the badges strip displayed at the top of an expanded plugin details section.
 * @param {Document} documentObject DOM document factory.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {"none" | "optional" | "required"} wasmModeKey Normalized WASM mode key.
 * @param {{ codeAuditability: string, executionModel: string, isolationLevel: string, trustRequirement: string }} trustProfile Resolved trust and isolation metadata.
 * @returns {HTMLDivElement}
 */
export function buildPluginBadgesRow(documentObject, plugin, wasmModeKey, trustProfile) {
    const badges = documentObject.createElement("div");
    badges.className = "plugin-badge-row";
    const isCore = plugin.origin === "core";
    badges.appendChild(
        createStyledSpan(
            documentObject,
            isCore ? "plugin-badge plugin-badge-core" : "plugin-badge plugin-badge-external",
            isCore ? "Core" : "External"
        )
    );
    if (plugin.required) {
        badges.appendChild(createStyledSpan(documentObject, "plugin-badge plugin-badge-required", "Required"));
    }
    if (plugin.devMode === true) {
        const devBadge = createStyledSpan(documentObject, "plugin-badge plugin-dev-badge", "DEV");
        devBadge.setAttribute("data-role", "plugin-dev-badge");
        devBadge.title =
            "Development mode: in-memory dev session trust survives live code reloads without modifying saved settings.";
        badges.appendChild(devBadge);
    }
    const isolationBadge = createStyledSpan(
        documentObject,
        ISOLATION_BADGE_CLASSES.get(trustProfile.isolationLevel) ?? "plugin-badge plugin-badge-status",
        ISOLATION_BADGE_LABELS.get(trustProfile.isolationLevel) ?? trustProfile.isolationLevel
    );
    isolationBadge.setAttribute("data-role", "isolation-badge");
    const wasmClass = wasmModeKey === "required" ? "plugin-badge plugin-badge-wasm" : "plugin-badge plugin-badge-status";
    badges.append(
        createStyledSpan(documentObject, RISK_BADGE_CLASSES.get(plugin.riskLevel) ?? "plugin-badge plugin-badge-risk-low", formatRiskLabel(plugin, trustProfile)),
        isolationBadge,
        createStyledSpan(documentObject, STATUS_BADGE_CLASSES.get(plugin.status) ?? "plugin-badge plugin-badge-status", STATUS_LABELS.get(plugin.status) ?? plugin.status),
        createStyledSpan(documentObject, wasmClass, WASM_MODE_LABELS.get(wasmModeKey) ?? "WASM: None")
    );
    return badges;
}

/**
 * Builds an informative dev-mode notice explaining that in-memory dev session trust survives
 * live code reloads without modifying saved settings. Returns `null` when `plugin.devMode` is false.
 * @param {Document} documentObject DOM document factory.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {HTMLParagraphElement | null}
 */
export function buildPluginDevModeNotice(documentObject, plugin) {
    if (plugin.devMode !== true) {
        return null;
    }
    const notice = documentObject.createElement("p");
    notice.className = "plugin-trust-notice plugin-trust-notice-warn";
    notice.setAttribute("data-role", "plugin-dev-notice");
    notice.textContent =
        plugin.devTrustActive === true
            ? "Development mode: dev session trust is active in memory only and survives live code reloads without modifying saved settings."
            : "Development mode: dev session trust is in-memory only and survives live code reloads without modifying saved settings.";
    return notice;
}

/**
 * Builds an honest runtime execution and isolation notice banner for the expanded plugin card.
 * @param {Document} documentObject DOM document factory.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {{ codeAuditability: string, executionModel: string, isolationLevel: string, trustRequirement: string }} trustProfile Resolved trust and isolation metadata.
 * @returns {HTMLParagraphElement}
 */
export function buildPluginTrustNotice(documentObject, plugin, trustProfile) {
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
 * Collects declared host-privileged permissions (`clipboard:*`, `system_fs:*`, `os:launch`) in canonical order.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {Array<string>}
 */
export function collectDeclaredHostPermissions(plugin) {
    const permissions = Array.isArray(plugin.permissions) ? plugin.permissions : [];
    return permissions.filter((permission) => HOST_PERMISSION_LABELS.has(permission)).sort();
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
        for (const extension of handler.extensions ?? []) {
            if (!seen.has(extension)) {
                seen.add(extension);
                collected.push(extension);
            }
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
export function createStyledSpan(documentObject, className, text) {
    const element = documentObject.createElement("span");
    if (className.length > 0) {
        element.className = className;
    }
    element.textContent = text;
    return element;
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
 * Returns true when a plugin is effectively active in the current session.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {boolean}
 */
export function isPluginEffectiveActive(plugin) {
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
 * Returns true when an active external plugin declares host-privileged permissions that are not all approved.
 * Core plugins hold all declared permissions permanently and never enter a pending-approval state.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {boolean}
 */
function hasPendingHostPermissions(plugin) {
    if (plugin.origin === "core") {
        return false;
    }
    const declared = collectDeclaredHostPermissions(plugin);
    if (declared.length === 0 || !isPluginEffectiveActive(plugin)) {
        return false;
    }
    const approved = new Set(
        Array.isArray(plugin.approvedHostPermissions) ? plugin.approvedHostPermissions : []
    );
    return declared.some((permission) => !approved.has(permission));
}
