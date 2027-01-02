// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and lifecycle tests for `STRAT-PLUGIN 0.3.0` `.nom` entity and block Web Component
 * resolution (`STRAT-PLUGIN-019`) and host mounting (`frontend/plugin-host/nom_views.js`).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createPluginBridgeDiagnosticsCollector } from "../../frontend/plugin-host/bridge_diagnostics.js";
import { mountPluginHostView } from "../../frontend/plugin-host/file_views.js";
import {
    disposeAllLazyPluginRuntimes,
    disposeLazyPluginRuntime,
    disposeStaleLazyPluginRuntimes,
    disposeUnregisteredLazyModule,
    getTrackedLazyPluginIds,
    trimLazyPluginRuntimes,
} from "../../frontend/plugin-host/lazy_runtime.js";
import {
    mountNomPluginElement,
    purgePluginStylesheets,
    resolveBlockHandler,
    resolveEntityHandler,
    resolveInactiveBlockHandler,
    resolveInactiveEntityHandler,
} from "../../frontend/plugin-host/nom_views.js";
import {
    acquirePluginStylesheet,
    withRetainedPluginStylesheets,
} from "../../frontend/plugin-host/style_registry.js";
import { TransportError } from "../../frontend/transport/normalizers.js";
import { MockElement, createMockDocument } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";

function makePlugin(id, overrides = {}) {
    return {
        active: true,
        blockHandlers: [],
        description: `Plugin ${id}`,
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        id,
        name: id,
        origin: "external",
        permissions: ["file:read"],
        required: false,
        riskLevel: "medium",
        rulesetFiles: [],
        status: "active",
        ui: {
            entry: `ui/${id}.js`,
            styles: `ui/${id}.css`,
            tagName: null,
        },
        uiSlots: [],
        vaultSeeds: [],
        version: "0.1.0",
        ...overrides,
    };
}

test("resolveEntityHandler enforces STRAT-PLUGIN-019 precedence: priority, Core > External, ascending plugin ID, active only", () => {
    const inactiveHigh = makePlugin("aaa-inactive", {
        active: false,
        entityHandlers: [{ directive: "board", priority: 999, tagName: "ext-inactive-board" }],
        origin: "core",
    });
    const extLow = makePlugin("ext-low", {
        entityHandlers: [{ directive: "board", priority: 10, tagName: "ext-low-board" }],
    });
    const extTieB = makePlugin("ext-b", {
        entityHandlers: [{ directive: "board", priority: 50, tagName: "ext-b-board" }],
    });
    const extTieA = makePlugin("ext-a", {
        entityHandlers: [{ directive: "board", priority: 50, tagName: "ext-a-board" }],
    });
    const coreTie = makePlugin("z-core", {
        entityHandlers: [{ directive: "board", priority: 50, tagName: "core-board-view" }],
        origin: "core",
    });
    const extHighest = makePlugin("ext-override", {
        entityHandlers: [{ directive: "board", priority: 100, tagName: "ext-override-board" }],
    });

    // External plugin with higher numeric priority overrides Core plugin.
    const highestMatch = resolveEntityHandler(
        [inactiveHigh, extLow, extTieB, extTieA, coreTie, extHighest],
        "board"
    );
    assert.equal(highestMatch?.plugin.id, "ext-override");
    assert.equal(highestMatch?.handler.tagName, "ext-override-board");

    // Equal priority: Core wins over External even with lexicographically larger ID.
    const coreMatch = resolveEntityHandler([inactiveHigh, extLow, extTieB, extTieA, coreTie], "board");
    assert.equal(coreMatch?.plugin.id, "z-core");
    assert.equal(coreMatch?.handler.tagName, "core-board-view");

    // Equal priority and origin: lexicographically smallest plugin ID wins deterministically.
    const idTieMatch = resolveEntityHandler([inactiveHigh, extLow, extTieB, extTieA], "board");
    assert.equal(idTieMatch?.plugin.id, "ext-a");
    assert.equal(idTieMatch?.handler.tagName, "ext-a-board");

    // Unmatched or empty directive returns null.
    assert.equal(resolveEntityHandler([extTieA], "unknown"), null);
    assert.equal(resolveEntityHandler([extTieA], ""), null);
});

test("resolveBlockHandler enforces STRAT-PLUGIN-019: explicit applies_to beats wildcard even at lower priority", () => {
    const wildcardHigh = makePlugin("wildcard-high", {
        blockHandlers: [
            { appliesTo: ["*"], directive: "card", priority: 500, tagName: "ext-wildcard-card" },
        ],
        origin: "core",
    });
    const explicitLow = makePlugin("explicit-low", {
        blockHandlers: [
            { appliesTo: ["board"], directive: "card", priority: 1, tagName: "ext-board-card" },
        ],
        origin: "external",
    });
    const explicitHigh = makePlugin("explicit-high", {
        blockHandlers: [
            { appliesTo: ["board", "sprint"], directive: "card", priority: 20, tagName: "ext-sprint-card" },
        ],
        origin: "external",
    });

    // Explicit entity match beats higher-priority wildcard match.
    const boardMatch = resolveBlockHandler([wildcardHigh, explicitLow], "board", "card");
    assert.equal(boardMatch?.plugin.id, "explicit-low");
    assert.equal(boardMatch?.matchedWildcard, false);

    // Among two explicit matches, higher priority wins.
    const higherExplicit = resolveBlockHandler([wildcardHigh, explicitLow, explicitHigh], "board", "card");
    assert.equal(higherExplicit?.plugin.id, "explicit-high");
    assert.equal(higherExplicit?.matchedWildcard, false);

    // Other entities fall back to wildcard handler cleanly.
    const fallbackMatch = resolveBlockHandler([wildcardHigh, explicitLow, explicitHigh], "document", "card");
    assert.equal(fallbackMatch?.plugin.id, "wildcard-high");
    assert.equal(fallbackMatch?.matchedWildcard, true);
});

