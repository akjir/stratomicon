// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Wire DTO normalizers for `config.nom` snapshots, plugin descriptors (`STRAT-PLUGIN 0.4.0`),
 * declarative UI slots, and per-vault shell/plugin workspace state snapshots.
 */

import {
    TransportError,
    requireArray,
    requirePlainObject,
    requireRecord,
} from "./errors.js";

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HOST_PRIVILEGED_PERMISSIONS = new Set([
    "clipboard:read",
    "clipboard:write",
    "os:launch",
    "secrets:read",
    "secrets:write",
    "system_devices:manage",
    "system_devices:read",
    "system_fs:read",
    "system_fs:trash",
    "system_fs:write",
]);
const VALID_CODE_AUDITABILITIES = new Set([
    "declarative_data",
    "inspectable_script",
    "mixed_script_and_opaque_wasm",
    "opaque_binary",
]);
const VALID_EXECUTION_MODELS = new Set([
    "core_integrated",
    "declarative_only",
    "isolated_iframe_context",
    "wasm_sandbox",
]);
const VALID_ISOLATION_LEVELS = new Set([
    "data_model_only",
    "iframe_sandbox",
    "none",
    "wasm_sandbox",
]);
const VALID_TRUST_REQUIREMENTS = new Set([
    "built_in_trusted",
    "explicit_user_trust",
    "explicit_wasm_opt_in",
    "minimal_data_only",
]);

/**
 * Validates a `config.nom` snapshot payload returned by any backend transport.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ConfigSnapshot}
 */
export function normalizeConfigSnapshot(payload, transportKind) {
    const message = "Backend returned an invalid configuration payload.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidObjects =
        typeof record.modules === "object" &&
        record.modules !== null &&
        !Array.isArray(record.modules) &&
        typeof record.plugins === "object" &&
        record.plugins !== null &&
        !Array.isArray(record.plugins) &&
        typeof record.rawNom === "string";
    const hasValidPath =
        record.configPath === null ||
        record.configPath === undefined ||
        typeof record.configPath === "string";
    if (!hasValidObjects || !hasValidPath) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        configPath: /** @type {string | null} */ (record.configPath ?? null),
        modules: /** @type {Record<string, Record<string, ConfigValue>>} */ (record.modules),
        plugins: /** @type {Record<string, Record<string, ConfigValue>>} */ (record.plugins),
        rawNom: /** @type {string} */ (record.rawNom),
    };
}

/**
 * Validates one plugin descriptor returned by `listPlugins` or `setPluginWasmApproval`.
 * @param {unknown} payload Raw deserialized descriptor.
 * @param {string} transportKind Origin transport identifier.
 * @returns {PluginDescriptor}
 */
