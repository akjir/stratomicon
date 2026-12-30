// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Capability-scoped, host-bound `context.secrets` API factory enforcing active plugin state,
 * declared and hash-pinned `secrets:read` / `secrets:write` approvals, strict key/value bounds,
 * and immutable per-plugin caller identity so plugins can only access their own secrets.
 */

import { TransportError } from "../transport/errors.js";
import { isPluginActive } from "./helpers.js";

const FORBIDDEN_SECRET_VALUE_PATTERN = /[\u0000\r\n]/;
const MAX_PLUGIN_SECRET_KEY_BYTES = 64;
const MAX_PLUGIN_SECRET_VALUE_BYTES = 4_096;
const TEXT_ENCODER = new TextEncoder();
const VALID_PLUGIN_SECRET_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VALID_PLUGIN_SECRET_SCOPES = new Set(["device", "vault"]);

/**
 * Builds the frozen per-plugin `context.secrets` capability API bound immutably to `plugin.id`.
 *
 * Host callers never trust any `pluginId` argument from plugin code; every call routes strictly
 * with the bound `plugin.id` and verifies live active state plus declared and approved
 * `secrets:read` / `secrets:write` host permissions before invoking Tauri IPC.
 * @param {StratomiconTransport | Record<string, any> | null | undefined} rawTransport Underlying host transport adapter.
 * @param {PluginDescriptor | { active?: boolean, approvedHostPermissions?: Array<string>, enabled?: boolean, id: string, origin?: string, permissions?: Array<string>, status?: string }} plugin Initial plugin descriptor.
 * @param {(() => (PluginDescriptor | null | undefined)) | null} [getLiveDescriptor] Optional live descriptor resolver reflecting revocations.
 * @returns {Readonly<PluginSecretsApi>}
 */
export function createScopedPluginSecretsApi(rawTransport, plugin, getLiveDescriptor = null) {
    const pluginId = String(plugin?.id ?? "");
    const transportKind = rawTransport?.kind ?? "plugin";

    const resolveLivePlugin = () => {
        if (typeof getLiveDescriptor === "function") {
            return getLiveDescriptor() ?? plugin;
        }
        return plugin;
    };

    const requireSecretPermission = (requiredPermissions, operationName) => {
        const live = resolveLivePlugin();
        if (!live || !isPluginActive(/** @type {PluginDescriptor} */ (live))) {
            throw new TransportError(
                "plugin_disabled",
                `Plugin ${pluginId} is not active and cannot call ${operationName}.`,
                transportKind
            );
        }
        const declared = Array.isArray(live.permissions) ? live.permissions : [];
        const approved = Array.isArray(live.approvedHostPermissions)
            ? live.approvedHostPermissions
            : [];
        const isCore = live.origin === "core";
        const hasDeclared = requiredPermissions.some((permission) => declared.includes(permission));
        if (!hasDeclared) {
            throw new TransportError(
                "permission_denied",
                `Plugin ${pluginId} does not declare ${requiredPermissions.join(" or ")} for ${operationName}.`,
                transportKind
            );
        }
        if (!isCore) {
            const hasApproved = requiredPermissions.some(
                (permission) => declared.includes(permission) && approved.includes(permission)
            );
            if (!hasApproved) {
                throw new TransportError(
                    "host_permission_approval_required",
                    `Plugin ${pluginId} requires explicit user approval for ${requiredPermissions.join(" or ")} to call ${operationName}.`,
                    transportKind
                );
            }
        }
    };

    const requireTransportMethod = (methodName) => {
        const method = /** @type {Record<string, any> | null | undefined} */ (rawTransport)?.[
            methodName
        ];
        if (typeof method !== "function") {
            throw new TransportError(
                "transport_unavailable",
                `Plugin secret storage (${methodName}) is only available in the Stratomicon desktop and mobile app.`,
                transportKind
            );
        }
        return method;
    };

    /** @type {PluginSecretsApi} */
    const api = {
        async delete(key, options = null) {
            requireSecretPermission(["secrets:write"], "secrets.delete");
            const safeKey = assertValidPluginSecretKey(key, transportKind);
            const scope = normalizePluginSecretScope(options, transportKind);
            const invoke = requireTransportMethod("pluginDeleteSecret");
            return Boolean(await invoke(pluginId, safeKey, scope));
        },
        async get(key, options = null) {
            requireSecretPermission(["secrets:read"], "secrets.get");
            const safeKey = assertValidPluginSecretKey(key, transportKind);
            const scope = normalizePluginSecretScope(options, transportKind);
            const invoke = requireTransportMethod("pluginGetSecret");
            const value = await invoke(pluginId, safeKey, scope);
            return typeof value === "string" ? value : null;
        },
        async getStorageStatus(options = null) {
            requireSecretPermission(["secrets:read", "secrets:write"], "secrets.getStorageStatus");
            const scope = normalizePluginSecretScope(options, transportKind);
            const invoke = requireTransportMethod("pluginSecretStorageStatus");
            return invoke(pluginId, scope);
        },
        async has(key, options = null) {
            requireSecretPermission(["secrets:read"], "secrets.has");
            const safeKey = assertValidPluginSecretKey(key, transportKind);
            const scope = normalizePluginSecretScope(options, transportKind);
            const invoke = requireTransportMethod("pluginHasSecret");
            return Boolean(await invoke(pluginId, safeKey, scope));
        },
        async set(key, value, options = null) {
            requireSecretPermission(["secrets:write"], "secrets.set");
            const safeKey = assertValidPluginSecretKey(key, transportKind);
            const safeValue = assertValidPluginSecretValue(value, transportKind);
            const scope = normalizePluginSecretScope(options, transportKind);
            const invoke = requireTransportMethod("pluginSetSecret");
            return invoke(pluginId, safeKey, safeValue, scope);
        },
    };
    return Object.freeze(api);
}