test("mountNomPluginElement mounts custom Web Components, updates context, ref-counts stylesheets, and enforces epoch/active guards", async () => {
    const documentObject = createMockDocument();
    const globalObject = {
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    };
    const plugin = makePlugin("acme-kanban", {
        entityHandlers: [{ directive: "board", priority: 100, tagName: "acme-board-view" }],
        origin: "core",
    });
    const match = resolveEntityHandler([plugin], "board");
    assert.ok(match);

    const lifecycleEvents = [];
    const transport = {
        kind: "tauri",
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };
    const importModule = async () => ({
        registerNomComponents(scope) {
            if (scope.customElements.get("acme-board-view")) {
                return;
            }
            scope.customElements.define(
                "acme-board-view",
                class AcmeBoardView extends scope.HTMLElement {
                    setPluginContext(context) {
                        lifecycleEvents.push({
                            directive: context.nom.file.entity.directive,
                            phase: "mount",
                            pluginId: context.pluginId,
                            readOnly: context.nom.readOnly,
                        });
                        const heading = this.ownerDocument.createElement("div");
                        heading.className = "acme-board-title";
                        heading.textContent = `Board (${context.nom.readOnly ? "read" : "edit"})`;
                        this.replaceChildren(heading);
                    }

                    updateNomContext(nextNom) {
                        lifecycleEvents.push({
                            phase: "update",
                            readOnly: nextNom.readOnly,
                        });
                        const heading = this.ownerDocument.createElement("div");
                        heading.className = "acme-board-title";
                        heading.textContent = `Board (${nextNom.readOnly ? "read" : "edit"})`;
                        this.replaceChildren(heading);
                    }

                    disconnectedCallback() {
                        lifecycleEvents.push({ phase: "disconnect" });
                    }
                }
            );
        },
    });

    const containerA = documentObject.createElement("div");
    const containerB = documentObject.createElement("div");
    const baseNomContext = {
        activeSchema: null,
        detail: null,
        diagnostics: [],
        file: {
            deleted: [],
            entity: { blocks: [], directive: "board", fields: [], id: "1bOaRdId01" },
            nomVersion: "1.0.0",
        },
        readOnly: true,
    };

    let currentEpoch = true;
    let pluginActive = true;
    const handleA = await mountNomPluginElement(containerA, match, baseNomContext, {
        globalObject,
        importModule,
        isCurrentEpoch: () => currentEpoch,
        isPluginActive: () => pluginActive,
        transport,
    });
    const handleB = await mountNomPluginElement(containerB, match, baseNomContext, {
        globalObject,
        importModule,
        isCurrentEpoch: () => currentEpoch,
        isPluginActive: () => pluginActive,
        transport,
    });

    assert.ok(handleA && handleB);
    assert.equal(containerA.querySelector(".acme-board-title")?.textContent, "Board (read)");
    assert.equal(
        documentObject.head.querySelectorAll('[data-plugin-style="acme-kanban"]').length,
        1,
        "Stylesheet must be deduplicated via ref-counting across multiple mounts"
    );

    // Live context update re-renders via updateNomContext without recreating the host element.
    handleA.update({ ...baseNomContext, readOnly: false });
    assert.equal(containerA.querySelector(".acme-board-title")?.textContent, "Board (edit)");

    // Disposing first mount keeps stylesheet attached for second mount; disposing second removes it.
    handleA.dispose();
    assert.equal(documentObject.head.querySelectorAll('[data-plugin-style="acme-kanban"]').length, 1);
    handleB.dispose();
    assert.equal(documentObject.head.querySelectorAll('[data-plugin-style="acme-kanban"]').length, 0);
    assert.deepEqual(
        lifecycleEvents.map((entry) => entry.phase),
        ["mount", "mount", "update", "disconnect", "disconnect"]
    );

    // Stale vault epoch after async import aborts mount and cleans up stylesheet.
    let resolveDeferredImport;
    const staleContainer = documentObject.createElement("div");
    const stalePromise = mountNomPluginElement(staleContainer, match, baseNomContext, {
        globalObject,
        importModule: () =>
            new Promise((resolve) => {
                resolveDeferredImport = resolve;
            }),
        isCurrentEpoch: () => currentEpoch,
        isPluginActive: () => pluginActive,
        transport,
    });
    currentEpoch = false;
    resolveDeferredImport({});
    const staleHandle = await stalePromise;
    assert.equal(staleHandle, null, "Stale epoch must abort post-await mount");
    assert.equal(staleContainer.childNodes.length, 0);
    assert.equal(documentObject.head.querySelectorAll('[data-plugin-style="acme-kanban"]').length, 0);

    // Shell-managed plugin stylesheets are never duplicated or removed on handler dispose.
    currentEpoch = true;
    const shellLink = documentObject.createElement("link");
    shellLink.setAttribute("rel", "stylesheet");
    shellLink.setAttribute("href", "mock-plugin://acme-kanban/ui/acme-kanban.css");
    shellLink.setAttribute("data-plugin-style", "acme-kanban");
    documentObject.head.appendChild(shellLink);

    const shellStyledContainer = documentObject.createElement("div");
    const shellStyledHandle = await mountNomPluginElement(shellStyledContainer, match, baseNomContext, {
        globalObject,
        importModule,
        isCurrentEpoch: () => true,
        isPluginActive: () => true,
        transport,
    });
    assert.ok(shellStyledHandle);
    assert.equal(documentObject.head.querySelectorAll('[data-plugin-style="acme-kanban"]').length, 1);
    shellStyledHandle.dispose();
    assert.equal(
        documentObject.head.querySelectorAll('[data-plugin-style="acme-kanban"]').length,
        1,
        "Disposing handler must preserve shell-managed plugin stylesheet"
    );
});

test("resolveInactiveBlockHandler and resolveInactiveEntityHandler match inactive plugins with STRAT-PLUGIN-019 precedence", () => {
    const activeCore = makePlugin("active-core", {
        active: true,
        blockHandlers: [
            { appliesTo: ["*"], directive: "mermaid_diagram", priority: 500, tagName: "core-active-mermaid" },
        ],
        entityHandlers: [{ directive: "board", priority: 500, tagName: "core-active-board" }],
        origin: "core",
    });
    const disabledExtWildcard = makePlugin("ext-mermaid", {
        active: false,
        blockHandlers: [
            { appliesTo: ["*"], directive: "mermaid_diagram", priority: 200, tagName: "ext-mermaid-block" },
        ],
        enabled: false,
        name: "External Mermaid",
        origin: "external",
        status: "disabled_by_external_policy",
    });
    const disabledCoreWildcard = makePlugin("mermaid", {
        active: false,
        blockHandlers: [
            { appliesTo: ["*"], directive: "mermaid_diagram", priority: 100, tagName: "stratomicon-mermaid-block" },
        ],
        enabled: false,
        name: "Mermaid diagrams",
        origin: "core",
        status: "disabled",
    });
    const disabledExplicit = makePlugin("doc-mermaid", {
        active: false,
        blockHandlers: [
            { appliesTo: ["document"], directive: "mermaid_diagram", priority: 10, tagName: "doc-mermaid-block" },
        ],
        enabled: false,
        name: "Document Mermaid",
        origin: "external",
        status: "disabled",
    });
    const disabledEntity = makePlugin("kanban", {
        active: false,
        enabled: false,
        entityHandlers: [{ directive: "board", priority: 100, tagName: "kanban-board-view" }],
        name: "Kanban boards",
        origin: "external",
        status: "disabled_by_wasm",
    });

    const pool = [activeCore, disabledExtWildcard, disabledCoreWildcard, disabledExplicit, disabledEntity];

    // Active plugins are excluded; explicit entity match beats wildcard.
    const explicitBlockMatch = resolveInactiveBlockHandler(pool, "document", "mermaid_diagram");
    assert.equal(explicitBlockMatch?.plugin.id, "doc-mermaid");
    assert.equal(explicitBlockMatch?.matchedWildcard, false);

    // Non-document entity falls back to highest-priority wildcard inactive plugin.
    const wildcardBlockMatch = resolveInactiveBlockHandler(pool, "template", "mermaid_diagram");
    assert.equal(wildcardBlockMatch?.plugin.id, "ext-mermaid");
    assert.equal(wildcardBlockMatch?.plugin.status, "disabled_by_external_policy");
    assert.equal(wildcardBlockMatch?.matchedWildcard, true);

    // Inactive entity handler excludes active plugins and resolves inactive descriptor.
    const entityMatch = resolveInactiveEntityHandler(pool, "board");
    assert.equal(entityMatch?.plugin.id, "kanban");
    assert.equal(entityMatch?.plugin.status, "disabled_by_wasm");

    assert.equal(resolveInactiveBlockHandler([activeCore], "document", "mermaid_diagram"), null);
    assert.equal(resolveInactiveEntityHandler([activeCore], "board"), null);
});

