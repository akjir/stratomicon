// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Capability-scoped `context.secrets` security, permission-approval, validation, and sandboxed
 * iframe `pluginId`-spoofing isolation tests.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { createScopedPluginSecretsApi } from "../../frontend/plugin-host/sandbox_secrets.js";
import { createMockDocumentFromIndexHtml } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

function createInMemorySecretTransportOverrides(recordLog) {
    const store = new Map();
    const compositeKey = (pluginId, scope, key) => `${pluginId}\0${scope ?? "vault"}\0${key}`;

    return {
        async pluginDeleteSecret(pluginId, key, scope) {
            recordLog.push({ key, op: "delete", pluginId, scope: scope ?? "vault" });
            return store.delete(compositeKey(pluginId, scope, key));
        },
        async pluginGetSecret(pluginId, key, scope) {
            recordLog.push({ key, op: "get", pluginId, scope: scope ?? "vault" });
            return store.has(compositeKey(pluginId, scope, key))
                ? store.get(compositeKey(pluginId, scope, key))
                : null;
        },
        async pluginHasSecret(pluginId, key, scope) {
            recordLog.push({ key, op: "has", pluginId, scope: scope ?? "vault" });
            return store.has(compositeKey(pluginId, scope, key));
        },
        async pluginSecretStorageStatus(pluginId, scope) {
            recordLog.push({ key: null, op: "status", pluginId, scope: scope ?? "vault" });
            return {
                backend: "os_keyring",
                fallbackActive: false,
                fallbackReason: null,
                persistent: true,
            };
        },
        async pluginSetSecret(pluginId, key, value, scope) {
            recordLog.push({ key, op: "set", pluginId, scope: scope ?? "vault" });
            store.set(compositeKey(pluginId, scope, key), value);
            return {
                backend: "os_keyring",
                fallbackActive: false,
                fallbackReason: null,
                persistent: true,
            };
        },
    };
}

test("createScopedPluginSecretsApi enforces permissions, live revocation, input bounds, and Tauri-only availability", async () => {
    const calls = [];
    const transport = {
        kind: "tauri",
        ...createInMemorySecretTransportOverrides(calls),
    };

    let liveDescriptor = {
        active: true,
        approvedHostPermissions: ["secrets:read", "secrets:write"],
        enabled: true,
        id: "ext-alpha",
        origin: "external",
        permissions: ["secrets:read", "secrets:write"],
        status: "active",
    };

    const api = createScopedPluginSecretsApi(transport, liveDescriptor, () => liveDescriptor);
    assert.equal(Object.isFrozen(api), true, "context.secrets must be frozen");

    const setStatus = await api.set("api_token", "alpha-token-123");
    assert.equal(setStatus.backend, "os_keyring");
    assert.equal(setStatus.persistent, true);
    assert.equal(await api.has("api_token"), true);
    assert.equal(await api.get("api_token"), "alpha-token-123");

    await api.set("device_key", "device-secret", { scope: "device" });
    assert.equal(await api.get("device_key", "device"), "device-secret");
    assert.equal(await api.get("device_key", "vault"), null);

    const status = await api.getStorageStatus({ scope: "device" });
    assert.equal(status.fallbackActive, false);

    // Adversarial keys, values, and scopes must fail locally before hitting host transport.
    const callCountBeforeInvalid = calls.length;
    for (const badKey of ["", "../victim", "ext-beta:token", "UPPER", "a".repeat(65), "a b", "a/b"]) {
        await assert.rejects(
            () => api.set(badKey, "value"),
            (error) => error?.code === "plugin_secret_invalid_input",
            `invalid key ${JSON.stringify(badKey)} must be rejected`
        );
    }
    for (const badValue of ["", "line1\nline2", "has\rcr", "has\0nul", "x".repeat(4097)]) {
        await assert.rejects(
            () => api.set("valid_key", badValue),
            (error) => error?.code === "plugin_secret_invalid_input",
            "invalid secret value must be rejected"
        );
    }
    await assert.rejects(
        () => api.get("api_token", /** @type {any} */ ({ scope: "global" })),
        (error) => error?.code === "plugin_secret_invalid_input",
        "unsupported scope must be rejected"
    );
    assert.equal(
        calls.length,
        callCountBeforeInvalid,
        "invalid inputs must never reach the host transport"
    );

    // Live permission revocation blocks subsequent calls immediately.
    liveDescriptor = { ...liveDescriptor, approvedHostPermissions: [] };
    await assert.rejects(
        () => api.get("api_token"),
        (error) => error?.code === "host_permission_approval_required"
    );
    await assert.rejects(
        () => api.set("api_token", "new-val"),
        (error) => error?.code === "host_permission_approval_required"
    );

    // Live deactivation blocks calls with plugin_disabled.
    liveDescriptor = { ...liveDescriptor, active: false, status: "disabled" };
    await assert.rejects(
        () => api.get("api_token"),
        (error) => error?.code === "plugin_disabled"
    );

    // Write-only approval must never imply secrets:read; read-only never implies secrets:write.
    const writeOnlyApi = createScopedPluginSecretsApi(transport, {
        active: true,
        approvedHostPermissions: ["secrets:write"],
        enabled: true,
        id: "ext-writer",
        origin: "external",
        permissions: ["secrets:write"],
        status: "active",
    });
    await writeOnlyApi.set("token", "write-only-secret");
    await assert.rejects(
        () => writeOnlyApi.get("token"),
        (error) => error?.code === "permission_denied",
        "secrets:write must never imply secrets:read"
    );
    await assert.rejects(
        () => writeOnlyApi.has("token"),
        (error) => error?.code === "permission_denied"
    );
    assert.equal(await writeOnlyApi.delete("token"), true);

    const readOnlyApi = createScopedPluginSecretsApi(transport, {
        active: true,
        approvedHostPermissions: ["secrets:read"],
        enabled: true,
        id: "ext-reader",
        origin: "external",
        permissions: ["secrets:read"],
        status: "active",
    });
    assert.equal(await readOnlyApi.get("token"), null);
    await assert.rejects(
        () => readOnlyApi.set("token", "denied"),
        (error) => error?.code === "permission_denied",
        "secrets:read must never imply secrets:write"
    );
    await assert.rejects(
        () => readOnlyApi.delete("token"),
        (error) => error?.code === "permission_denied"
    );

    // Core plugin with declared permissions needs no external approval.
    const coreApi = createScopedPluginSecretsApi(transport, {
        active: true,
        approvedHostPermissions: [],
        enabled: true,
        id: "app-sync",
        origin: "core",
        permissions: ["secrets:read", "secrets:write"],
        status: "active",
    });
    await coreApi.set("core_key", "core-secret");
    assert.equal(await coreApi.get("core_key"), "core-secret");

    // HTTP-only transport without Tauri secret commands fails cleanly with transport_unavailable.
    const httpOnlyApi = createScopedPluginSecretsApi(
        { kind: "http" },
        {
            active: true,
            approvedHostPermissions: ["secrets:read", "secrets:write"],
            enabled: true,
            id: "ext-http",
            origin: "external",
            permissions: ["secrets:read", "secrets:write"],
            status: "active",
        }
    );
    await assert.rejects(
        () => httpOnlyApi.get("api_token"),
        (error) => error?.code === "transport_unavailable"
    );
});