export function normalizePluginDescriptor(payload, transportKind) {
    const message = "Backend returned an invalid plugin descriptor.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.id === "string" &&
        typeof record.name === "string" &&
        typeof record.origin === "string" &&
        typeof record.riskLevel === "string" &&
        typeof record.status === "string";
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const wasmMode = resolveNormalizedWasmMode(record);
    const enabled =
        typeof record.enabled === "boolean" ? record.enabled : record.status !== "disabled";
    const active = resolveNormalizedPluginActive(record, enabled, wasmMode);
    const wasmApproved =
        typeof record.wasmApproved === "boolean"
            ? record.wasmApproved
            : Boolean(record.wasmDeclared) &&
              (record.origin === "core" || Boolean(record.wasmEnabled));
    const trustProfile = resolveNormalizedPluginTrustProfile(record, wasmMode);
    return /** @type {PluginDescriptor} */ ({
        ...record,
        active,
        approvedHostPermissions: Array.isArray(record.approvedHostPermissions)
            ? record.approvedHostPermissions.filter((entry) => typeof entry === "string")
            : [],
        blockHandlers: Array.isArray(record.blockHandlers) ? record.blockHandlers : [],
        codeAuditability: trustProfile.codeAuditability,
        configModules: Array.isArray(record.configModules)
            ? record.configModules.filter((entry) => typeof entry === "string")
            : [],
        configSections: Array.isArray(record.configSections)
            ? record.configSections
                  .filter((entry) => entry && typeof entry === "object" && typeof entry.section === "string")
                  .map((entry) => ({
                      autoForm: Boolean(entry.autoForm),
                      description:
                          typeof entry.description === "string" ? entry.description : null,
                      section: String(entry.section),
                      settingsOrder:
                          typeof entry.settingsOrder === "number" &&
                          Number.isFinite(entry.settingsOrder)
                              ? entry.settingsOrder
                              : null,
                      settingsTitle:
                          typeof entry.settingsTitle === "string" ? entry.settingsTitle : null,
                      tierPolicy:
                          typeof entry.tierPolicy === "string" ? entry.tierPolicy : "portable",
                  }))
            : [],
        declarativeViewDiagnostics: Array.isArray(record.declarativeViewDiagnostics)
            ? record.declarativeViewDiagnostics
            : [],
        declarativeViews: Array.isArray(record.declarativeViews) ? record.declarativeViews : [],
        devMode: Boolean(record.devMode),
        devTrustActive: Boolean(record.devTrustActive),
        enabled,
        entityHandlers: Array.isArray(record.entityHandlers) ? record.entityHandlers : [],
        executionModel: trustProfile.executionModel,
        hostPermissionsDeclared: Array.isArray(record.hostPermissionsDeclared)
            ? record.hostPermissionsDeclared.filter((entry) => typeof entry === "string")
            : [],
        id: String(record.id),
        isolationLevel: trustProfile.isolationLevel,
        linkHandlers: Array.isArray(record.linkHandlers)
            ? record.linkHandlers.map((handler) => normalizeLinkHandlerSpec(handler)).filter(Boolean)
            : [],
        missingDependencies: Array.isArray(record.missingDependencies)
            ? record.missingDependencies.filter((entry) => typeof entry === "string")
            : [],
        name: String(record.name),
        origin: String(record.origin),
        required: Boolean(record.required),
        requires: Array.isArray(record.requires)
            ? record.requires.filter((entry) => typeof entry === "string")
            : [],
        riskLevel: String(record.riskLevel),
        status: String(record.status),
        thumbnailProviders: Array.isArray(record.thumbnailProviders)
            ? record.thumbnailProviders
            : [],
        trustRequirement: trustProfile.trustRequirement,
        uiSlots: Array.isArray(record.uiSlots)
            ? record.uiSlots.map((slot) => normalizeUiSlotSpec(slot)).filter(Boolean)
            : [],
        vaultSeeds: Array.isArray(record.vaultSeeds) ? record.vaultSeeds : [],
        views: Array.isArray(record.views) ? record.views : [],
        wasmApproved,
        wasmMode,
    });
}

/**
 * Validates an array of plugin descriptors.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<PluginDescriptor>}
 */
export function normalizePluginList(payload, transportKind) {
    const entries = requireArray(payload, "Backend returned an invalid plugin list.", transportKind);
    return entries.map((entry) => normalizePluginDescriptor(entry, transportKind));
}

/**
 * Validates one optional versioned Shell or plugin workspace state entry returned by backend transports.
 * @param {unknown} payload Raw deserialized entry or `null`/`undefined`.
 * @param {string} transportKind Origin transport identifier.
 * @returns {WorkspaceStateEntry | null}
 */
export function normalizeWorkspaceStateEntry(payload, transportKind) {
    if (payload === null || payload === undefined) {
        return null;
    }
    const message = "Backend returned an invalid workspace state entry.";
    const record = requirePlainObject(payload, message, transportKind);
    if (
        !Number.isInteger(record.version) ||
        /** @type {number} */ (record.version) < 1 ||
        !Object.hasOwn(record, "data") ||
        (record.updatedUtc !== undefined &&
            record.updatedUtc !== null &&
            typeof record.updatedUtc !== "string")
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        data: record.data,
        updatedUtc: /** @type {string | null} */ (record.updatedUtc ?? null),
        version: /** @type {number} */ (record.version),
    };
}

/**
 * Validates the device-local custom radial context menus snapshot returned by
 * `getContextMenus`, `saveContextMenus`, and `resetContextMenus`.
 * @param {unknown} payload Raw deserialized snapshot payload.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ContextMenusSnapshot}
 */