test("mountNomPluginElement provides AbortSignal, resolveAssetUrl, lazy runtime teardown hooks, and re-acquires purged stylesheets", async () => {
    disposeAllLazyPluginRuntimes();
    const documentObject = createMockDocument();
    const globalObject = {
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    };
    const packageSha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const plugin = makePlugin("lazy-mermaid", {
        blockHandlers: [
            { appliesTo: ["*"], directive: "lazy_diagram", priority: 100, tagName: "lazy-diagram-block" },
        ],
        origin: "core",
        packageSha256,
    });
    const match = resolveBlockHandler([plugin], "document", "lazy_diagram");
    assert.ok(match);

    let receivedContext = null;
    let runtimeDisposeCount = 0;
    let runtimeTrimCount = 0;
    let signalAbortedBeforeDisconnect = false;

    const transport = {
        kind: "tauri",
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };
    const lazyModule = {
        disposePluginRuntime() {
            runtimeDisposeCount += 1;
        },
        registerNomComponents(scope) {
            if (scope.customElements.get("lazy-diagram-block")) {
                return;
            }
            scope.customElements.define(
                "lazy-diagram-block",
                class LazyDiagramBlock extends scope.HTMLElement {
                    setPluginContext(context) {
                        receivedContext = context;
                    }

                    disconnectedCallback() {
                        signalAbortedBeforeDisconnect = Boolean(receivedContext?.signal?.aborted);
                    }
                }
            );
        },
        trimPluginMemory() {
            runtimeTrimCount += 1;
        },
    };

    const container = documentObject.createElement("div");
    const handle = await mountNomPluginElement(
        container,
        match,
        { block: { children: [], directive: "lazy_diagram", id: "dIaG" }, readOnly: true },
        {
            globalObject,
            importModule: async () => lazyModule,
            isCurrentEpoch: () => true,
            isPluginActive: () => true,
            transport,
        }
    );

    assert.ok(handle);
    assert.ok(receivedContext?.signal instanceof AbortSignal);
    assert.equal(receivedContext.signal.aborted, false);
    assert.equal(
        receivedContext.resolveAssetUrl("ui/sandbox.html"),
        "mock-plugin://lazy-mermaid/ui/sandbox.html?v=0123456789ab"
    );
    assert.equal(receivedContext.resolveAssetUrl(""), null);
    assert.deepEqual(getTrackedLazyPluginIds(), ["lazy-mermaid"]);

    // Trim invokes trimPluginMemory without unloading the runtime.
    trimLazyPluginRuntimes();
    assert.equal(runtimeTrimCount, 1);
    assert.deepEqual(getTrackedLazyPluginIds(), ["lazy-mermaid"]);

    // Disposing mounted element aborts per-mount signal BEFORE disconnectedCallback.
    handle.dispose();
    assert.equal(receivedContext.signal.aborted, true);
    assert.equal(signalAbortedBeforeDisconnect, true);

    // Purging stylesheets and disposing lazy runtime synchronously aborts active mounts BEFORE disposePluginRuntime.
    const eventOrder = [];
    let orderedDisposeCount = 0;
    const orderedLazyModule = {
        disposePluginRuntime() {
            eventOrder.push("disposePluginRuntime");
            orderedDisposeCount += 1;
        },
        registerNomComponents(scope) {
            if (scope.customElements.get("lazy-ordered-block")) {
                return;
            }
            scope.customElements.define(
                "lazy-ordered-block",
                class LazyOrderedBlock extends scope.HTMLElement {
                    setPluginContext(context) {
                        this._ctx = context;
                        context.signal?.addEventListener("abort", () => eventOrder.push("signalAbort"), {
                            once: true,
                        });
                    }

                    disconnectedCallback() {
                        eventOrder.push("disconnectedCallback");
                    }
                }
            );
        },
        trimPluginMemory() {
            runtimeTrimCount += 1;
        },
    };
    const orderedMatch = resolveBlockHandler(
        [
            makePlugin("lazy-ordered", {
                blockHandlers: [
                    { appliesTo: ["*"], directive: "lazy_diagram", priority: 100, tagName: "lazy-ordered-block" },
                ],
                origin: "core",
                packageSha256,
            }),
        ],
        "document",
        "lazy_diagram"
    );
    const handle2 = await mountNomPluginElement(
        container,
        orderedMatch,
        { block: { children: [], directive: "lazy_diagram", id: "dIa2" }, readOnly: true },
        {
            globalObject,
            importModule: async () => orderedLazyModule,
            isCurrentEpoch: () => true,
            isPluginActive: () => true,
            transport,
        }
    );
    assert.equal(documentObject.head.querySelectorAll('[data-plugin-style="lazy-ordered"]').length, 1);
    purgePluginStylesheets(documentObject, "lazy-ordered");
    assert.equal(documentObject.head.querySelectorAll('[data-plugin-style="lazy-ordered"]').length, 0);
    assert.equal(disposeLazyPluginRuntime("lazy-ordered"), true);
    assert.equal(orderedDisposeCount, 1);
    assert.deepEqual(
        eventOrder,
        ["signalAbort", "disconnectedCallback", "disposePluginRuntime"],
        "disposeLazyPluginRuntime must synchronously abort and disconnect active mounts BEFORE disposePluginRuntime"
    );
    assert.equal(disposeLazyPluginRuntime("lazy-mermaid"), true);
    assert.equal(runtimeDisposeCount, 1);
    assert.deepEqual(getTrackedLazyPluginIds(), []);

    // Re-mounting after purge re-attaches stylesheet cleanly instead of reusing detached ref.
    const handle3 = await mountNomPluginElement(
        container,
        match,
        { block: { children: [], directive: "lazy_diagram", id: "dIa3" }, readOnly: true },
        {
            globalObject,
            importModule: async () => lazyModule,
            isCurrentEpoch: () => true,
            isPluginActive: () => true,
            transport,
        }
    );
    assert.equal(documentObject.head.querySelectorAll('[data-plugin-style="lazy-mermaid"]').length, 1);

    handle2?.dispose();
    handle3?.dispose();
    disposeAllLazyPluginRuntimes();
});

test("shared generation-safe stylesheet registry prevents cross-generation corruption and deduplicates file_views with nom_plugin_views", async () => {
    disposeAllLazyPluginRuntimes();
    const documentObject = createMockDocument();
    const globalObject = {
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    };
    const transport = {
        kind: "tauri",
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };
    documentObject.registerCustomElement(
        "dual-nom-block",
        class extends MockElement {
            setPluginContext() {}
        }
    );
    documentObject.registerCustomElement(
        "dual-file-viewer",
        class extends MockElement {
            setPluginContext() {}
        }
    );

    const dualPlugin = makePlugin("dual-plugin", {
        blockHandlers: [{ appliesTo: ["*"], directive: "dual_block", priority: 100, tagName: "dual-nom-block" }],
        fileHandlers: [{ extensions: [".dual"], mimeTypes: [], mode: "view", priority: 100 }],
        origin: "core",
        ui: { entry: "ui/dual.js", styles: "ui/shared.css", tagName: "dual-file-viewer" },
    });
    const match = resolveBlockHandler([dualPlugin], "document", "dual_block");
    const containerA = documentObject.createElement("div");
    const containerB = documentObject.createElement("div");
    const fileContainer1 = documentObject.createElement("div");
    const fileContainer2 = documentObject.createElement("div");

    // Mount A -> purge -> Mount B -> Mount A dispose MUST NOT decrement Mount B's live <link>.
    const mountA = await mountNomPluginElement(containerA, match, {}, {
        globalObject,
        importModule: async () => ({}),
        transport,
    });
    assert.equal(documentObject.head.querySelectorAll('[data-plugin-style="dual-plugin"]').length, 1);
    purgePluginStylesheets(documentObject, "dual-plugin");
    assert.equal(documentObject.head.querySelectorAll('[data-plugin-style="dual-plugin"]').length, 0);

    const mountB = await mountNomPluginElement(containerB, match, {}, {
        globalObject,
        importModule: async () => ({}),
        transport,
    });
    assert.equal(documentObject.head.querySelectorAll('[data-plugin-style="dual-plugin"]').length, 1);
    mountA?.dispose();
    assert.equal(
        documentObject.head.querySelectorAll('[data-plugin-style="dual-plugin"]').length,
        1,
        "stale Mount A dispose after purge must never detach Mount B's live stylesheet"
    );

    // Mounting two file_views tabs alongside Mount B shares one <link> and preserves it until all release.
    const openedDualFile = {
        fileName: "a.dual",
        handler: dualPlugin.fileHandlers[0],
        hasWasm: false,
        kind: "plugin_handled",
        pluginId: "dual-plugin",
        relativePath: "a.dual",
        sizeBytes: 42,
        syncRules: null,
        uiEntry: "ui/dual.js",
        uiStyles: "ui/shared.css",
        uiTagName: "dual-file-viewer",
        wasmEnabled: false,
    };
    const fileHost1 = await mountPluginHostView(fileContainer1, openedDualFile, {
        importModule: async () => ({}),
        plugin: dualPlugin,
        transport,
    });
    const fileHost2 = await mountPluginHostView(fileContainer2, openedDualFile, {
        importModule: async () => ({}),
        plugin: dualPlugin,
        transport,
    });
    assert.equal(
        documentObject.head.querySelectorAll('[data-plugin-style="dual-plugin"]').length,
        1,
        "nom_plugin_views and multiple file_views tabs must deduplicate into one shared <link>"
    );

    fileHost1.dispose();
    assert.equal(documentObject.head.querySelectorAll('[data-plugin-style="dual-plugin"]').length, 1);
    mountB?.dispose();
    assert.equal(
        documentObject.head.querySelectorAll('[data-plugin-style="dual-plugin"]').length,
        1,
        "disposing nom block must not unstyle still-open file_views tab"
    );
    fileHost2.dispose();
    assert.equal(documentObject.head.querySelectorAll('[data-plugin-style="dual-plugin"]').length, 0);
    disposeAllLazyPluginRuntimes();
});