test("sandboxed external plugin iframes isolate secrets per plugin and ignore spoofed pluginId RPC params", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const calls = [];
    let alphaContext = null;
    let betaContext = null;
    let unapprovedContext = null;

    const harness = createSandboxTestHarness({
        baseGlobal: { navigator: {} },
        modulesByPluginId: {
            "ext-alpha": {
                activate(context) {
                    alphaContext = context;
                    return { dispose() {} };
                },
            },
            "ext-beta": {
                activate(context) {
                    betaContext = context;
                    return { dispose() {} };
                },
            },
            "ext-unapproved": {
                activate(context) {
                    unapprovedContext = context;
                    return { dispose() {} };
                },
            },
        },
        testContext: t,
    });

    const transport = createSkeletonTransport({
        ...createInMemorySecretTransportOverrides(calls),
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "app-docs",
                    name: "Documents",
                    origin: "core",
                    permissions: ["settings:read", "file:read"],
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/app-docs.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            id: "main",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Documents",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
                {
                    active: true,
                    approvedHostPermissions: ["secrets:read", "secrets:write"],
                    enabled: true,
                    id: "ext-alpha",
                    name: "Alpha Plugin",
                    origin: "external",
                    permissions: ["secrets:read", "secrets:write"],
                    required: false,
                    riskLevel: "high",
                    status: "active",
                    ui: { entry: "ui/ext-alpha.js", styles: null, tagName: null },
                    uiSlots: [
                        { id: "status", order: 20, region: "top_bar", title: "Alpha" },
                    ],
                    wasmMode: "none",
                },
                {
                    active: true,
                    approvedHostPermissions: ["secrets:read", "secrets:write"],
                    enabled: true,
                    id: "ext-beta",
                    name: "Beta Plugin",
                    origin: "external",
                    permissions: ["secrets:read", "secrets:write"],
                    required: false,
                    riskLevel: "high",
                    status: "active",
                    ui: { entry: "ui/ext-beta.js", styles: null, tagName: null },
                    uiSlots: [
                        { id: "status", order: 21, region: "top_bar", title: "Beta" },
                    ],
                    wasmMode: "none",
                },
                {
                    active: true,
                    approvedHostPermissions: [],
                    enabled: true,
                    id: "ext-unapproved",
                    name: "Unapproved Plugin",
                    origin: "external",
                    permissions: ["secrets:read", "secrets:write"],
                    required: false,
                    riskLevel: "high",
                    status: "active",
                    ui: { entry: "ui/ext-unapproved.js", styles: null, tagName: null },
                    uiSlots: [
                        { id: "status", order: 22, region: "top_bar", title: "Unapproved" },
                    ],
                    wasmMode: "none",
                },
            ];
        },
    });

    const app = mountApp({
        documentObject,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async (url) => {
            if (url.includes("app-docs")) {
                return {
                    activate(context) {
                        context.shell.mountWindowSlot("main", () => {});
                        return { dispose() {} };
                    },
                };
            }
            throw new Error(`Unexpected Core import for external plugin: ${url}`);
        },
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });
    t.after(async () => {
        await app.dispose();
    });

    await app.ready;
    await settleSandboxMessages(30);

    assert.equal(Boolean(alphaContext?.secrets), true, "ext-alpha must receive context.secrets");
    assert.equal(Boolean(betaContext?.secrets), true, "ext-beta must receive context.secrets");
    assert.equal(
        Boolean(unapprovedContext?.secrets),
        true,
        "ext-unapproved receives context.secrets stub gated at call time"
    );

    // Alpha and Beta store distinct secrets under the exact same key name.
    await alphaContext.secrets.set("api_key", "alpha-only-secret");
    await betaContext.secrets.set("api_key", "beta-only-secret");
    assert.equal(await alphaContext.secrets.get("api_key"), "alpha-only-secret");
    assert.equal(await betaContext.secrets.get("api_key"), "beta-only-secret");

    // Adversarial RPC spoofing: ext-beta tries passing pluginId: "ext-alpha" directly over bridge.
    const spoofedGet = await betaContext.bridge.request("secrets.get", {
        key: "api_key",
        pluginId: "ext-alpha",
        scope: "vault",
    });
    assert.equal(
        spoofedGet,
        "beta-only-secret",
        "host bridge must ignore spoofed params.pluginId and route strictly to ext-beta"
    );

    await betaContext.bridge.request("secrets.set", {
        key: "api_key",
        pluginId: "ext-alpha",
        scope: "vault",
        value: "beta-overwrite-attempt",
    });
    assert.equal(
        await alphaContext.secrets.get("api_key"),
        "alpha-only-secret",
        "spoofed secrets.set from ext-beta must never overwrite ext-alpha"
    );
    assert.equal(await betaContext.secrets.get("api_key"), "beta-overwrite-attempt");

    const spoofedDelete = await betaContext.bridge.request("secrets.delete", {
        key: "api_key",
        pluginId: "ext-alpha",
        scope: "vault",
    });
    assert.equal(spoofedDelete, true, "spoofed delete removes only ext-beta's own key");
    assert.equal(await betaContext.secrets.has("api_key"), false);
    assert.equal(
        await alphaContext.secrets.get("api_key"),
        "alpha-only-secret",
        "spoofed secrets.delete from ext-beta must never delete ext-alpha's secret"
    );

    // Malformed non-string scope values inside sandbox must fail closed instead of coercing to "vault".
    await assert.rejects(
        () => alphaContext.secrets.get("api_key", /** @type {any} */ ({ scope: 123 })),
        (error) => error?.code === "plugin_secret_invalid_input"
    );
    await assert.rejects(
        () => alphaContext.secrets.get("api_key", /** @type {any} */ (123)),
        (error) => error?.code === "plugin_secret_invalid_input"
    );

    // Unapproved external plugin is denied across both read and write operations.
    await assert.rejects(
        () => unapprovedContext.secrets.get("api_key"),
        (error) => error?.code === "host_permission_approval_required"
    );
    await assert.rejects(
        () => unapprovedContext.secrets.set("api_key", "denied"),
        (error) => error?.code === "host_permission_approval_required"
    );

    // Verify no transport call ever attributed an ext-beta or ext-unapproved action to ext-alpha.
    const alphaWriteCalls = calls.filter(
        (entry) => entry.pluginId === "ext-alpha" && entry.op === "set"
    );
    assert.equal(alphaWriteCalls.length, 1, "only ext-alpha itself wrote under ext-alpha");
});

