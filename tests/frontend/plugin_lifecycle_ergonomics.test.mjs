// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Core + Sandbox parity tests for Package B plugin ergonomics:
 * - `context.ui.dom.createDisposableScope`, `observeTileVisibility`, `defineNomElement`,
 *   `patchNomBlockFields`, `formatByteSize`, and `splitVaultPath`
 * - `context.shell.watchVault` (Core and sandboxed external iframe)
 * - `context.files.createMediaUrlPool` (direct URL + Base64 Blob fallback + trim/dispose)
 * - Bridged `stratomicon:tile-visibility` inside `<iframe sandbox="allow-scripts">`
 * - Zero-code `config_section` (`auto_form true`) native Host Settings registration
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountSandboxedPluginIframe } from "../../frontend/plugin-host/iframe_host.js";
import { mountNomPluginElement, resolveBlockHandler } from "../../frontend/plugin-host/nom_views.js";
import { createScopedPluginFilesApi, isReservedShellEventTopic } from "../../frontend/plugin-host/sandbox.js";
import { createPluginMediaUrlPool } from "../../frontend/shared/plugin_media_urls.js";
import { createPluginVaultWatcher } from "../../frontend/shared/plugin_vault_watch.js";
import { createShellAutoSettingsManager } from "../../frontend/shell/auto_settings.js";
import { createShellApiForPlugin } from "../../frontend/shell/plugin_api.js";
import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import { defineNomElement } from "../../frontend/stratomicon-ui/lifecycle_helpers.js";
import { createMockDocument, flushMicrotasks } from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
    waitForSandboxCondition,
} from "./helpers/sandbox_bridge.mjs";

test("createDisposableScope runs disposers in reverse, cleans listeners/timers/debounces, and guards stale async calls", async () => {
    const parent = new AbortController();
    const scope = STRATOMICON_UI.dom.createDisposableScope(parent.signal);
    const order = [];
    scope.add(() => order.push("first"));
    scope.add(() => order.push("second"));

    const doc = createMockDocument();
    const button = doc.createElement("button");
    let clicks = 0;
    scope.on(button, "click", () => {
        clicks += 1;
    });
    button.click();
    assert.equal(clicks, 1);

    let debouncedValue = null;
    const onInput = scope.debounce((value) => {
        debouncedValue = value;
    }, 5);
    onInput("a");
    onInput("b");
    onInput.flush();
    assert.equal(debouncedValue, "b");

    let epoch = 1;
    /** @type {Array<(v: string) => void>} */
    const resolvers = [];
    const loadGuarded = scope.guardAsync(
        () => new Promise((resolve) => resolvers.push(resolve)),
        () => epoch
    );
    const firstPromise = loadGuarded();
    const secondPromise = loadGuarded();
    resolvers[0]("stale-generation");
    resolvers[1]("fresh-generation");
    assert.equal(await firstPromise, undefined);
    assert.equal(await secondPromise, "fresh-generation");

    const epochPromise = loadGuarded();
    epoch = 2;
    resolvers[2]("stale-epoch");
    assert.equal(await epochPromise, undefined);

    let firedAfterAbort = false;
    scope.timeout(() => {
        firedAfterAbort = true;
    }, 5);
    parent.abort();
    assert.equal(scope.isAlive(), false);
    assert.deepEqual(order, ["second", "first"]);
    button.click();
    assert.equal(clicks, 1, "listener must be removed after scope abort");
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(firedAfterAbort, false, "pending timeout must cancel on scope abort");
});