test("mountPluginHostView passes AbortSignal, cleans up throwing setPluginContext, and fails closed when options.plugin is missing or mismatched", async () => {
    disposeAllLazyPluginRuntimes();
    const documentObject = createMockDocument();
    const transport = {
        kind: "http",
        async call() {
            return { ok: true };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
        resolveVaultFileUrl(relativePath) {
            return `mock-vault://${relativePath}`;
        },
    };

    let receivedSignal = null;
    let disconnectCount = 0;
    documentObject.registerCustomElement(
        "throwing-file-viewer",
        class extends MockElement {
            setPluginContext(ctx) {
                receivedSignal = ctx.signal;
                throw new Error("Context mount failure");
            }

            disconnectedCallback() {
                disconnectCount += 1;
            }
        }
    );

    const throwingContainer = documentObject.createElement("div");
    const throwingHandle = await mountPluginHostView(
        throwingContainer,
        {
            fileName: "broken.bin",
            handler: { extensions: [".bin"], mimeTypes: [], mode: "view", priority: 100 },
            hasWasm: false,
            kind: "plugin_handled",
            pluginId: "throwing-plugin",
            relativePath: "broken.bin",
            sizeBytes: 8,
            syncRules: null,
            uiEntry: "ui/viewer.js",
            uiStyles: "ui/viewer.css",
            uiTagName: "throwing-file-viewer",
            wasmEnabled: false,
        },
        {
            importModule: async () => ({}),
            plugin: { id: "throwing-plugin", origin: "core", permissions: ["file:read"] },
            transport,
        }
    );

    assert.ok(receivedSignal instanceof AbortSignal, "file_views must pass AbortSignal in context");
    assert.equal(receivedSignal.aborted, true, "throwing setPluginContext must abort per-mount signal");
    assert.equal(
        documentObject.head.querySelectorAll('[data-plugin-style="throwing-plugin"]').length,
        0,
        "throwing setPluginContext must release stylesheet"
    );
    assert.equal(
        disposeLazyPluginRuntime("throwing-plugin"),
        false,
        "throwing setPluginContext must unregister lazy mount entry"
    );
    const disconnectsAfterFail = disconnectCount;
    throwingHandle.dispose();
    assert.equal(
        disconnectCount,
        disconnectsAfterFail,
        "calling dispose() after failed setPluginContext must not re-disconnect cleared element"
    );

    // Missing or mismatched options.plugin must fail closed into sandboxed iframe with permissions: [].
    let capturedUnverifiedContext = null;
    let unverifiedImportCalled = false;
    const harness = createSandboxTestHarness({
        resolveModule() {
            return {};
        },
    });
    const origOnMounted = harness.onSandboxIframeMounted;
    const onIframeMounted = (info) => {
        origOnMounted(info);
        const frameDoc = harness.frames.at(-1).frameDocument;
        frameDoc.registerCustomElement(
            "unverified-file-viewer",
            class extends MockElement {
                setPluginContext(ctx) {
                    capturedUnverifiedContext = ctx;
                }
            }
        );
    };
    const unverifiedContainer = documentObject.createElement("div");
    const unverifiedHandle = await mountPluginHostView(
        unverifiedContainer,
        {
            fileName: "secret.pdf",
            handler: { extensions: [".pdf"], mimeTypes: [], mode: "view", priority: 100 },
            hasWasm: true,
            kind: "plugin_handled",
            pluginId: "unverified-plugin",
            relativePath: "secret.pdf",
            sizeBytes: 12,
            syncRules: { pluginId: "unverified-plugin", rules: {} },
            uiEntry: "ui/viewer.js",
            uiStyles: null,
            uiTagName: "unverified-file-viewer",
            wasmEnabled: true,
        },
        {
            fetchAssetText: harness.fetchPluginAssetText,
            globalObject: harness.globalObject,
            importModule: async () => {
                unverifiedImportCalled = true;
                return {};
            },
            onIframeMounted,
            plugin: { id: "other-plugin", origin: "core", permissions: ["file:read", "settings:write", "wasm:execute"] },
            transport,
        }
    );
    try {
        await unverifiedHandle.ready;
        await settleSandboxMessages();
        assert.equal(unverifiedImportCalled, false, "mismatched options.plugin must isolate in sandboxed iframe");
        assert.ok(capturedUnverifiedContext?.signal instanceof AbortSignal);
        await assert.rejects(
            () => capturedUnverifiedContext.settings.get("theme", { global: "global" }),
            (err) => err?.code === "permission_denied"
        );
        await assert.rejects(
            () => capturedUnverifiedContext.settings.set("k", "v", { bucket: "device" }),
            (err) => err?.code === "permission_denied"
        );
        await assert.rejects(
            () => capturedUnverifiedContext.transport.invokePluginCommand("unverified-plugin", "cmd"),
            (err) => err?.code === "permission_denied"
        );
    } finally {
        unverifiedHandle.dispose();
        await settleSandboxMessages(20);
        disposeAllLazyPluginRuntimes();
    }
});

test("disposeUnregisteredLazyModule preserves live shared runtimes and active mounts when another mount goes stale", async () => {
    disposeAllLazyPluginRuntimes();
    const documentObject = createMockDocument();
    const globalObject = {
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    };
    const transport = {
        kind: "tauri",
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };
    let runtimeDisposeCalls = 0;
    const sharedModule = {
        disposePluginRuntime() {
            runtimeDisposeCalls += 1;
        },
        registerNomComponents(scope) {
            if (!scope.customElements.get("shared-mermaid-block")) {
                scope.customElements.define(
                    "shared-mermaid-block",
                    class extends scope.HTMLElement {
                        setPluginContext() {}
                    }
                );
            }
        },
    };
    const plugin = makePlugin("shared-mermaid", {
        blockHandlers: [
            { appliesTo: ["*"], directive: "shared_diagram", priority: 100, tagName: "shared-mermaid-block" },
        ],
        origin: "core",
    });
    const match = resolveBlockHandler([plugin], "document", "shared_diagram");

    const liveContainer = documentObject.createElement("div");
    const liveHandle = await mountNomPluginElement(
        liveContainer,
        match,
        { block: { children: [], directive: "shared_diagram", id: "live1" } },
        { globalObject, importModule: async () => sharedModule, transport }
    );
    assert.ok(liveHandle);

    // Mount a second window whose epoch becomes stale mid-import: shared live runtime must NOT dispose!
    let resolveStaleImport;
    let windowBEpochCurrent = true;
    const staleContainer = documentObject.createElement("div");
    const stalePromise = mountNomPluginElement(
        staleContainer,
        match,
        { block: { children: [], directive: "shared_diagram", id: "stale1" } },
        {
            globalObject,
            importModule: () =>
                new Promise((resolve) => {
                    resolveStaleImport = resolve;
                }),
            isCurrentEpoch: () => windowBEpochCurrent,
            transport,
        }
    );
    windowBEpochCurrent = false;
    resolveStaleImport(sharedModule);
    const staleHandle = await stalePromise;
    assert.equal(staleHandle, null);
    assert.equal(
        runtimeDisposeCalls,
        0,
        "stale mount in another window must NEVER invoke disposePluginRuntime on a shared live runtime"
    );

    // Direct call with a fresh module belonging to a plugin that still has an active mount must also be ignored.
    let siblingDisposeCalls = 0;
    disposeUnregisteredLazyModule(
        {
            disposePluginRuntime() {
                siblingDisposeCalls += 1;
            },
        },
        "shared-mermaid"
    );
    assert.equal(
        siblingDisposeCalls,
        0,
        "disposeUnregisteredLazyModule must not dispose while pluginId still has active mounts"
    );

    // Truly unregistered module with no live mounts still disposes cleanly.
    let orphanDisposeCalls = 0;
    disposeUnregisteredLazyModule(
        {
            disposePluginRuntime() {
                orphanDisposeCalls += 1;
            },
        },
        "unmounted-plugin"
    );
    assert.equal(orphanDisposeCalls, 1);

    liveHandle.dispose();
    disposeAllLazyPluginRuntimes();
});

test("disposeStaleLazyPluginRuntimes disposes external lazy iframes and hookless mounts on packageSha256 or host-permission change", async () => {
    disposeAllLazyPluginRuntimes();
    const documentObject = createMockDocument();
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-block-reload": {
                registerNomComponents(scope) {
                    scope.customElements.define(
                        "ext-reload-block",
                        class extends MockElement {
                            setPluginContext() {}
                        }
                    );
                },
            },
        },
    });
    const transport = {
        kind: "tauri",
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };
    const extPlugin = makePlugin("ext-block-reload", {
        approvedHostPermissions: ["system_fs:read"],
        blockHandlers: [
            { appliesTo: ["*"], directive: "reload_block", priority: 100, tagName: "ext-reload-block" },
        ],
        origin: "external",
        packageSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    const match = resolveBlockHandler([extPlugin], "document", "reload_block");
    const containerA = documentObject.createElement("div");
    const handleA = await mountNomPluginElement(containerA, match, {}, {
        fetchAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });
    assert.ok(handleA);
    assert.ok(containerA.querySelector("iframe"));

    // Package SHA change disposes external iframe mount even without disposePluginRuntime export.
    const disposedOnSha = disposeStaleLazyPluginRuntimes(
        new Map([["ext-block-reload", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]]),
        new Map([["ext-block-reload", "system_fs:read"]])
    );
    assert.deepEqual(disposedOnSha, ["ext-block-reload"]);
    assert.equal(
        containerA.querySelector("iframe"),
        null,
        "external lazy iframe must unmount when packageSha256 changes"
    );

    // Remount and test approvedHostPermissions change with same packageSha256.
    const containerB = documentObject.createElement("div");
    const handleB = await mountNomPluginElement(containerB, match, {}, {
        fetchAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });
    assert.ok(handleB);
    assert.ok(containerB.querySelector("iframe"));

    const disposedOnPerms = disposeStaleLazyPluginRuntimes(
        new Map([["ext-block-reload", extPlugin.packageSha256]]),
        new Map([["ext-block-reload", ""]])
    );
    assert.deepEqual(disposedOnPerms, ["ext-block-reload"]);
    assert.equal(
        containerB.querySelector("iframe"),
        null,
        "external lazy iframe must unmount when approvedHostPermissions change"
    );

    disposeAllLazyPluginRuntimes();
});