export function normalizeContextMenusSnapshot(payload, transportKind) {
    const message = "Backend returned an invalid context menus snapshot.";
    const record = requirePlainObject(payload, message, transportKind);
    const updatedUtc =
        record.updatedUtc === null || record.updatedUtc === undefined
            ? null
            : typeof record.updatedUtc === "string"
              ? record.updatedUtc
              : null;
    if (record.config === null || record.config === undefined) {
        return { config: null, updatedUtc };
    }
    const rawConfig = requirePlainObject(record.config, message, transportKind);
    const version = Number(rawConfig.version);
    if (!Number.isSafeInteger(version) || version !== 1) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const rawProfiles = requirePlainObject(rawConfig.profiles ?? {}, message, transportKind);
    /** @type {Record<string, ContextMenuProfile>} */
    const profiles = Object.create(null);
    for (const [profileKey, rawProfile] of Object.entries(rawProfiles)) {
        if (FORBIDDEN_OBJECT_KEYS.has(profileKey)) {
            continue;
        }
        const profileObj = requirePlainObject(rawProfile, message, transportKind);
        const rawItems = Array.isArray(profileObj.items) ? profileObj.items : [];
        profiles[profileKey] = {
            items: normalizeContextMenuNodeList(rawItems, 1, transportKind, message),
        };
    }
    return {
        config: { profiles, version },
        updatedUtc,
    };
}

/**
 * Normalizes a nested list of custom radial context menu nodes up to depth 4.
 * @param {Array<unknown>} rawItems Raw item array.
 * @param {number} depth Current nesting depth (`1..=4`).
 * @param {string} transportKind Origin transport identifier.
 * @param {string} message Error message on malformed payloads.
 * @returns {Array<ContextMenuNode>}
 */
function normalizeContextMenuNodeList(rawItems, depth, transportKind, message) {
    if (depth > 4) {
        return [];
    }
    /** @type {Array<ContextMenuNode>} */
    const normalized = [];
    for (const entry of rawItems.slice(0, 8)) {
        const nodeObj = requirePlainObject(entry, message, transportKind);
        const id = typeof nodeObj.id === "string" ? nodeObj.id : "";
        const kind = nodeObj.kind;
        if (
            id.length === 0 ||
            (kind !== "action" && kind !== "context_slot" && kind !== "submenu")
        ) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        const angle =
            typeof nodeObj.angle === "number" &&
            Number.isInteger(nodeObj.angle) &&
            nodeObj.angle >= 0 &&
            nodeObj.angle <= 359
                ? nodeObj.angle
                : undefined;
        const children =
            kind === "submenu" && Array.isArray(nodeObj.children)
                ? normalizeContextMenuNodeList(nodeObj.children, depth + 1, transportKind, message)
                : [];
        /** @type {ContextMenuNode} */
        const item = { id, kind };
        if (typeof nodeObj.actionId === "string" && nodeObj.actionId.length > 0) {
            item.actionId = nodeObj.actionId;
        }
        if (angle !== undefined) {
            item.angle = angle;
        }
        if (children.length > 0) {
            item.children = children;
        }
        if (typeof nodeObj.icon === "string" && nodeObj.icon.length > 0) {
            item.icon = nodeObj.icon;
        }
        if (typeof nodeObj.label === "string" && nodeObj.label.length > 0) {
            item.label = nodeObj.label;
        }
        if (typeof nodeObj.shortLabel === "string" && nodeObj.shortLabel.length > 0) {
            item.shortLabel = nodeObj.shortLabel;
        }
        normalized.push(item);
    }
    return normalized;
}

/**
 * Validates a boolean mutation acknowledgment returned by workspace state save/clear endpoints.
 * @param {unknown} payload Raw deserialized mutation payload.
 * @param {string} transportKind Origin transport identifier.
 * @returns {WorkspaceStateMutation}
 */
export function normalizeWorkspaceStateMutation(payload, transportKind) {
    const message = "Backend returned an invalid workspace state mutation response.";
    const record = requirePlainObject(payload, message, transportKind);
    if (typeof record.saved !== "boolean") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return { saved: record.saved };
}

/**
 * Validates the active vault's complete workspace state snapshot returned by `getWorkspaceState`.
 * @param {unknown} payload Raw deserialized snapshot payload.
 * @param {string} transportKind Origin transport identifier.
 * @returns {WorkspaceStateSnapshot}
 */
