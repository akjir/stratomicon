// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and lifecycle tests for `STRAT-PLUGIN 0.3.0` `.nom` entity and block Web Component
 * resolution (`STRAT-PLUGIN-019`) and host mounting (`frontend/nom_plugin_views.js`).
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    disposeAllLazyPluginRuntimes,
    disposeLazyPluginRuntime,
    getTrackedLazyPluginIds,
    trimLazyPluginRuntimes,
} from "../../frontend/lazy_plugin_runtime.js";
import {
    mountNomPluginElement,
    purgePluginStylesheets,
    resolveBlockHandler,
    resolveEntityHandler,
    resolveInactiveBlockHandler,
    resolveInactiveEntityHandler,
} from "../../frontend/nom_plugin_views.js";
import { MockElement, createMockDocument } from "./helpers/mock_dom.mjs";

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