test("mountSandboxedNomPluginElement forwards post-update RPCs to fresh update() callbacks", async () => {
    disposeAllLazyPluginRuntimes();
    const documentObject = createMockDocument();
    const invokedLog = [];
    let latestNomProxy = null;

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-callback-fresh": {
                registerNomComponents(scope) {
                    scope.customElements.define(
                        "ext-fresh-block",
                        class extends MockElement {
                            setPluginContext(ctx) {
                                latestNomProxy = ctx.nom;
                            }

                            updateNomContext(nextNom) {
                                latestNomProxy = nextNom;
                            }
                        }
                    );
                },
            },
        },
    });
    const transport = {
        kind: "tauri",
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };
    const extPlugin = makePlugin("ext-callback-fresh", {
        blockHandlers: [
            { appliesTo: ["*"], directive: "fresh_block", priority: 100, tagName: "ext-fresh-block" },
        ],
        origin: "external",
    });
    const match = resolveBlockHandler([extPlugin], "document", "fresh_block");
    const container = documentObject.createElement("div");

    const handle = await mountNomPluginElement(
        container,
        match,
        {
            block: { children: [], directive: "fresh_block", id: "blk1" },
            onMutateBlock: (block) => invokedLog.push({ generation: 1, id: block?.id }),
            onNavigateEntity: (entityId) => invokedLog.push({ entityId, generation: 1 }),
        },
        {
            fetchAssetText: harness.fetchPluginAssetText,
            globalObject: harness.globalObject,
            onIframeMounted: harness.onSandboxIframeMounted,
            transport,
        }
    );
    try {
        await settleSandboxMessages(25);
        assert.ok(latestNomProxy, "sandboxed block component must receive nom proxy");

        handle.update({
            block: { children: [], directive: "fresh_block", id: "blk2" },
            onMutateBlock: (block) => invokedLog.push({ generation: 2, id: block?.id }),
            onNavigateEntity: (entityId) => invokedLog.push({ entityId, generation: 2 }),
        });
        await settleSandboxMessages(25);

        await latestNomProxy.onMutateBlock({ children: [], directive: "fresh_block", id: "blk2" });
        await latestNomProxy.onNavigateEntity("4wElC0mE1a");
        await settleSandboxMessages(15);

        assert.deepEqual(
            invokedLog,
            [
                { generation: 2, id: "blk2" },
                { entityId: "4wElC0mE1a", generation: 2 },
            ],
            "post-update RPCs must invoke fresh closures passed to handle.update(), not stale mount closures"
        );
    } finally {
        handle?.dispose();
        await settleSandboxMessages(20);
        disposeAllLazyPluginRuntimes();
    }
});

test("mountNomPluginElement prevents double disconnectedCallback on native Custom Elements, isolates updateNomContext throws, and uses isPluginActive", async () => {
    disposeAllLazyPluginRuntimes();
    const documentObject = createMockDocument();
    const globalObject = {
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    };
    const transport = {
        kind: "tauri",
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };

    // Simulate a native browser container whose removeChild triggers native Custom Element disconnectedCallback.
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);
    const originalRemoveChild = container.removeChild.bind(container);
    container.removeChild = (child) => {
        const wasConnected = child.isConnected;
        const removed = originalRemoveChild(child);
        if (wasConnected && typeof child.disconnectedCallback === "function") {
            child.disconnectedCallback();
        }
        return removed;
    };

    let disconnectCalls = 0;
    const nativeModule = {
        registerNomComponents(scope) {
            if (!scope.customElements.get("native-ce-block")) {
                scope.customElements.define(
                    "native-ce-block",
                    class extends scope.HTMLElement {
                        setPluginContext() {}

                        updateNomContext() {
                            throw new Error("Simulated render crash");
                        }

                        disconnectedCallback() {
                            disconnectCalls += 1;
                        }
                    }
                );
            }
        },
    };

    // Plugin without explicit boolean `active` (enabled: true, status: "active") must match via isPluginActive().
    const pluginWithoutActiveFlag = {
        blockHandlers: [
            { appliesTo: ["*"], directive: "native_block", priority: 100, tagName: "native-ce-block" },
        ],
        enabled: true,
        id: "native-ce-plugin",
        name: "Native CE",
        origin: "core",
        permissions: [],
        status: "active",
        ui: { entry: "ui/native.js", styles: null, tagName: null },
    };
    const disabledWithoutActiveFlag = {
        ...pluginWithoutActiveFlag,
        enabled: false,
        id: "disabled-no-flag",
        status: "disabled",
    };
    assert.equal(resolveBlockHandler([disabledWithoutActiveFlag], "document", "native_block"), null);
    const match = resolveBlockHandler([pluginWithoutActiveFlag], "document", "native_block");
    assert.equal(match?.plugin.id, "native-ce-plugin");

    const handle = await mountNomPluginElement(container, match, { readOnly: true }, {
        globalObject,
        importModule: async () => nativeModule,
        transport,
    });
    assert.ok(handle);

    // Throwing updateNomContext must be caught cleanly.
    assert.doesNotThrow(() => handle.update({ readOnly: false }));

    // Disposing a natively connected Custom Element must invoke disconnectedCallback ONCE, not twice.
    handle.dispose();
    assert.equal(
        disconnectCalls,
        1,
        "natively connected Custom Element must not receive double disconnectedCallback on dispose"
    );

    disposeAllLazyPluginRuntimes();
});

test("acquirePluginStylesheet uses O(1) refMap fast path without rescanning head children on repeat mounts", () => {
    const documentObject = createMockDocument();
    let headChildrenReads = 0;
    const realChildren = documentObject.head.childNodes;
    Object.defineProperty(documentObject.head, "children", {
        configurable: true,
        get() {
            headChildrenReads += 1;
            return realChildren;
        },
    });

    const first = acquirePluginStylesheet(
        documentObject,
        "fast-style-plugin",
        "mock-plugin://fast-style-plugin/ui/style.css"
    );
    const readsAfterFirst = headChildrenReads;
    const second = acquirePluginStylesheet(
        documentObject,
        "fast-style-plugin",
        "mock-plugin://fast-style-plugin/ui/style.css"
    );
    assert.equal(
        headChildrenReads,
        readsAfterFirst,
        "repeat acquirePluginStylesheet must hit refMap fast path without scanning head.children"
    );

    first.release();
    second.release();
});