test("observeTileVisibility triggers onTrim after grace delay, cancels on early show, and restores on re-show", async () => {
    const doc = createMockDocument();
    const surface = doc.createElement("div");
    const events = [];
    const handle = STRATOMICON_UI.dom.observeTileVisibility(surface, {
        onRestore: () => events.push("restore"),
        onTrim: () => events.push("trim"),
        onVisibilityChange: (visible) => events.push(visible ? "visible" : "hidden"),
        trimDelayMs: 15,
    });

    surface.dispatchEvent({ detail: { hidden: true, visible: false }, type: "stratomicon:tile-visibility" });
    assert.equal(handle.isHidden(), true);
    assert.equal(handle.isTrimmed(), false);
    surface.dispatchEvent({ detail: { hidden: false, visible: true }, type: "stratomicon:tile-visibility" });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(handle.isTrimmed(), false, "returning visible before grace expiry must cancel trim");
    assert.deepEqual(events, ["hidden", "visible"]);

    surface.dispatchEvent({ detail: { hidden: true, visible: false }, type: "stratomicon:tile-visibility" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(handle.isTrimmed(), true);
    surface.dispatchEvent({ detail: { hidden: false, visible: true }, type: "stratomicon:tile-visibility" });
    assert.equal(handle.isTrimmed(), false);
    assert.deepEqual(events, ["hidden", "visible", "hidden", "trim", "visible", "restore"]);
    handle.dispose();
});

test("defineNomElement, patchNomBlockFields, formatByteSize, and splitVaultPath reduce handler boilerplate losslessly", () => {
    const doc = createMockDocument();
    const chromeCalls = [];
    const commitCalls = [];
    const updates = [];
    let disposedCount = 0;

    const fakeGlobal = {
        HTMLElement: doc.createElement("div").constructor,
        customElements: doc.customElements,
    };
    const definedFirst = STRATOMICON_UI.dom.defineNomElement(
        "strat-demo-helper",
        {
            chrome: "framed",
            commitMode: "explicit",
            mount(host, ctx, scope) {
                const label = doc.createElement("span");
                label.textContent = ctx.nom?.block?.id ?? "none";
                host.replaceChildren(label);
                scope.add(() => {
                    disposedCount += 1;
                });
                return {
                    update(nextCtx) {
                        updates.push(nextCtx.nom?.block?.id ?? "");
                        label.textContent = nextCtx.nom?.block?.id ?? "";
                        return true;
                    },
                };
            },
        },
        fakeGlobal
    );
    assert.equal(definedFirst, true);
    assert.equal(
        STRATOMICON_UI.dom.defineNomElement(
            "strat-demo-helper",
            { mount: () => {} },
            fakeGlobal
        ),
        true,
        "re-defining same tag name must be idempotent"
    );

    const ElementCtor = doc.customElements.get("strat-demo-helper");
    const element = new ElementCtor("strat-demo-helper", doc);
    const controller = new AbortController();
    element.setPluginContext({
        nom: {
            block: { children: [], directive: "demo::card", fields: [], id: "b1" },
            onRegisterCardChrome: (c) => chromeCalls.push(c),
            onRegisterCommitMode: (m) => commitCalls.push(m),
        },
        signal: controller.signal,
    });
    assert.deepEqual(chromeCalls, ["framed"]);
    assert.deepEqual(commitCalls, ["explicit"]);
    assert.equal(element.textContent, "b1");

    element.updateNomContext({
        block: { children: [], directive: "demo::card", fields: [], id: "b2" },
    });
    assert.deepEqual(updates, ["b2"]);
    assert.equal(element.textContent, "b2");

    controller.abort();
    assert.equal(disposedCount, 1);

    // Lossless NOM-EXT-001 block field patching (canonical NomBlock.children members)
    const originalBlock = {
        children: [
            { arguments: [{ kind: "quoted", value: "Old" }], kind: "field", name: "title" },
            { arguments: [{ kind: "bare", value: "keep-me" }], kind: "field", name: "custom_ext" },
            { arguments: [{ kind: "bare", value: "remove-me" }], kind: "field", name: "obsolete" },
            { children: [], directive: "text", id: "child1", kind: "sub_block", modified: null },
        ],
        directive: "demo::card",
        id: "b1",
        modified: "2026-12-30T00:00:00Z",
    };
    const patched = STRATOMICON_UI.dom.patchNomBlockFields(originalBlock, {
        added: 42,
        obsolete: null,
        title: "New",
    });
    const fieldMembers = patched.children.filter((m) => m.kind === "field");
    const subBlocks = patched.children.filter((m) => m.kind === "sub_block");
    assert.equal(subBlocks.length, 1);
    assert.equal(patched.children.at(-1).kind, "sub_block", "appended fields must precede trailing sub-blocks");
    assert.deepEqual(
        fieldMembers.map((f) => f.name),
        ["title", "custom_ext", "added"]
    );
    assert.equal(fieldMembers[0].arguments[0].value, "New");
    assert.equal(fieldMembers[1].arguments[0].value, "keep-me");
    assert.equal(fieldMembers[2].arguments[0].kind, "bare");
    assert.equal(fieldMembers[2].arguments[0].value, "42");

    assert.equal(STRATOMICON_UI.dom.formatByteSize(0), "0 B");
    assert.equal(STRATOMICON_UI.dom.formatByteSize(1536), "1.5 KB");
    assert.equal(STRATOMICON_UI.dom.formatByteSize(2 * 1024 * 1024), "2.0 MB");
    assert.deepEqual(STRATOMICON_UI.dom.splitVaultPath("assets/img/hero.PNG"), {
        directory: "assets/img",
        extension: ".png",
        fileName: "hero.PNG",
        stem: "hero",
    });
});

test("Core shell.watchVault and files.createMediaUrlPool coalesce events and manage Blob fallback cleanly", async () => {
    /** @type {Map<string, Set<(payload?: any) => void>>} */
    const listeners = new Map();
    const emit = (topic, payload) => {
        for (const fn of [...(listeners.get(topic) ?? [])]) {
            fn(payload);
        }
    };
    const state = { activeVaultEpoch: 1, pluginDescriptors: new Map() };
    const shellApi = createShellApiForPlugin(
        /** @type {any} */ ({
            documentObject: createMockDocument(),
            globalObject: globalThis,
            on: (topic, fn) => {
                if (!listeners.has(topic)) {
                    listeners.set(topic, new Set());
                }
                listeners.get(topic).add(fn);
                return () => listeners.get(topic)?.delete(fn);
            },
            state,
        }),
        /** @type {any} */ ({ id: "demo-core", origin: "core", permissions: ["file:read"] })
    );

    const batches = [];
    const stopWatch = shellApi.watchVault({ debounceMs: 10, extensions: [".png", ".jpg"] }, (batch) =>
        batches.push(batch)
    );
    emit("core:file:changed", { event: { relativePath: "notes/a.nom", type: "file_changed" }, vaultEpoch: 1 });
    emit("core:file:changed", { event: { relativePath: "images/a.png", type: "file_changed" }, vaultEpoch: 1 });
    emit("core:file:changed", { event: { relativePath: "images/b.jpg", type: "file_changed" }, vaultEpoch: 1 });
    emit("core:file:changed", { event: { relativePath: "images/stale.png", type: "file_changed" }, vaultEpoch: 0 });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(batches.length, 1);
    assert.equal(batches[0].kind, "delta");
    assert.deepEqual([...batches[0].changedPaths], ["images/a.png", "images/b.jpg"]);

    emit("core:index:rebuilt", { event: { type: "index_rebuilt" }, vaultEpoch: 1 });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(batches.length, 2);
    assert.equal(batches[1].kind, "full");
    assert.equal(batches[1].bustCache, true);

    state.activeVaultEpoch = 2;
    emit("core:vault:opened", { event: { type: "vault_opened" }, vaultEpoch: 2 });
    assert.equal(batches.length, 3);
    assert.equal(batches[2].kind, "vault_opened");
    stopWatch();

    // files.createMediaUrlPool
    const revoked = [];
    let blobSeq = 0;
    const filesApi = createScopedPluginFilesApi(
        /** @type {any} */ ({
            kind: "test",
            readVaultFileBase64: async () => ({
                bytesBase64: Buffer.from("PNGDATA").toString("base64"),
                mimeType: "image/png",
            }),
            resolveVaultFileUrl: (rel) => `stratomicon-plugin://localhost/vault/${rel}`,
        }),
        { id: "demo-core", origin: "core", permissions: ["file:read"] },
        {
            globalObject: /** @type {any} */ ({
                Blob,
                URL: {
                    createObjectURL: () => `blob:media-${++blobSeq}`,
                    revokeObjectURL: (u) => revoked.push(u),
                },
                atob: globalThis.atob,
            }),
        }
    );
    const pool = filesApi.createMediaUrlPool();
    const direct = await pool.acquire(
        { kind: "vault", relativePath: "img/a.png" },
        { cacheBustToken: "v1" }
    );
    assert.equal(direct.isBlob, false);
    assert.equal(direct.url, "stratomicon-plugin://localhost/vault/img/a.png?v=v1");

    const blobHandle = await pool.acquireBlobFallback({ kind: "vault", relativePath: "img/a.png" });
    assert.equal(blobHandle.isBlob, true);
    assert.equal(blobHandle.url, "blob:media-1");
    assert.equal(pool.getStats().activeBlobUrls, 1);
    pool.trimMemory();
    assert.deepEqual(revoked, ["blob:media-1"]);
    assert.equal(pool.getStats().activeBlobUrls, 0);
    pool.dispose();
});

test("sandboxed external iframe bridges stratomicon:tile-visibility, watchVault, and createMediaUrlPool", async (t) => {
    assert.equal(isReservedShellEventTopic("window:tile-visibility"), true);
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    /** @type {Map<string, Set<(payload?: any) => void>>} */
    const shellListeners = new Map();
    const emitShell = (topic, payload) => {
        for (const fn of [...(shellListeners.get(topic) ?? [])]) {
            fn(payload);
        }
    };

    const sandboxEvents = [];
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-ergonomics": {
                activate(ctx) {
                    const stopVault = ctx.shell.watchVault({ debounceMs: 5 }, (batch) => {
                        sandboxEvents.push(`vault:${batch.kind}`);
                    });
                    const stopSlot = ctx.shell.mountWindowSlot("main", (winCtx) => {
                        const vis = ctx.ui.dom.observeTileVisibility(winCtx.container, {
                            onRestore: () => sandboxEvents.push("tile:restore"),
                            onTrim: () => sandboxEvents.push("tile:trim"),
                            trimDelayMs: 10,
                        });
                        return () => vis.dispose();
                    });
                    return () => {
                        stopSlot();
                        stopVault();
                    };
                },
            },
        },
        testContext: t,
    });

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "export function activate() {}",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        onShellEvent: (topic, fn) => {
            if (!shellListeners.has(topic)) {
                shellListeners.set(topic, new Set());
            }
            shellListeners.get(topic).add(fn);
            return () => shellListeners.get(topic)?.delete(fn);
        },
        plugin: {
            id: "ext-ergonomics",
            name: "Ext Ergonomics",
            origin: "external",
            permissions: ["file:read"],
            version: "0.1.0",
        },
        shellApi: /** @type {any} */ ({}),
        slotId: "main",
        surface: "window",
        windowId: "win-1",
    });
    t.after(() => handle.dispose({ immediate: true }));
    await handle.ready;
    await settleSandboxMessages();

    // 1. Bridged stratomicon:tile-visibility triggers observeTileVisibility inside sandbox iframe
    container.dispatchEvent({ detail: { hidden: true, visible: false }, type: "stratomicon:tile-visibility" });
    await waitForSandboxCondition(() => sandboxEvents.includes("tile:trim"), { timeoutMs: 500 });
    container.dispatchEvent({ detail: { hidden: false, visible: true }, type: "stratomicon:tile-visibility" });
    await waitForSandboxCondition(() => sandboxEvents.includes("tile:restore"), { timeoutMs: 500 });

    // 2. watchVault inside sandbox receives core:event -> core:index:rebuilt
    emitShell("core:event", { event: { type: "index_rebuilt" }, vaultEpoch: 0 });
    await waitForSandboxCondition(() => sandboxEvents.includes("vault:full"), { timeoutMs: 500 });
    assert.deepEqual(sandboxEvents, ["tile:trim", "tile:restore", "vault:full"]);
});