/**
 * Validates one plugin secret key (`1..=64` ASCII `[a-z0-9][a-z0-9._-]*`, zero `..`, `:`, `/`).
 * @param {unknown} rawKey Candidate secret key.
 * @param {string} transportKind Transport identifier for structured errors.
 * @returns {string}
 */
export function assertValidPluginSecretKey(rawKey, transportKind = "plugin") {
    if (
        typeof rawKey !== "string" ||
        rawKey.length === 0 ||
        rawKey.length > MAX_PLUGIN_SECRET_KEY_BYTES ||
        rawKey.includes("..") ||
        !VALID_PLUGIN_SECRET_KEY_PATTERN.test(rawKey)
    ) {
        throw new TransportError(
            "plugin_secret_invalid_input",
            "Plugin secret key must be 1 to 64 lowercase ASCII characters ([a-z0-9._-], no '..').",
            transportKind
        );
    }
    return rawKey;
}

/**
 * Validates one plugin secret value (`1..=4096` UTF-8 bytes, zero NUL/CR/LF bytes).
 * @param {unknown} rawValue Candidate secret value.
 * @param {string} transportKind Transport identifier for structured errors.
 * @returns {string}
 */
export function assertValidPluginSecretValue(rawValue, transportKind = "plugin") {
    if (typeof rawValue !== "string" || rawValue.length === 0) {
        throw new TransportError(
            "plugin_secret_invalid_input",
            "Plugin secret value must be a non-empty string.",
            transportKind
        );
    }
    if (FORBIDDEN_SECRET_VALUE_PATTERN.test(rawValue)) {
        throw new TransportError(
            "plugin_secret_invalid_input",
            "Plugin secret value must not contain NUL, CR, or LF bytes.",
            transportKind
        );
    }
    const byteLength = TEXT_ENCODER.encode(rawValue).length;
    if (byteLength > MAX_PLUGIN_SECRET_VALUE_BYTES) {
        throw new TransportError(
            "plugin_secret_invalid_input",
            `Plugin secret value exceeds ${MAX_PLUGIN_SECRET_VALUE_BYTES} bytes.`,
            transportKind
        );
    }
    return rawValue;
}

/**
 * Extracts and validates the optional plugin secret scope (`"vault"` default or `"device"`).
 * @param {unknown} options Optional `{ scope?: "device" | "vault" }` or bare scope string.
 * @param {string} transportKind Transport identifier for structured errors.
 * @returns {"device" | "vault"}
 */
export function normalizePluginSecretScope(options, transportKind = "plugin") {
    if (options === null || options === undefined) {
        return "vault";
    }
    const rawScope =
        typeof options === "string"
            ? options
            : typeof options === "object" && !Array.isArray(options)
              ? /** @type {Record<string, unknown>} */ (options).scope
              : undefined;
    if (rawScope === undefined || rawScope === null) {
        return "vault";
    }
    if (typeof rawScope === "string" && VALID_PLUGIN_SECRET_SCOPES.has(rawScope)) {
        return /** @type {"device" | "vault"} */ (rawScope);
    }
    throw new TransportError(
        "plugin_secret_invalid_input",
        'Plugin secret scope must be "vault" or "device".',
        transportKind
    );
}