test("nom_views and file_views reject ReDoS/oversized tags, preserve merged context on incremental update, delegate element/ready getters, and guard stale Core mounts", async () => {
    disposeAllLazyPluginRuntimes();
    const documentObject = createMockDocument();
    const transport = {
        kind: "tauri",
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };

    // 1. ReDoS-hardened CUSTOM_ELEMENT_TAG_PATTERN + MAX_CUSTOM_ELEMENT_TAG_CHARS = 128.
    const pathologicalTag = `a${"-".repeat(25_000)}!`;
    const oversizedValidTag = `a-${"b".repeat(127)}`; // 129 chars > 128
    assert.equal(oversizedValidTag.length, 129);
    const startMs = Date.now();
    for (const badTag of [pathologicalTag, oversizedValidTag]) {
        const badPlugin = makePlugin("ext-bad-tag", {
            blockHandlers: [{ appliesTo: ["*"], directive: "bad", priority: 100, tagName: badTag }],
            origin: "core",
        });
        const badContainer = documentObject.createElement("div");
        const nomResult = await mountNomPluginElement(
            badContainer,
            { handler: badPlugin.blockHandlers[0], plugin: badPlugin },
            {},
            { importModule: async () => ({}), transport }
        );
        assert.equal(nomResult, null, `nom_views must reject invalid/oversized tag length ${badTag.length}`);

        let importCalled = 0;
        const fileContainer = documentObject.createElement("div");
        const fileResult = await mountPluginHostView(
            fileContainer,
            {
                fileName: "a.bin",
                handler: { extensions: ["bin"], mimeTypes: [], mode: "view", priority: 100 },
                pluginId: "core-bad-tag",
                relativePath: "a.bin",
                sizeBytes: 1,
                uiEntry: "ui/viewer.js",
                uiTagName: badTag,
            },
            {
                importModule: async () => {
                    importCalled += 1;
                    return {};
                },
                plugin: { id: "core-bad-tag", origin: "core", permissions: [] },
                transport,
            }
        );
        assert.equal(importCalled, 0, "file_views must reject invalid/oversized tag before import");
        fileResult.dispose();
    }
    assert.ok(Date.now() - startMs < 500, "pathological tag validation must finish without quadratic backtracking");

    // 2. Entry isStale() guard skips Core stylesheet acquisition and importModule in both nom_views and file_views.
    const staleHeadCountBefore = documentObject.head.childNodes.length;
    let staleNomImports = 0;
    const staleNomPlugin = makePlugin("core-stale-nom", {
        blockHandlers: [{ appliesTo: ["*"], directive: "stale", priority: 100, tagName: "stale-nom-el" }],
        origin: "core",
        ui: { entry: "ui/stale.js", styles: "ui/stale.css", tagName: null },
    });
    const staleNomResult = await mountNomPluginElement(
        documentObject.createElement("div"),
        { handler: staleNomPlugin.blockHandlers[0], plugin: staleNomPlugin },
        {},
        {
            importModule: async () => {
                staleNomImports += 1;
                return {};
            },
            isCurrentEpoch: () => false,
            transport,
        }
    );
    assert.equal(staleNomResult, null);
    assert.equal(staleNomImports, 0, "stale Core nom mount must not call importModule");
    assert.equal(
        documentObject.head.childNodes.length,
        staleHeadCountBefore,
        "stale Core nom mount must not acquire stylesheet"
    );

    let staleFileImports = 0;
    const staleFileHandle = await mountPluginHostView(
        documentObject.createElement("div"),
        {
            fileName: "stale.pdf",
            handler: { extensions: ["pdf"], mimeTypes: [], mode: "view", priority: 100 },
            pluginId: "core-stale-file",
            relativePath: "stale.pdf",
            sizeBytes: 10,
            uiEntry: "ui/viewer.js",
            uiStyles: "ui/viewer.css",
            uiTagName: "stale-file-el",
        },
        {
            importModule: async () => {
                staleFileImports += 1;
                return {};
            },
            isPluginActive: () => false,
            plugin: { id: "core-stale-file", origin: "core", permissions: [] },
            transport,
        }
    );
    assert.equal(staleFileImports, 0, "stale Core file mount must not call importModule");
    assert.equal(
        documentObject.head.childNodes.length,
        staleHeadCountBefore,
        "stale Core file mount must not acquire stylesheet"
    );
    staleFileHandle.dispose();

    // 3. Mismatched options.plugin.packageSha256 must not leak into resolved entryUrl (uses targetPlugin.packageSha256).
    const requestedUrls = [];
    const mismatchHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-file-mismatch": {},
        },
    });
    const mismatchHandle = await mountPluginHostView(
        documentObject.createElement("div"),
        {
            fileName: "doc.ext",
            handler: { extensions: ["ext"], mimeTypes: [], mode: "view", priority: 100 },
            pluginId: "ext-file-mismatch",
            relativePath: "doc.ext",
            sizeBytes: 12,
            uiEntry: "ui/viewer.js",
            uiTagName: "ext-file-viewer",
        },
        {
            fetchAssetText: async (url) => {
                requestedUrls.push(url);
                return "export {};";
            },
            globalObject: mismatchHarness.globalObject,
            onIframeMounted: mismatchHarness.onSandboxIframeMounted,
            plugin: {
                id: "other-plugin-id",
                origin: "core",
                packageSha256: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
                permissions: ["file:read"],
            },
            transport,
        }
    );
    await mismatchHandle.ready;
    assert.equal(
        requestedUrls.some((url) => url.includes("deadbeef")),
        false,
        "mismatched options.plugin packageSha256 must not leak into asset query string"
    );
    const fileElementDescriptor = Object.getOwnPropertyDescriptor(mismatchHandle, "element");
    const fileReadyDescriptor = Object.getOwnPropertyDescriptor(mismatchHandle, "ready");
    assert.equal(typeof fileElementDescriptor?.get, "function", "file_views handle.element must be a delegating getter");
    assert.equal(typeof fileReadyDescriptor?.get, "function", "file_views handle.ready must be a delegating getter");
    mismatchHandle.dispose();

    // 4. Incremental handle.update() on sandboxed nom_views forwards merged context without wiping omitted fields,
    //    and handle.element is a delegating getter.
    const receivedSnapshots = [];
    const nomHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-incremental-nom": {
                registerNomComponents(scope) {
                    scope.customElements.define(
                        "ext-incremental-block",
                        class extends MockElement {
                            setPluginContext(ctx) {
                                receivedSnapshots.push({
                                    blockId: ctx.nom.block?.id ?? null,
                                    detailTitle: ctx.nom.detail?.title ?? null,
                                    isEditing: ctx.nom.isEditing,
                                });
                            }

                            updateNomContext(nextNom) {
                                receivedSnapshots.push({
                                    blockId: nextNom.block?.id ?? null,
                                    detailTitle: nextNom.detail?.title ?? null,
                                    isEditing: nextNom.isEditing,
                                });
                            }
                        }
                    );
                },
            },
        },
    });
    const extIncrementalPlugin = makePlugin("ext-incremental-nom", {
        blockHandlers: [
            { appliesTo: ["*"], directive: "inc_block", priority: 100, tagName: "ext-incremental-block" },
        ],
        origin: "external",
    });
    const incMatch = resolveBlockHandler([extIncrementalPlugin], "document", "inc_block");
    const incHandle = await mountNomPluginElement(
        documentObject.createElement("div"),
        incMatch,
        {
            block: { children: [], directive: "inc_block", id: "blk-keep" },
            detail: { entityDirective: "document", entityId: "ent1234567", revision: "r1", title: "Kept Title" },
            isEditing: false,
        },
        {
            fetchAssetText: nomHarness.fetchPluginAssetText,
            globalObject: nomHarness.globalObject,
            onIframeMounted: nomHarness.onSandboxIframeMounted,
            transport,
        }
    );
    try {
        await settleSandboxMessages(25);
        const nomElementDescriptor = Object.getOwnPropertyDescriptor(incHandle, "element");
        assert.equal(typeof nomElementDescriptor?.get, "function", "nom_views handle.element must be a delegating getter");

        // Incremental update omitting block and detail must preserve them in the merged snapshot.
        incHandle.update({ isEditing: true });
        await settleSandboxMessages(25);

        assert.equal(receivedSnapshots.length, 2);
        assert.deepEqual(receivedSnapshots[1], {
            blockId: "blk-keep",
            detailTitle: "Kept Title",
            isEditing: true,
        });
    } finally {
        incHandle?.dispose();
        await settleSandboxMessages(20);
        disposeAllLazyPluginRuntimes();
    }
});