test("createShellAutoSettingsManager mounts zero-code createConfigForm sections natively and skips manual overrides", async () => {
    const doc = createMockDocument();
    /** @type {Map<string, any>} */
    const registeredSections = new Map();
    const savedOptions = [];
    const manager = createShellAutoSettingsManager(
        /** @type {any} */ ({
            documentObject: doc,
            on: () => () => {},
            settingsController: {
                registerPluginSection(pluginId, spec) {
                    const key = `${pluginId}:${spec.id}`;
                    registeredSections.set(key, spec);
                    return () => registeredSections.delete(key);
                },
            },
            state: {
                activeVaultEpoch: 1,
                disposed: false,
                transport: {
                    getActiveSchema: async () => ({
                        blockRules: [
                            {
                                appliesTo: ["config"],
                                directive: "auto-demo::config",
                                fields: [
                                    {
                                        fixedArgs: [
                                            {
                                                defaultValue: "list",
                                                enumValues: ["list", "cards"],
                                                optional: false,
                                                position: 1,
                                                primitiveType: "enum",
                                            },
                                        ],
                                        maxOccurrences: 1,
                                        minOccurrences: 0,
                                        name: "layout",
                                    },
                                ],
                                unknownFields: "reject",
                            },
                        ],
                        entityRules: [],
                        rulesets: [],
                    }),
                    kind: "test",
                    pluginSettingsGet: async () => ({ entries: { layout: "cards" }, value: null, view: "effective" }),
                    pluginSettingsSet: async (request) => {
                        const { bucket, key, scope, value } = request;
                        savedOptions.push({ bucket, key, val: value });
                        return {
                            bucket,
                            bucketEntries: { [key]: value },
                            effectiveEntries: { [key]: value },
                            scope,
                        };
                    },
                },
            },
        })
    );

    const autoPlugin = /** @type {any} */ ({
        active: true,
        configSections: [
            {
                autoForm: true,
                description: "Demo prefs",
                section: "config",
                settingsOrder: 33,
                settingsTitle: "Auto demo",
                storageBucket: "device",
            },
        ],
        enabled: true,
        id: "auto-demo",
        name: "Auto Demo",
        origin: "external",
        permissions: ["settings:read", "settings:write"],
        status: "active",
        uiSlots: [],
        version: "0.1.0",
    });
    const manualOverridePlugin = /** @type {any} */ ({
        ...autoPlugin,
        id: "manual-demo",
        uiSlots: [{ id: "settings", region: "settings", title: "Manual" }],
    });

    manager.reconcile([autoPlugin, manualOverridePlugin]);
    assert.equal(registeredSections.has("auto-demo:auto-demo-settings"), true);
    assert.equal(registeredSections.has("manual-demo:manual-demo-settings"), false);

    const section = registeredSections.get("auto-demo:auto-demo-settings");
    assert.equal(section.title, "Auto demo");
    assert.equal(section.order, 33);
    const hostContainer = doc.createElement("div");
    const unmount = section.mount(hostContainer);
    await flushMicrotasks();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const selectControl = hostContainer.querySelector('[data-config-control="layout"]');
    assert.ok(selectControl !== null, "auto_form must render schema-driven control");
    assert.equal(selectControl.value, "cards");
    selectControl.value = "list";
    selectControl.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.deepEqual(savedOptions, [{ bucket: "device", key: "layout", val: "list" }]);

    unmount();
    manager.unloadPluginById("auto-demo");
    assert.equal(registeredSections.size, 0);
});