test("createScopedPluginSecretsApi fails closed with plugin_disabled when getLiveDescriptor returns null or undefined", async () => {
    let liveDescriptor = {
        active: true,
        approvedHostPermissions: ["secrets:read", "secrets:write"],
        enabled: true,
        id: "ext-fail-closed-secret",
        origin: "external",
        permissions: ["secrets:read", "secrets:write"],
        status: "active",
    };
    let transportCalls = 0;
    const rawTransport = {
        kind: "tauri",
        async pluginGetSecret() {
            transportCalls += 1;
            return "secret-val";
        },
        async pluginSetSecret() {
            transportCalls += 1;
            return { backend: "keyring", persistent: true };
        },
    };
    const secretsApi = createScopedPluginSecretsApi(
        rawTransport,
        liveDescriptor,
        () => liveDescriptor
    );
    assert.equal(await secretsApi.get("api_key"), "secret-val");
    assert.equal(transportCalls, 1);

    // Returning null must fail closed instead of falling back to the initial descriptor.
    liveDescriptor = null;
    await assert.rejects(
        () => secretsApi.get("api_key"),
        (error) => error?.code === "plugin_disabled",
        "null live descriptor must fail closed on secrets.get"
    );
    liveDescriptor = undefined;
    await assert.rejects(
        () => secretsApi.set("api_key", "updated"),
        (error) => error?.code === "plugin_disabled",
        "undefined live descriptor must fail closed on secrets.set"
    );
    assert.equal(transportCalls, 1, "no backend secret IPC may run after descriptor removal");
});