test("mountNomPluginElement mounts cached Core Web Components synchronously and withRetainedPluginStylesheets prevents stylesheet churn", async () => {
    const documentObject = createMockDocument();
    const globalObject = {
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    };
    const plugin = makePlugin("core-sync-fastpath", {
        blockHandlers: [
            { appliesTo: ["*"], directive: "sync_card", priority: 100, tagName: "core-sync-card" },
        ],
        origin: "core",
    });
    const match = resolveBlockHandler([plugin], "document", "sync_card");
    assert.ok(match);

    let importCalls = 0;
    const importModule = async () => {
        importCalls += 1;
        return {
            registerNomComponents(scope) {
                if (scope.customElements.get("core-sync-card")) {
                    return;
                }
                scope.customElements.define(
                    "core-sync-card",
                    class CoreSyncCard extends scope.HTMLElement {
                        setPluginContext(context) {
                            const span = this.ownerDocument.createElement("span");
                            span.className = "sync-card-body";
                            span.textContent = String(context.nom.block?.id ?? "");
                            this.replaceChildren(span);
                        }
                    }
                );
            },
        };
    };
    const transport = {
        kind: "tauri",
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };
    const nomContext = {
        block: { children: [], directive: "sync_card", id: "blk-sync-1" },
        readOnly: true,
    };

    const firstContainer = documentObject.createElement("div");
    const firstHandle = await mountNomPluginElement(firstContainer, match, nomContext, {
        globalObject,
        importModule,
        isCurrentEpoch: () => true,
        isPluginActive: () => true,
        transport,
    });
    assert.ok(firstHandle);
    assert.equal(importCalls, 1);

    const styleLinkBefore = documentObject.head.querySelector('[data-plugin-style="core-sync-fastpath"]');
    assert.ok(styleLinkBefore, "initial mount must attach stylesheet link");

    // Re-mounting the same Core module inside withRetainedPluginStylesheets must keep the exact
    // same <link> element attached and populate the replacement container synchronously before await.
    const secondContainer = documentObject.createElement("div");
    let secondPromise = null;
    withRetainedPluginStylesheets(documentObject, () => {
        firstHandle.dispose();
        assert.equal(
            documentObject.head.querySelector('[data-plugin-style="core-sync-fastpath"]'),
            styleLinkBefore,
            "retained scope must keep stylesheet attached across synchronous dispose-before-remount"
        );
        secondPromise = mountNomPluginElement(secondContainer, match, nomContext, {
            globalObject,
            importModule,
            isCurrentEpoch: () => true,
            isPluginActive: () => true,
            transport,
        });
        assert.equal(
            secondContainer.querySelector(".sync-card-body")?.textContent,
            "blk-sync-1",
            "cached Core handler must render synchronously before awaiting mountNomPluginElement"
        );
    });

    const secondHandle = await secondPromise;
    assert.ok(secondHandle);
    assert.equal(importCalls, 1, "cached Core module must not re-invoke importModule");
    assert.equal(
        documentObject.head.querySelector('[data-plugin-style="core-sync-fastpath"]'),
        styleLinkBefore,
        "retained stylesheet <link> instance must survive synchronous dispose+remount unchanged"
    );

    // Disposing inside withRetainedPluginStylesheets without re-acquiring must remove <link> at scope exit.
    withRetainedPluginStylesheets(documentObject, () => {
        secondHandle.dispose();
        assert.equal(
            documentObject.head.querySelector('[data-plugin-style="core-sync-fastpath"]'),
            styleLinkBefore,
            "link remains attached until retention scope exits"
        );
    });
    assert.equal(
        documentObject.head.querySelector('[data-plugin-style="core-sync-fastpath"]'),
        null,
        "link with zero refs must be removed synchronously when retention scope exits"
    );
    disposeAllLazyPluginRuntimes();
});