test("Pass 5 hardening: media URL scheme/MIME safety, vault watch overflow cap, defineNomElement throw cleanup, and auto-settings epoch rehydration", async () => {
    // 1. Media URL pool rejects javascript:/data: direct URLs, neutralizes text/html MIME, and unregisters cleanup on dispose.
    const createdBlobs = [];
    const registeredCleanups = new Set();
    const pool = createPluginMediaUrlPool({
        globalObject: {
            Blob: class FakeBlob {
                constructor(parts, opts) {
                    this.parts = parts;
                    this.type = opts?.type ?? "";
                    createdBlobs.push(this.type);
                }
            },
            URL: {
                createObjectURL: () => "blob:safe-1",
                revokeObjectURL: () => {},
            },
        },
        readVaultFileBase64: async () => ({ bytesBase64: "SGk=", mimeType: "text/html" }),
        registerCleanup: (fn) => registeredCleanups.add(fn),
        resolveVaultFileUrl: () => "javascript:alert(1)",
        unregisterCleanup: (fn) => registeredCleanups.delete(fn),
    });
    assert.equal(registeredCleanups.size, 1);
    const systemReject = await pool.acquire({ fileUrl: "javascript:alert(1)", kind: "system" });
    assert.equal(systemReject, null);
    const vaultFallback = await pool.acquire({ kind: "vault", relativePath: "notes/x.bin" });
    assert.equal(vaultFallback?.isBlob, true);
    assert.equal(vaultFallback?.mimeType, "application/octet-stream");
    // Unverified image/svg+xml and text/xml are blocked unless validateDecodedBytes approves;
    // maxBase64Bytes rejects oversized payloads and validateDecodedBytes rejects invalid headers.
    const xmlNeutralized = await pool.acquire({
        kind: "vault",
        mimeType: "image/svg+xml",
        relativePath: "notes/evil.svg",
    });
    assert.equal(xmlNeutralized?.mimeType, "application/octet-stream");
    const capRejected = await pool.acquire({
        kind: "vault",
        maxBase64Bytes: 1,
        relativePath: "notes/too-large.bin",
    });
    assert.equal(capRejected, null);
    const magicRejected = await pool.acquire({
        kind: "vault",
        relativePath: "notes/not-pdf.pdf",
        validateDecodedBytes: () => null,
    });
    assert.equal(magicRejected, null);
    const verifiedSvg = await pool.acquire({
        kind: "vault",
        relativePath: "notes/verified.svg",
        validateDecodedBytes: () => "image/svg+xml",
    });
    assert.equal(verifiedSvg?.mimeType, "image/svg+xml");
    assert.deepEqual(createdBlobs, [
        "application/octet-stream",
        "application/octet-stream",
        "image/svg+xml",
    ]);
    pool.dispose();
    assert.equal(registeredCleanups.size, 0);

    // 2. Vault watcher caps massive delta bursts by promoting cleanly to a full refresh batch.
    /** @type {Map<string, Set<(env: any) => void>>} */
    const handlers = new Map();
    const batches = [];
    const stopWatch = createPluginVaultWatcher({
        onShellEvent(topic, fn) {
            if (!handlers.has(topic)) {
                handlers.set(topic, new Set());
            }
            handlers.get(topic)?.add(fn);
            return () => handlers.get(topic)?.delete(fn);
        },
        optionsOrCallback: { debounceMs: 5 },
        maybeCallback: (batch) => batches.push(batch),
    });
    for (let index = 0; index < 600; index += 1) {
        for (const fn of handlers.get("core:file:changed") ?? []) {
            fn({ event: { relativePath: `notes/item-${index}.nom`, type: "file_changed" } });
        }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(batches.length, 1);
    assert.equal(batches[0].kind, "full");
    assert.equal(batches[0].changedPaths.length <= 512, true);
    assert.equal(batches[0].events.length <= 256, true);
    stopWatch();

    // 3. defineNomElement disposes scope when mount throws synchronously.
    const registeredTags = new Map();
    let scopeDisposedOnThrow = false;
    class FakeHostElement {
        replaceChildren() {}
    }
    defineNomElement(
        "test-throw-cleanup",
        {
            mount(_host, _ctx, scope) {
                scope.add(() => {
                    scopeDisposedOnThrow = true;
                });
                throw new Error("boom");
            },
        },
        {
            HTMLElement: FakeHostElement,
            customElements: {
                define: (tag, ctor) => registeredTags.set(tag, ctor),
                get: (tag) => registeredTags.get(tag),
            },
        }
    );
    const ThrowCtor = registeredTags.get("test-throw-cleanup");
    const throwInstance = new ThrowCtor();
    assert.throws(() => throwInstance.setPluginContext({ signal: new AbortController().signal }), /boom/);
    assert.equal(scopeDisposedOnThrow, true);

    // 4. Auto-settings discards stale schema response on vault epoch switch and re-hydrates on core:vault:opened.
    const doc = createMockDocument();
    const sectionMap = new Map();
    /** @type {Array<(env?: any) => void>} */
    const vaultOpenedListeners = [];
    let schemaFetchCount = 0;
    const shellState = {
        activeVaultEpoch: 1,
        disposed: false,
        transport: {
            getActiveSchema: async () => {
                schemaFetchCount += 1;
                const callNumber = schemaFetchCount;
                return {
                    blockRules: [
                        {
                            directive: "epoch-demo::config",
                            fields: [
                                {
                                    fixedArgs: [
                                        {
                                            defaultValue: callNumber === 1 ? "first" : "second",
                                            optional: false,
                                            position: 1,
                                            primitiveType: "string",
                                        },
                                    ],
                                    maxOccurrences: 1,
                                    minOccurrences: 0,
                                    name: "label",
                                },
                            ],
                            unknownFields: "reject",
                        },
                    ],
                    entityRules: [],
                    rulesets: [],
                };
            },
            kind: "test",
            pluginSettingsGet: async () => ({ entries: {}, value: null, view: "effective" }),
            pluginSettingsSet: async (request) => ({
                bucket: request.bucket,
                bucketEntries: { [request.key]: request.value },
                effectiveEntries: { [request.key]: request.value },
                scope: request.scope,
            }),
        },
    };
    const autoMgr = createShellAutoSettingsManager(
        /** @type {any} */ ({
            documentObject: doc,
            on: (topic, fn) => {
                if (topic === "core:vault:opened") {
                    vaultOpenedListeners.push(fn);
                }
                return () => {};
            },
            settingsController: {
                registerPluginSection: (_id, sec) => {
                    sectionMap.set(sec.id, sec);
                    return () => sectionMap.delete(sec.id);
                },
            },
            state: shellState,
        })
    );
    autoMgr.reconcile([
        /** @type {any} */ ({
            active: true,
            configSections: [{ autoForm: true, section: "config", storageBucket: "vault_shared" }],
            enabled: true,
            id: "epoch-demo",
            name: "Epoch Demo",
            origin: "core",
            permissions: ["settings:read", "settings:write"],
            status: "active",
            uiSlots: [],
            version: "0.1.0",
        }),
    ]);
    const container = doc.createElement("div");
    const unmount = sectionMap.get("epoch-demo-settings").mount(container);
    await flushMicrotasks();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(container.querySelector('[data-config-control="label"]')?.value, "first");
    shellState.activeVaultEpoch = 2;
    for (const fn of vaultOpenedListeners) {
        fn({ vaultEpoch: 2 });
    }
    await flushMicrotasks();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(container.querySelector('[data-config-control="label"]')?.value, "second");
    unmount();
    autoMgr.unloadAll();
});

test("registerNomComponents receives ui (with ui.dom.defineNomElement) in nom_views, sandbox nom_block, and sandbox file_handler", async (t) => {
    const doc = createMockDocument();
    const coreGlobal = {
        HTMLElement: doc.createElement("div").constructor,
        customElements: doc.customElements,
    };

    // 1. Core nom_views.js passes STRATOMICON_UI as 2nd argument to registerNomComponents(globalObject, ui).
    let coreReceivedUiDefine = false;
    const corePlugin = /** @type {any} */ ({
        active: true,
        blockHandlers: [
            {
                appliesTo: ["*"],
                directive: "demo-core::card",
                priority: 100,
                tagName: "demo-core-card",
            },
        ],
        enabled: true,
        id: "demo-core",
        name: "Demo Core",
        origin: "core",
        permissions: ["file:read"],
        status: "active",
        ui: { entry: "ui/card.js", styles: null, tagName: null },
    });
    const coreMatch = resolveBlockHandler([corePlugin], "document", "demo-core::card");
    assert.ok(coreMatch !== null);
    const coreContainer = doc.createElement("div");
    doc.body.appendChild(coreContainer);
    const coreHandle = await mountNomPluginElement(
        coreContainer,
        coreMatch,
        /** @type {any} */ ({
            block: { children: [], directive: "demo-core::card", id: "blk-core-1" },
            readOnly: true,
        }),
        {
            globalObject: /** @type {any} */ (coreGlobal),
            importModule: async () => ({
                registerNomComponents(scope, ui) {
                    coreReceivedUiDefine = typeof ui?.dom?.defineNomElement === "function";
                    ui.dom.defineNomElement(
                        "demo-core-card",
                        {
                            mount(host, ctx) {
                                const span = host.ownerDocument.createElement("span");
                                span.textContent = `core:${ctx.nom?.block?.id ?? ""}`;
                                host.replaceChildren(span);
                            },
                        },
                        scope
                    );
                },
            }),
            transport: /** @type {any} */ ({
                kind: "test",
                resolvePluginAssetUrl: (pluginId, assetPath) => `mock://${pluginId}/${assetPath}`,
            }),
        }
    );
    assert.ok(coreHandle !== null);
    t.after(() => coreHandle.dispose());
    assert.equal(coreReceivedUiDefine, true, "nom_views.js must pass ui with dom.defineNomElement");
    assert.equal(coreContainer.textContent, "core:blk-core-1");

    // 2. Sandbox iframe nom_block and file_handler pass sandboxContext.ui as 2nd argument to registerNomComponents.
    let sandboxNomBlockHasDefine = false;
    let sandboxFileHandlerHasDefine = false;
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-file-reg": {
                registerNomComponents(scope, ui) {
                    sandboxFileHandlerHasDefine = typeof ui?.dom?.defineNomElement === "function";
                    ui.dom.defineNomElement(
                        "ext-file-preview",
                        {
                            mount(host, ctx) {
                                const div = host.ownerDocument.createElement("div");
                                div.textContent = `file:${ctx.file?.relativePath ?? ""}`;
                                host.replaceChildren(div);
                            },
                        },
                        scope
                    );
                },
            },
            "ext-nom-reg": {
                registerNomComponents(scope, ui) {
                    sandboxNomBlockHasDefine = typeof ui?.dom?.defineNomElement === "function";
                    ui.dom.defineNomElement(
                        "ext-nom-card",
                        {
                            mount(host, ctx) {
                                const div = host.ownerDocument.createElement("div");
                                div.textContent = `block:${ctx.nom?.block?.id ?? ""}`;
                                host.replaceChildren(div);
                            },
                        },
                        scope
                    );
                },
            },
        },
        testContext: t,
    });

    const nomContainer = doc.createElement("div");
    doc.body.appendChild(nomContainer);
    const nomIframeHandle = mountSandboxedPluginIframe(nomContainer, {
        documentObject: doc,
        entrySource: "export function registerNomComponents() {}",
        globalObject: harness.globalObject,
        handler: {
            appliesTo: ["*"],
            directive: "ext-nom-reg::card",
            priority: 100,
            tagName: "ext-nom-card",
        },
        nomContext: /** @type {any} */ ({
            block: { children: [], directive: "ext-nom-reg::card", id: "blk-ext-9" },
            readOnly: true,
        }),
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: {
            id: "ext-nom-reg",
            name: "Ext Nom Reg",
            origin: "external",
            permissions: ["file:read"],
            version: "0.1.0",
        },
        surface: "nom_block",
        tagName: "ext-nom-card",
    });
    t.after(() => nomIframeHandle.dispose({ immediate: true }));
    await nomIframeHandle.ready;
    await settleSandboxMessages();

    assert.equal(
        sandboxNomBlockHasDefine,
        true,
        "sandbox nom_block must pass ui with dom.defineNomElement to registerNomComponents"
    );
    assert.equal(harness.frames[0].frameDocument.getElementById("plugin-root")?.textContent, "block:blk-ext-9");

    const fileContainer = doc.createElement("div");
    doc.body.appendChild(fileContainer);
    const fileIframeHandle = mountSandboxedPluginIframe(fileContainer, {
        documentObject: doc,
        entrySource: "export function registerNomComponents() {}",
        fileContext: /** @type {any} */ ({
            file: { relativePath: "assets/sample.bin" },
            handler: { extensions: [".bin"], tagName: "ext-file-preview" },
            hasWasm: false,
            wasmEnabled: false,
        }),
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: {
            id: "ext-file-reg",
            name: "Ext File Reg",
            origin: "external",
            permissions: ["file:read"],
            version: "0.1.0",
        },
        surface: "file_handler",
        tagName: "ext-file-preview",
    });
    t.after(() => fileIframeHandle.dispose({ immediate: true }));
    await fileIframeHandle.ready;
    await settleSandboxMessages();

    assert.equal(
        sandboxFileHandlerHasDefine,
        true,
        "sandbox file_handler must invoke registerNomComponents(windowObject, ui) before mountCustomElement"
    );
    assert.equal(
        harness.frames[1].frameDocument.getElementById("plugin-root")?.textContent,
        "file:assets/sample.bin"
    );
});