export function normalizeWorkspaceStateSnapshot(payload, transportKind) {
    const message = "Backend returned an invalid workspace state snapshot.";
    const record = requirePlainObject(payload, message, transportKind);
    const hasValidMeta =
        typeof record.enabled === "boolean" &&
        Number.isFinite(record.vaultEpoch) &&
        (record.vaultId === null ||
            record.vaultId === undefined ||
            typeof record.vaultId === "string") &&
        typeof record.plugins === "object" &&
        record.plugins !== null &&
        !Array.isArray(record.plugins);
    if (!hasValidMeta) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    /** @type {Record<string, WorkspaceStateEntry>} */
    const plugins = Object.create(null);
    for (const [pluginId, rawEntry] of Object.entries(
        /** @type {Record<string, unknown>} */ (record.plugins)
    )) {
        if (FORBIDDEN_OBJECT_KEYS.has(pluginId)) {
            continue;
        }
        const normalizedEntry = normalizeWorkspaceStateEntry(rawEntry, transportKind);
        if (normalizedEntry !== null) {
            plugins[pluginId] = normalizedEntry;
        }
    }
    return {
        enabled: /** @type {boolean} */ (record.enabled),
        plugins,
        shell: normalizeWorkspaceStateEntry(record.shell, transportKind),
        vaultEpoch: /** @type {number} */ (record.vaultEpoch),
        vaultId: /** @type {string | null} */ (record.vaultId ?? null),
    };
}

/**
 * Normalizes one declarative `link_handler` descriptor from a plugin manifest.
 * @param {unknown} rawHandler Raw link handler payload.
 * @returns {LinkHandlerSpec | null}
 */
function normalizeLinkHandlerSpec(rawHandler) {
    if (!rawHandler || typeof rawHandler !== "object" || Array.isArray(rawHandler)) {
        return null;
    }
    const handler = /** @type {Record<string, unknown>} */ (rawHandler);
    const windowSlot = typeof handler.windowSlot === "string" ? handler.windowSlot.trim() : "";
    const targets = Array.isArray(handler.targets)
        ? handler.targets.filter((entry) => entry === "url" || entry === "local_path")
        : [];
    if (windowSlot.length === 0 || targets.length === 0) {
        return null;
    }
    return {
        priority:
            typeof handler.priority === "number" && Number.isFinite(handler.priority)
                ? handler.priority
                : 100,
        targets: /** @type {Array<LinkTargetKind>} */ (targets),
        windowSlot,
    };
}

/**
 * Normalizes one `STRAT-PLUGIN 0.4.0` declarative `ui_slot` descriptor.
 * @param {unknown} rawSlot Raw slot payload.
 * @returns {(Omit<UiSlotSpec, "placement" | "windowMode"> & { placement: "bottom" | "none" | "top" | null, windowMode: TileWindowMode | null }) | null}
 */
function normalizeUiSlotSpec(rawSlot) {
    if (!rawSlot || typeof rawSlot !== "object" || Array.isArray(rawSlot)) {
        return null;
    }
    const slot = /** @type {Record<string, unknown>} */ (rawSlot);
    if (typeof slot.id !== "string" || typeof slot.region !== "string") {
        return null;
    }
    const placement =
        slot.placement === "bottom" || slot.placement === "none" || slot.placement === "top"
            ? slot.placement
            : slot.region === "window" || slot.region === "ribbon_action"
              ? "top"
              : null;
    const windowMode =
        slot.windowMode === "single" || slot.windowMode === "multi"
            ? slot.windowMode
            : slot.region === "window"
              ? "multi"
              : null;
    return {
        capabilities: Array.isArray(slot.capabilities)
            ? slot.capabilities.filter((entry) => typeof entry === "string")
            : [],
        default: Boolean(slot.default),
        entry:
            typeof slot.entry === "string" && slot.entry.trim().length > 0
                ? slot.entry.trim()
                : null,
        icon: typeof slot.icon === "string" && slot.icon.length > 0 ? slot.icon : null,
        id: slot.id,
        minHeight:
            typeof slot.minHeight === "number" && Number.isFinite(slot.minHeight)
                ? slot.minHeight
                : null,
        minWidth:
            typeof slot.minWidth === "number" && Number.isFinite(slot.minWidth)
                ? slot.minWidth
                : null,
        order: typeof slot.order === "number" && Number.isFinite(slot.order) ? slot.order : 100,
        placement,
        region: slot.region,
        styles:
            typeof slot.styles === "string" && slot.styles.trim().length > 0
                ? slot.styles.trim()
                : null,
        tagName: typeof slot.tagName === "string" && slot.tagName.length > 0 ? slot.tagName : null,
        title: typeof slot.title === "string" && slot.title.length > 0 ? slot.title : slot.id,
        windowMode,
    };
}