test("nom_views and file_views guard read-only mutations, forward bridge diagnostics/isModalOpen, dispose media Blob URLs, and log Core errors", async (t) => {
    const documentObject = createMockDocument();
    const loggedErrors = [];
    const baseTransport = {
        kind: "tauri",
        async pluginLogEvent(pluginId, level, event, fields, message) {
            loggedErrors.push({ event, fields, level, message, pluginId });
            return { recorded: true };
        },
        async pluginReadVaultFileBase64() {
            return {
                bytesBase64: "iVBORw0KGgo=",
                mimeType: "image/png",
                sizeBytes: 8,
            };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };

    // 1. Core nom_views import failure logs structured error via createPluginLogApi.
    const coreMatch = {
        handler: { appliesTo: ["*"], directive: "demo::broken", priority: 100, tagName: "demo-broken-block" },
        matchedWildcard: true,
        plugin: makePlugin("app-core-broken", { origin: "core", ui: { entry: "ui/broken.js", styles: null } }),
    };
    const importFailResult = await mountNomPluginElement(
        documentObject.createElement("div"),
        coreMatch,
        { block: { children: [], directive: "demo::broken", id: "b1" }, readOnly: false },
        {
            globalObject: { HTMLElement: MockElement, customElements: documentObject.customElements },
            importModule: async () => {
                throw new Error("Syntax failure in core module");
            },
            transport: /** @type {any} */ (baseTransport),
        }
    );
    assert.equal(importFailResult, null);
    assert.equal(
        loggedErrors.some((entry) => entry.event === "nom_view.import_failed" && entry.level === "error"),
        true,
        "Core nom_views import failure must log nom_view.import_failed"
    );

    // 2. Core nom_views mount failure logs structured error and rethrows.
    const mountFailMatch = {
        handler: { appliesTo: ["*"], directive: "demo::throw", priority: 100, tagName: "demo-throw-block" },
        matchedWildcard: true,
        plugin: makePlugin("app-core-throw", { origin: "core", ui: { entry: "ui/throw.js", styles: null } }),
    };
    await assert.rejects(
        () =>
            mountNomPluginElement(
                documentObject.createElement("div"),
                mountFailMatch,
                { block: { children: [], directive: "demo::throw", id: "b2" }, readOnly: false },
                {
                    globalObject: { HTMLElement: MockElement, customElements: documentObject.customElements },
                    importModule: async () => ({
                        registerNomComponents() {
                            throw new Error("Custom element registration crashed");
                        },
                    }),
                    transport: /** @type {any} */ (baseTransport),
                }
            ),
        /Custom element registration crashed/
    );
    assert.equal(
        loggedErrors.some((entry) => entry.event === "nom_view.mount_failed" && entry.level === "error"),
        true,
        "Core nom_views mount failure must log nom_view.mount_failed"
    );

    // 3. Core file_views passes { globalObject, signal } to createScopedPluginFilesApi so media Blob URLs
    //    are revoked on dispose(), and logs Core mount/import errors.
    const createdBlobUrls = [];
    const revokedBlobUrls = [];
    let blobSeq = 0;
    const fileGlobal = {
        Blob: class FakeBlob {
            constructor(parts, options) {
                this.parts = parts;
                this.type = options?.type ?? "";
            }
        },
        HTMLElement: MockElement,
        URL: {
            createObjectURL() {
                blobSeq += 1;
                const url = `blob:file-view-media-${blobSeq}`;
                createdBlobUrls.push(url);
                return url;
            },
            revokeObjectURL(url) {
                revokedBlobUrls.push(url);
            },
        },
        atob: (b64) => Buffer.from(b64, "base64").toString("binary"),
        customElements: documentObject.customElements,
    };
    let capturedFilesApi = null;
    if (!documentObject.customElements.get("core-media-blob-viewer")) {
        class CoreMediaBlobViewer extends MockElement {
            setPluginContext(ctx) {
                capturedFilesApi = ctx.files;
            }
        }
        documentObject.customElements.define("core-media-blob-viewer", CoreMediaBlobViewer);
    }
    const fileHandle = await mountPluginHostView(
        documentObject.createElement("div"),
        /** @type {any} */ ({
            fileName: "sample.png",
            handler: { extensions: [".png"], mimeTypes: ["image/png"], mode: "view", priority: 100 },
            hasWasm: false,
            kind: "plugin_handled",
            pluginId: "app-core-media-blob",
            relativePath: "assets/sample.png",
            sizeBytes: 8,
            uiEntry: "ui/viewer.js",
            uiTagName: "core-media-blob-viewer",
            wasmEnabled: false,
        }),
        {
            globalObject: /** @type {any} */ (fileGlobal),
            importModule: async () => ({}),
            plugin: makePlugin("app-core-media-blob", {
                origin: "core",
                permissions: ["file:read"],
                ui: { entry: "ui/viewer.js", styles: null },
            }),
            transport: /** @type {any} */ (baseTransport),
        }
    );
    assert.equal(capturedFilesApi !== null, true);
    const mediaPool = capturedFilesApi.createMediaUrlPool();
    const resolvedMedia = await mediaPool.acquire({
        kind: "vault",
        relativePath: "assets/sample.png",
    });
    assert.equal(typeof resolvedMedia?.url, "string");
    assert.equal(createdBlobUrls.length, 1);
    fileHandle.dispose();
    assert.deepEqual(
        revokedBlobUrls,
        createdBlobUrls,
        "disposing file_views mount must abort files signal and revoke media Blob URLs"
    );

    const fileFailHandle = await mountPluginHostView(
        documentObject.createElement("div"),
        /** @type {any} */ ({
            fileName: "bad.png",
            handler: { extensions: [".png"], mimeTypes: ["image/png"], mode: "view", priority: 100 },
            hasWasm: false,
            kind: "plugin_handled",
            pluginId: "app-core-file-fail",
            relativePath: "assets/bad.png",
            sizeBytes: 8,
            uiEntry: "ui/bad.js",
            uiTagName: "core-media-blob-viewer",
            wasmEnabled: false,
        }),
        {
            globalObject: /** @type {any} */ (fileGlobal),
            importModule: async () => {
                throw new Error("Core file viewer import failed");
            },
            plugin: makePlugin("app-core-file-fail", {
                origin: "core",
                permissions: ["file:read"],
                ui: { entry: "ui/bad.js", styles: null },
            }),
            transport: /** @type {any} */ (baseTransport),
        }
    );
    fileFailHandle.dispose();
    assert.equal(
        loggedErrors.some((entry) => entry.event === "file_view.mount_failed" && entry.level === "error"),
        true,
        "Core file_views import/mount failure must log file_view.mount_failed"
    );

    // 4. External sandboxed nom_entity rejects onMutateFile in readOnly mode with permission_denied
    //    and reports denials through forwarded onBridgeDiagnostic + respects forwarded isModalOpen.
    let capturedExternalNom = null;
    let fileMutateCalls = 0;
    const bridgeDiagnostics = createPluginBridgeDiagnosticsCollector();
    const harness = createSandboxTestHarness({
        resolveModule() {
            return {
                registerNomComponents(win) {
                    if (!win.customElements.get("ext-ro-entity")) {
                        class ExtRoEntity extends win.HTMLElement {
                            setPluginContext(ctx) {
                                capturedExternalNom = ctx.nom;
                            }
                        }
                        win.customElements.define("ext-ro-entity", ExtRoEntity);
                    }
                },
            };
        },
        testContext: t,
    });
    const extEntityMatch = {
        handler: { directive: "ext-ro::board", priority: 100, tagName: "ext-ro-entity" },
        plugin: makePlugin("ext-ro", {
            origin: "external",
            permissions: [],
            ui: { entry: "ui/ext-ro.js", styles: null },
        }),
    };
    const extContainer = documentObject.createElement("div");
    documentObject.body.appendChild(extContainer);
    const extHandle = await mountNomPluginElement(
        extContainer,
        extEntityMatch,
        /** @type {any} */ ({
            file: { deleted: [], entity: { blocks: [], directive: "ext-ro::board", fields: [], id: "1bOaRdRo01" }, nomVersion: "1.0.0" },
            onMutateFile: () => {
                fileMutateCalls += 1;
                return true;
            },
            readOnly: true,
        }),
        {
            fetchAssetText: async () => "export function registerNomComponents() {}",
            globalObject: harness.globalObject,
            isModalOpen: () => true,
            onBridgeDiagnostic: bridgeDiagnostics,
            onIframeMounted: harness.onSandboxIframeMounted,
            transport: /** @type {any} */ (baseTransport),
        }
    );
    assert.ok(extHandle);
    t.after(() => extHandle.dispose());
    await settleSandboxMessages();
    assert.ok(capturedExternalNom);

    await assert.rejects(
        () =>
            capturedExternalNom.onMutateFile({
                deleted: [],
                entity: { blocks: [], directive: "ext-ro::board", fields: [], id: "1bOaRdRo01" },
                nomVersion: "1.0.0",
            }),
        (error) => error?.code === "permission_denied",
        "nom.mutateFile must reject with permission_denied when readOnly is true"
    );
    assert.equal(fileMutateCalls, 0);
    const diagSnap = bridgeDiagnostics.getSnapshot();
    assert.equal(
        diagSnap.entries.some((entry) => entry.method === "nom.mutateFile" && entry.status === "denied"),
        true,
        "nom_views must forward onBridgeDiagnostic into external sandbox dispatcher"
    );
    disposeAllLazyPluginRuntimes();
});

test("mountNomPluginElement emits optional Core mountMs trace diagnostic and forwards handle.trimMemory to defineNomElement", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const fakeGlobal = {
        HTMLElement: doc.createElement("div").constructor,
        customElements: doc.customElements,
    };
    let nowMs = 5_000;
    const traces = [];
    let trimCount = 0;

    const corePlugin = {
        active: true,
        blockHandlers: [{ appliesTo: ["*"], directive: "app-trace::card", priority: 100, tagName: "strat-trace-nom-card" }],
        enabled: true,
        entityHandlers: [],
        id: "app-trace",
        name: "Trace Core",
        origin: "core",
        packageSha256: "f".repeat(64),
        permissions: ["file:read"],
        status: "active",
        ui: { entry: "ui/trace_card.js" },
    };
    const match = {
        handler: corePlugin.blockHandlers[0],
        matchedWildcard: true,
        plugin: corePlugin,
    };
    const handle = await mountNomPluginElement(
        container,
        /** @type {any} */ (match),
        /** @type {any} */ ({
            block: { attributes: {}, children: [], directive: "app-trace::card", id: "1cArDtRc01" },
            readOnly: false,
        }),
        {
            globalObject: /** @type {any} */ (fakeGlobal),
            importModule: async () => {
                nowMs += 24;
                return {
                    registerNomComponents(targetGlobal, uiKit) {
                        uiKit.dom.defineNomElement(
                            "strat-trace-nom-card",
                            {
                                mount() {
                                    return {
                                        trimMemory() {
                                            trimCount += 1;
                                        },
                                    };
                                },
                            },
                            targetGlobal
                        );
                    },
                };
            },
            logDiagnostic: (level, tag, eventName, fields) => {
                traces.push({ eventName, fields, level, tag });
            },
            now: () => nowMs,
            transport: /** @type {any} */ ({
                kind: "tauri",
                resolvePluginAssetUrl: (id, rel) => `plugin://${id}/${rel}`,
            }),
        }
    );
    assert.ok(handle);
    t.after(() => {
        handle.dispose();
        disposeAllLazyPluginRuntimes();
    });

    assert.equal(traces.length, 1);
    assert.equal(traces[0].level, "trace");
    assert.equal(traces[0].tag, "nom");
    assert.equal(traces[0].eventName, "nom_view.mounted");
    assert.equal(traces[0].fields?.mountMs, 24);
    assert.equal(traces[0].fields?.pluginId, "app-trace");

    handle.trimMemory();
    assert.equal(trimCount, 1, "nom_views handle.trimMemory must invoke StratomiconNomElement.trimMemory");
});