test("defineNomElement supports chrome default/framed/inline alias and switches to default in edit mode across mount and updateNomContext", () => {
    const doc = createMockDocument();
    const fakeGlobal = {
        HTMLElement: doc.createElement("div").constructor,
        customElements: doc.customElements,
    };

    defineNomElement(
        "strat-chrome-framed",
        {
            chrome: "framed",
            mount() {
                return { update: () => true };
            },
        },
        fakeGlobal
    );
    defineNomElement(
        "strat-chrome-default",
        {
            chrome: "default",
            mount() {},
        },
        fakeGlobal
    );
    defineNomElement(
        "strat-chrome-inline",
        {
            chrome: "inline",
            mount() {},
        },
        fakeGlobal
    );

    const FramedCtor = doc.customElements.get("strat-chrome-framed");
    const framedEl = new FramedCtor("strat-chrome-framed", doc);
    const framedCalls = [];
    const registerFramed = (chrome) => framedCalls.push(chrome);
    framedEl.setPluginContext({
        nom: { mode: "display", onRegisterCardChrome: registerFramed },
    });
    assert.deepEqual(framedCalls, ["framed"]);

    framedEl.updateNomContext({ mode: "edit", onRegisterCardChrome: registerFramed });
    assert.deepEqual(framedCalls, ["framed", "default"]);

    framedEl.updateNomContext({ mode: "display", onRegisterCardChrome: registerFramed });
    assert.deepEqual(framedCalls, ["framed", "default", "framed"]);

    // Initial mount directly in edit mode must also register "default".
    const framedEditEl = new FramedCtor("strat-chrome-framed", doc);
    const editMountCalls = [];
    framedEditEl.setPluginContext({
        nom: { mode: "edit", onRegisterCardChrome: (chrome) => editMountCalls.push(chrome) },
    });
    assert.deepEqual(editMountCalls, ["default"]);

    // Both "default" and alias "inline" pass "default" to onRegisterCardChrome.
    const DefaultCtor = doc.customElements.get("strat-chrome-default");
    const defaultEl = new DefaultCtor("strat-chrome-default", doc);
    const defaultCalls = [];
    defaultEl.setPluginContext({
        nom: { mode: "display", onRegisterCardChrome: (chrome) => defaultCalls.push(chrome) },
    });
    assert.deepEqual(defaultCalls, ["default"]);

    const InlineCtor = doc.customElements.get("strat-chrome-inline");
    const inlineEl = new InlineCtor("strat-chrome-inline", doc);
    const inlineCalls = [];
    inlineEl.setPluginContext({
        nom: { mode: "display", onRegisterCardChrome: (chrome) => inlineCalls.push(chrome) },
    });
    assert.deepEqual(inlineCalls, ["default"]);
});