/**
 * Computes the normalized `active` boolean for a plugin descriptor.
 * @param {Record<string, unknown>} record Raw descriptor record.
 * @param {boolean} enabled Effective plugin enablement state.
 * @param {string} wasmMode Normalized WASM execution mode.
 * @returns {boolean}
 */
function resolveNormalizedPluginActive(record, enabled, wasmMode) {
    if (typeof record.active === "boolean") {
        return record.active;
    }
    return (
        enabled &&
        record.status !== "disabled" &&
        record.status !== "disabled_by_dependency" &&
        record.status !== "disabled_by_external_policy" &&
        record.status !== "disabled_by_wasm" &&
        !(record.status === "pending_wasm_approval" && wasmMode === "required")
    );
}

/**
 * Resolves normalized execution model, technical isolation, code auditability, and trust
 * requirement fields for a plugin descriptor with deterministic fallbacks for partial fixtures.
 * @param {Record<string, unknown>} record Raw descriptor record.
 * @param {string} wasmMode Normalized WASM execution mode.
 * @returns {{ codeAuditability: string, executionModel: string, isolationLevel: string, trustRequirement: string }}
 */
function resolveNormalizedPluginTrustProfile(record, wasmMode) {
    const hasUiScript = Boolean(
        record.ui ||
            (Array.isArray(record.uiSlots) && record.uiSlots.length > 0) ||
            (Array.isArray(record.entityHandlers) && record.entityHandlers.length > 0) ||
            (Array.isArray(record.blockHandlers) && record.blockHandlers.length > 0) ||
            (Array.isArray(record.linkHandlers) && record.linkHandlers.length > 0)
    );
    const hasWasm = Boolean(record.wasmDeclared) || wasmMode !== "none";
    const hasHostAccess =
        Array.isArray(record.permissions) &&
        record.permissions.some(
            (permission) =>
                typeof permission === "string" && HOST_PRIVILEGED_PERMISSIONS.has(permission)
        );
    const isCore = record.origin === "core";

    const executionModel =
        typeof record.executionModel === "string" &&
        VALID_EXECUTION_MODELS.has(record.executionModel)
            ? record.executionModel
            : isCore
              ? "core_integrated"
              : hasUiScript
                ? "isolated_iframe_context"
                : hasWasm
                  ? "wasm_sandbox"
                  : "declarative_only";

    const isolationLevel =
        typeof record.isolationLevel === "string" &&
        VALID_ISOLATION_LEVELS.has(record.isolationLevel)
            ? record.isolationLevel
            : executionModel === "core_integrated"
              ? "none"
              : executionModel === "declarative_only"
                ? "data_model_only"
                : executionModel === "wasm_sandbox"
                  ? "wasm_sandbox"
                  : "iframe_sandbox";

    const codeAuditability =
        typeof record.codeAuditability === "string" &&
        VALID_CODE_AUDITABILITIES.has(record.codeAuditability)
            ? record.codeAuditability
            : hasUiScript && hasWasm
              ? "mixed_script_and_opaque_wasm"
              : hasWasm
                ? "opaque_binary"
                : hasUiScript
                  ? "inspectable_script"
                  : "declarative_data";

    const trustRequirement =
        typeof record.trustRequirement === "string" &&
        VALID_TRUST_REQUIREMENTS.has(record.trustRequirement)
            ? record.trustRequirement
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
 * Resolves the normalized `wasmMode` token for a plugin descriptor.
 * @param {Record<string, unknown>} record Raw descriptor record.
 * @returns {string}
 */
function resolveNormalizedWasmMode(record) {
    if (
        record.wasmMode === "optional" ||
        record.wasmMode === "required" ||
        record.wasmMode === "none"
    ) {
        return record.wasmMode;
    }
    return record.wasmDeclared ? "optional" : "none";
}
