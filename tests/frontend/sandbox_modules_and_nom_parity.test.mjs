// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for host-mediated external sandbox multi-module ES graph loading
 * (`sandbox_modules.js`, `plugin.loadModuleGraph` RPC, Blob URL cleanup) and external `.nom`
 * block-handler UX parity (`nom.createIcon`, `shell.createIcon`, auto-height reporting, and
 * `app-docs` ownership-guarded `handleInputBlock`).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountPluginHostView } from "../../frontend/plugin-host/file_views.js";
import { mountSandboxedPluginIframe } from "../../frontend/plugin-host/iframe_host.js";
import { mountNomPluginElement } from "../../frontend/plugin-host/nom_views.js";
import {
    loadPluginModuleGraph,
    normalizeContainedModulePath,
    resolveContainedPluginModulePath,
    rewritePluginModuleSource,
} from "../../frontend/plugin-host/sandbox_modules.js";
import { createShellApiForPlugin } from "../../frontend/shell/plugin_api.js";
import {
    handleMutateBlock,
    handleMutateFile,
} from "../../plugins/core/app-docs/ui/block_mutation_actions.js";
import {
    handleInputBlock,
    handleInputFile,
} from "../../plugins/core/app-docs/ui/inline_edit_session.js";
import {
    sanitizeIncomingEntityFile,
    validateDraftNomFile,
} from "../../plugins/core/app-docs/ui/nom_draft_validation.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";

test("sandbox_modules rewrites static imports, re-exports, and dynamic import() while ignoring strings, comments, regexes, and method defs", () => {
    const source = [
        '// import "./commented.js"; import("./commented_dyn.js");',
        '/* export * from "./block_comment.js"; */',
        'import "./side_effect.js";',
        'import defVal, { alpha, beta as b } from "./helpers/util.mjs";',
        'export * from "./reexport_all.js";',
        'export { gamma } from "../shared/gamma.js";',
        'const fakeStr = "import(\\"./not_real.js\\")";',
        'const regex = /import\\(".\\/regex.js"\\)/g;',
        'const tpl = `prefix import("./in_template.js") ${await import("./in_interp.js")}`;',
        "class Box {",
        "    import(arg) { return arg; }",
        "}",
        "export async function loadDynamic(spec) {",
        '    const obj = { import(v) { return v; } };',
        '    obj.import("./method_call.js");',
        "    const a = await import(spec);",
        '    const b2 = await import("./lazy/chunk.mjs");',
        "    return [defVal, alpha, b, fakeStr, regex, tpl, Box, a, b2];",
        "}",
    ].join("\n");

    const rewritten = rewritePluginModuleSource(source, "ui/entry.js");
    assert.deepEqual(rewritten.staticDeps, [
        "ui/side_effect.js",
        "ui/helpers/util.mjs",
        "ui/reexport_all.js",
        "shared/gamma.js",
    ]);
    assert.equal(rewritten.staticReplacements.length, 4);

    // Every recorded static replacement span matches the exact quoted specifier in rewritten.source.
    const expectedLiterals = [
        '"./side_effect.js"',
        '"./helpers/util.mjs"',
        '"./reexport_all.js"',
        '"../shared/gamma.js"',
    ];
    for (let index = 0; index < rewritten.staticReplacements.length; index += 1) {
        const [start, end, depPath] = rewritten.staticReplacements[index];
        assert.equal(rewritten.source.slice(start, end), expectedLiterals[index]);
        assert.equal(depPath, rewritten.staticDeps[index]);
    }

    // Dynamic imports (including inside template literal ${...}) are rewritten cleanly.
    assert.equal(
        rewritten.source.includes('globalThis.__stratomiconDynamicImport("ui/entry.js","./in_interp.js")'),
        true
    );
    assert.equal(
        rewritten.source.includes('globalThis.__stratomiconDynamicImport("ui/entry.js",spec)'),
        true
    );
    assert.equal(
        rewritten.source.includes('globalThis.__stratomiconDynamicImport("ui/entry.js","./lazy/chunk.mjs")'),
        true
    );

    // Strings, comments, regexes, member calls, and method definitions stay untouched.
    assert.equal(rewritten.source.includes('obj.import("./method_call.js")'), true);
    assert.equal(rewritten.source.includes("import(arg) { return arg; }"), true);
    assert.equal(rewritten.source.includes('const fakeStr = "import(\\"./not_real.js\\")"'), true);
    assert.equal(rewritten.source.includes('prefix import("./in_template.js")'), true);
});

test("sandbox_modules enforces strict containment, rejects cycles and external specifiers, and enforces session budgets", async () => {
    const rejectedPaths = [
        "",
        "/abs/file.js",
        "../escape.js",
        "ui/../escape.js",
        "ui/.hidden.js",
        "node_modules/pkg/index.js",
        "wasm/module.js",
        "tests/helper.js",
        "ui/styles.css",
        "ui/data.json",
        "ui/bad\\slash.js",
        "https://evil.test/a.js",
        "ui/bidi\u202e.js",
    ];
    for (const candidate of rejectedPaths) {
        assert.throws(
            () => normalizeContainedModulePath(candidate),
            (err) => err?.code === "invalid_module_specifier",
            `must reject invalid path: ${candidate}`
        );
    }

    const rejectedSpecifiers = [
        "lodash",
        "https://evil.test/mod.js",
        "blob:null/1234",
        "data:text/javascript,alert(1)",
        "/root.js",
        "../../escape.js",
        "./.env.js",
        "./style.css",
    ];
    for (const spec of rejectedSpecifiers) {
        assert.throws(
            () => resolveContainedPluginModulePath("ui/index.js", spec),
            (err) => err?.code === "invalid_module_specifier",
            `must reject specifier: ${spec}`
        );
    }
    assert.equal(
        resolveContainedPluginModulePath("ui/sub/a.js", "../../vendor/chunk.mjs?v=1"),
        "vendor/chunk.mjs"
    );

    // Static graph loads in deterministic post-order and skips knownPaths.
    const files = new Map([
        ["ui/index.js", 'import { b } from "./b.js"; import { c } from "./c.js"; export const x = b + c;'],
        ["ui/b.js", 'import { leaf } from "./leaf.js"; export const b = leaf + 1;'],
        ["ui/c.js", 'import { leaf } from "./leaf.js"; export const c = leaf + 2;'],
        ["ui/leaf.js", "export const leaf = 10;"],
    ]);
    /** @type {Array<string>} */
    const fetched = [];
    const graph = await loadPluginModuleGraph({
        entryPath: "ui/index.js",
        fetchModuleText: async (modulePath) => {
            fetched.push(modulePath);
            const text = files.get(modulePath);
            if (text === undefined) {
                throw new Error(`Missing ${modulePath}`);
            }
            return text;
        },
    });
    assert.deepEqual(
        graph.modules.map((mod) => mod.path),
        ["ui/leaf.js", "ui/b.js", "ui/c.js", "ui/index.js"]
    );
    assert.equal(fetched.filter((p) => p === "ui/leaf.js").length, 1);

    // Known paths are skipped cleanly without re-fetching.
    fetched.length = 0;
    const incremental = await loadPluginModuleGraph({
        entryPath: "ui/b.js",
        fetchModuleText: async (modulePath) => {
            fetched.push(modulePath);
            return files.get(modulePath) ?? "";
        },
        knownPaths: ["ui/leaf.js"],
    });
    assert.deepEqual(
        incremental.modules.map((mod) => mod.path),
        ["ui/b.js"]
    );
    assert.deepEqual(fetched, ["ui/b.js"]);

    // Circular static imports fail fast with circular_module_import.
    await assert.rejects(
        () =>
            loadPluginModuleGraph({
                entryPath: "ui/a.js",
                fetchModuleText: async (modulePath) =>
                    modulePath === "ui/a.js" ? 'import "./b.js";' : 'import "./a.js";',
            }),
        (err) => err?.code === "circular_module_import"
    );

    // Cumulative session budget enforces maxTotalBytes and maxFiles.
    const sessionBudget = { loadedBytes: 0, loadedPaths: new Set() };
    await assert.rejects(
        () =>
            loadPluginModuleGraph({
                entryPath: "ui/big.js",
                fetchModuleText: async () => "x".repeat(200),
                maxTotalBytes: 100,
                sessionBudget,
            }),
        (err) => err?.code === "plugin_module_limit_exceeded"
    );
});

test("sandbox iframe delivers multi-module graph on init, serves plugin.loadModuleGraph RPC, and exposes shell.createIcon", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    /** @type {Record<string, any> | null} */
    let capturedInitPayload = null;
    /** @type {Record<string, any> | null} */
    let capturedContext = null;

    const moduleFiles = {
        "ui/entry.js": 'import { greet } from "./helper.js"; export function activate(ctx) { return greet(ctx); }',
        "ui/helper.js": 'export function greet() { return import("./lazy.js"); }',
        "ui/lazy.js": 'import { leaf } from "../vendor/leaf.mjs"; export const value = leaf;',
        "vendor/leaf.mjs": "export const leaf = 42;",
    };

    const harness = createSandboxTestHarness({
        resolveModule(initPayload) {
            capturedInitPayload = initPayload;
            return {
                activate(ctx) {
                    capturedContext = ctx;
                    return { dispose() {} };
                },
            };
        },
        testContext: t,
    });

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entryPath: "ui/entry.js",
        fetchAssetText: async (url) => {
            const prefix = "mock-plugin://ext-multi/";
            assert.ok(url.startsWith(prefix));
            const relPath = url.slice(prefix.length).split("?")[0];
            if (!Object.hasOwn(moduleFiles, relPath)) {
                throw new Error(`Not found: ${relPath}`);
            }
            return moduleFiles[relPath];
        },
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: {
            id: "ext-multi",
            name: "Multi module test",
            origin: "external",
            packageSha256: "a".repeat(64),
            permissions: [],
            ui: { entry: "ui/entry.js", styles: null, tagName: null },
            uiSlots: [],
        },
        surface: "window",
        transport: {
            kind: "http",
            resolvePluginAssetUrl: (pluginId, relPath) => `mock-plugin://${pluginId}/${relPath}`,
        },
        unmountTimeoutMs: 25,
    });
    t.after(() => handle.dispose({ immediate: true }));

    assert.equal(await handle.ready, true);
    await settleSandboxMessages();

    assert.ok(capturedInitPayload);
    assert.equal(capturedInitPayload.entryPath, "ui/entry.js");
    assert.deepEqual(
        capturedInitPayload.entryModules.map((mod) => mod.path),
        ["ui/helper.js", "ui/entry.js"]
    );
    assert.equal(
        capturedInitPayload.entryModules[0].source.includes(
            'globalThis.__stratomiconDynamicImport("ui/helper.js","./lazy.js")'
        ),
        true
    );

    // shell.createIcon works natively inside the external sandbox without RPC.
    assert.ok(capturedContext);
    const copyIcon = capturedContext.shell.createIcon("copy", "custom-copy");
    assert.equal(copyIcon.tagName.toLowerCase(), "svg");
    assert.equal(copyIcon.getAttribute("class").includes("skit-icon"), true);
    assert.equal(copyIcon.getAttribute("class").includes("ui-icon"), true);
    assert.equal(copyIcon.getAttribute("class").includes("custom-copy"), true);

    // Dynamic import RPC returns transitive post-order graph and skips knownPaths.
    const dynGraph = await capturedContext.bridge.request("plugin.loadModuleGraph", {
        fromPath: "ui/helper.js",
        knownPaths: ["ui/entry.js", "ui/helper.js"],
        specifier: "./lazy.js",
    });
    assert.equal(dynGraph.entryPath, "ui/lazy.js");
    assert.deepEqual(
        dynGraph.modules.map((mod) => mod.path),
        ["vendor/leaf.mjs", "ui/lazy.js"]
    );

    // Traversal and external URLs over plugin.loadModuleGraph are rejected cleanly.
    await assert.rejects(
        () =>
            capturedContext.bridge.request("plugin.loadModuleGraph", {
                fromPath: "ui/helper.js",
                knownPaths: [],
                specifier: "../../outside.js",
            }),
        (err) => err?.code === "invalid_module_specifier"
    );
    await assert.rejects(
        () =>
            capturedContext.bridge.request("plugin.loadModuleGraph", {
                fromPath: "ui/helper.js",
                knownPaths: [],
                specifier: "https://evil.test/payload.js",
            }),
        (err) => err?.code === "invalid_module_specifier"
    );
});

test("external nom_block sandbox supports nom.createIcon, data-surface, and auto-height reporting while keeping Core onCopyText stripped", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    /** @type {Record<string, any> | null} */
    let capturedNom = null;
    /** @type {string | null} */
    let observedSurfaceAttr = null;
    let simulatedRootHeight = 148;

    const harness = createSandboxTestHarness({
        resolveModule() {
            return {
                registerNomComponents(win) {
                    if (win.customElements.get("ext-demo-block")) {
                        return;
                    }
                    class ExtDemoBlock extends win.HTMLElement {
                        setPluginContext(ctx) {
                            capturedNom = ctx.nom;
                            observedSurfaceAttr =
                                this.ownerDocument.documentElement?.getAttribute("data-surface") ?? null;
                            const root = this.ownerDocument.getElementById("plugin-root");
                            if (root) {
                                root.getBoundingClientRect = () => ({ height: simulatedRootHeight });
                                Object.defineProperty(root, "scrollHeight", {
                                    configurable: true,
                                    get: () => simulatedRootHeight,
                                });
                            }
                            const icon = ctx.nom.createIcon("check", "demo-icon");
                            this.replaceChildren(icon);
                        }
                    }
                    win.customElements.define("ext-demo-block", ExtDemoBlock);
                },
            };
        },
        testContext: t,
    });

    const match = {
        handler: {
            appliesTo: ["*"],
            directive: "ext-demo_card",
            priority: 100,
            tagName: "ext-demo-block",
        },
        matchedWildcard: true,
        plugin: {
            active: true,
            enabled: true,
            id: "ext-demo",
            name: "Ext demo",
            origin: "external",
            permissions: [],
            required: false,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/index.js", styles: null, tagName: null },
            uiSlots: [],
            wasmMode: "none",
        },
    };

    const mounted = await mountNomPluginElement(
        container,
        match,
        {
            block: { children: [], directive: "ext-demo_card", id: "blk1", modified: null },
            blockIndex: 0,
            isEditing: false,
            readOnly: false,
            theme: "dark",
        },
        {
            entrySource: "mock-nom-block-parity",
            globalObject: harness.globalObject,
            onIframeMounted: harness.onSandboxIframeMounted,
            transport: {
                kind: "http",
                resolvePluginAssetUrl: (id, p) => `mock-plugin://${id}/${p}`,
            },
            unmountTimeoutMs: 25,
        }
    );
    assert.ok(mounted);
    t.after(() => mounted.dispose());

    await settleSandboxMessages();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await settleSandboxMessages();

    assert.ok(capturedNom);
    assert.equal(observedSurfaceAttr, "nom_block");
    assert.equal(typeof capturedNom.createIcon, "function");
    assert.equal(capturedNom.onCopyText, undefined);

    // Automatic height reporter updated iframe.style.height to simulatedRootHeight (148px).
    assert.equal(mounted.element.style.height, "148px");

    // Shrinking content updates iframe.style.height down via nom.reportHeight.
    simulatedRootHeight = 76;
    await capturedNom.reportHeight(76);
    await settleSandboxMessages();
    assert.equal(mounted.element.style.height, "76px");
});

test("app-docs handleInputBlock updates owned block draft in place, schedules autosave, and rejects forged sibling block IDs", () => {
    const originalFile = {
        deleted: [],
        entity: {
            blocks: [
                {
                    children: [{ arguments: [{ kind: "quoted", value: "first" }], kind: "field", name: "body" }],
                    directive: "text",
                    id: "blkA",
                    modified: null,
                },
                {
                    children: [{ arguments: [{ kind: "quoted", value: "old" }], kind: "field", name: "body" }],
                    directive: "stratomicon-mermaid_diagram",
                    id: "blkB",
                    modified: null,
                },
            ],
            directive: "doc",
            fields: [],
            id: "ent1",
            modified: null,
        },
        nomVersion: "1.0.0",
    };

    const transitions = [];
    let autoSaveCalls = 0;
    let shellMetaSyncCalls = 0;
    const pane = {
        activeDetail: { file: structuredClone(originalFile) },
        document: {
            transition(event) {
                transitions.push(event);
            },
        },
        draftFile: structuredClone(originalFile),
        editMode: true,
        inlineTarget: { blockId: "blkB", focusHint: null, kind: "block" },
        paneId: "win-1",
        viewId: "view-1",
    };
    const runtime = {
        getPane: () => pane,
        state: { vaultGeneration: 7 },
    };
    const controllers = {
        navigation: {
            syncWindowShellMeta() {
                shellMetaSyncCalls += 1;
            },
        },
        save: {
            scheduleAutoSave() {
                autoSaveCalls += 1;
            },
        },
    };

    // Valid update for owned block blkB updates children while preserving stable id and directive.
    handleInputBlock(
        /** @type {any} */ (runtime),
        /** @type {any} */ (controllers),
        1,
        {
            children: [{ arguments: [{ kind: "quoted", value: "updated" }], kind: "field", name: "body" }],
            directive: "forged_directive",
            id: "blkB",
            modified: null,
        },
        "win-1"
    );
    assert.equal(pane.draftFile.entity.blocks[1].id, "blkB");
    assert.equal(pane.draftFile.entity.blocks[1].directive, "stratomicon-mermaid_diagram");
    assert.equal(pane.draftFile.entity.blocks[1].children[0].arguments[0].value, "updated");
    assert.equal(transitions.length, 1);
    assert.equal(autoSaveCalls, 1);
    assert.equal(shellMetaSyncCalls, 1);

    // Forged update carrying sibling block ID blkA is rejected cleanly.
    handleInputBlock(
        /** @type {any} */ (runtime),
        /** @type {any} */ (controllers),
        1,
        {
            children: [{ arguments: [{ kind: "quoted", value: "hijacked" }], kind: "field", name: "body" }],
            directive: "text",
            id: "blkA",
            modified: null,
        },
        "win-1"
    );
    assert.equal(pane.draftFile.entity.blocks[0].children[0].arguments[0].value, "first");
    assert.equal(pane.draftFile.entity.blocks[1].children[0].arguments[0].value, "updated");
    assert.equal(autoSaveCalls, 1);

    // Block 1 omitting updatedBlock.id while Block 0 is the active inlineTarget must NOT overwrite Block 0.
    pane.inlineTarget = { blockId: "blkA", focusHint: null, kind: "block" };
    handleInputBlock(
        /** @type {any} */ (runtime),
        /** @type {any} */ (controllers),
        1,
        /** @type {any} */ ({
            children: [{ arguments: [{ kind: "quoted", value: "from-blkB-without-id" }], kind: "field", name: "body" }],
        }),
        "win-1",
        "blkB"
    );
    assert.equal(
        pane.draftFile.entity.blocks[0].children[0].arguments[0].value,
        "first",
        "block B callback must never overwrite block A when id is omitted"
    );
    assert.equal(
        pane.draftFile.entity.blocks[1].children[0].arguments[0].value,
        "from-blkB-without-id"
    );
});

test("sandbox_modules avoids double-counting session budget, handles regexes after if()/}, rejects unicode traversal escapes, and supports rewriteCache", async () => {
    // 4 files x 40 bytes = 160 bytes total; with maxFiles=4 and maxTotalBytes=200,
    // double-counting would falsely exceed both limits at 240+ bytes / 6+ files.
    const pad = (code) => code + " ".repeat(Math.max(0, 40 - code.length));
    const files = new Map([
        ["ui/a.js", pad('import "./b.js";import "./c.js";')],
        ["ui/b.js", pad('import "./d.js";export const b=1;')],
        ["ui/c.js", pad('import "./d.js";export const c=2;')],
        ["ui/d.js", pad("export const d=3;")],
    ]);
    const sessionBudget = { loadedBytes: 0, loadedPaths: new Set() };
    const rewriteCache = new Map();
    const graph = await loadPluginModuleGraph({
        entryPath: "ui/a.js",
        fetchModuleText: async (path) => files.get(path) ?? "",
        maxFiles: 4,
        maxTotalBytes: 200,
        rewriteCache,
        sessionBudget,
    });
    assert.deepEqual(
        graph.modules.map((mod) => mod.path),
        ["ui/d.js", "ui/b.js", "ui/c.js", "ui/a.js"]
    );
    assert.equal(sessionBudget.loadedPaths.size, 4);
    assert.equal(sessionBudget.loadedBytes, 160);
    assert.equal(rewriteCache.size, 4);

    // Regex containing quotes after if (...) and after block } must not swallow dynamic import().
    const regexSource = [
        'export async function run(x) {',
        '    if (x) /["\']/.test(x);',
        '    { const o = { import: 1, export: 2 }; void o; } /"/.test(x);',
        '    return await import("./after_regex.js");',
        "}",
    ].join("\n");
    const rewrittenRegex = rewritePluginModuleSource(regexSource, "ui/entry.js");
    assert.equal(
        rewrittenRegex.source.includes('globalThis.__stratomiconDynamicImport("ui/entry.js","./after_regex.js")'),
        true,
        "dynamic import after if(...)/regex/ and }/regex/ must still be rewritten"
    );

    // Unicode-escaped traversal and hidden segments inside static specifiers must be decoded and rejected.
    assert.throws(
        () => rewritePluginModuleSource('import "./\\u002e\\u002e/\\u002e\\u002e/escape.js";', "ui/entry.js"),
        (err) => err?.code === "invalid_module_specifier",
        "unicode-escaped .. root escape must be rejected"
    );
    assert.throws(
        () => rewritePluginModuleSource('import "./\\u002ehidden.js";', "ui/entry.js"),
        (err) => err?.code === "invalid_module_specifier",
        "unicode-escaped hidden filename must be rejected"
    );
});

test("app-docs handleMutateBlock enforces block ownership, rejects forged sibling IDs, and preserves directive", async () => {
    const originalFile = {
        deleted: [],
        entity: {
            blocks: [
                {
                    children: [{ arguments: [{ kind: "quoted", value: "first" }], kind: "field", name: "body" }],
                    directive: "text",
                    id: "blkA",
                    modified: null,
                },
                {
                    children: [{ arguments: [{ kind: "quoted", value: "old" }], kind: "field", name: "body" }],
                    directive: "stratomicon-mermaid_diagram",
                    id: "blkB",
                    modified: null,
                },
            ],
            directive: "doc",
            fields: [],
            id: "ent1",
            modified: null,
        },
        nomVersion: "1.0.0",
    };

    /** @type {Array<any>} */
    const savedFiles = [];
    const pane = {
        activeDetail: { file: structuredClone(originalFile) },
        document: { isDirty: () => false, state: { draftFile: null } },
        draftFile: structuredClone(originalFile),
        editMode: false,
        inlineTarget: null,
        paneId: "win-1",
        viewId: "view-1",
    };
    const runtime = {
        disposed: false,
        getPane: () => pane,
        state: { inFlightSavePromise: null, vaultGeneration: 3 },
    };
    const controllers = {
        save: {
            async saveStructuredEntity(nextFile) {
                savedFiles.push(nextFile);
                return true;
            },
        },
    };

    // Forged sibling block ID from block 1's callback must be rejected without saving.
    const forgedOk = await handleMutateBlock(
        /** @type {any} */ (runtime),
        /** @type {any} */ (controllers),
        1,
        {
            children: [{ arguments: [{ kind: "quoted", value: "pwned" }], kind: "field", name: "body" }],
            directive: "text",
            id: "blkA",
            modified: null,
        },
        "win-1",
        "blkB"
    );
    assert.equal(forgedOk, false);
    assert.equal(savedFiles.length, 0);

    // Valid mutation for owned block blkB updates children while preserving stable id and directive.
    const validOk = await handleMutateBlock(
        /** @type {any} */ (runtime),
        /** @type {any} */ (controllers),
        1,
        {
            children: [{ arguments: [{ kind: "quoted", value: "mutated" }], kind: "field", name: "body" }],
            directive: "forged_directive",
            id: "blkB",
            modified: null,
        },
        "win-1",
        "blkB"
    );
    assert.equal(validOk, true);
    assert.equal(savedFiles.length, 1);
    assert.equal(savedFiles[0].entity.blocks[1].id, "blkB");
    assert.equal(savedFiles[0].entity.blocks[1].directive, "stratomicon-mermaid_diagram");
    assert.equal(savedFiles[0].entity.blocks[1].children[0].arguments[0].value, "mutated");
});

test("app-docs handleInputFile, handleMutateFile, block handlers, and validateDraftNomFile reject forged IDs, rawMode, and malformed AST members", async () => {
    const originalFile = {
        deleted: [],
        entity: {
            blocks: [
                {
                    children: [{ arguments: [{ kind: "quoted", value: "safe" }], kind: "field", name: "body" }],
                    directive: "text",
                    id: "blkA",
                    modified: null,
                },
            ],
            directive: "doc",
            fields: [],
            id: "ent1",
            modified: null,
        },
        nomVersion: "1.0.0",
    };

    /** @type {Array<any>} */
    const transitions = [];
    /** @type {Array<any>} */
    const savedFiles = [];
    let autoSaveCalls = 0;
    let shellMetaSyncCalls = 0;
    const pane = {
        activeDetail: { file: structuredClone(originalFile) },
        document: {
            isDirty: () => false,
            state: { draftFile: null },
            transition(event) {
                transitions.push(event);
            },
        },
        draftFile: structuredClone(originalFile),
        editMode: true,
        inlineBlurState: { pendingTask: null, pendingTimerId: null },
        inlineTarget: null,
        paneId: "win-1",
        rawMode: false,
        viewId: "view-1",
    };
    const runtime = {
        disposed: false,
        getPane: () => pane,
        state: { inFlightSavePromise: null, vaultGeneration: 5 },
    };
    const controllers = {
        navigation: {
            syncWindowShellMeta() {
                shellMetaSyncCalls += 1;
            },
        },
        save: {
            clearAutoSaveTimer() {},
            isStructuredDirty: () => false,
            isTitleDirty: () => false,
            async saveStructuredEntity(nextFile) {
                savedFiles.push(structuredClone(nextFile));
                return true;
            },
            scheduleAutoSave() {
                autoSaveCalls += 1;
            },
            async waitForInFlightSave() {},
        },
    };

    // handleInputFile must reject malformed files, forged entity IDs, forged directives, and rawMode.
    const invalidInputFiles = [
        null,
        {},
        { entity: null },
        { entity: { blocks: "not-an-array", directive: "doc", fields: [], id: "ent1" } },
        { entity: { blocks: [], directive: "doc", fields: [], id: "other_ent" } },
        { entity: { blocks: [], directive: "evil_dir", fields: [], id: "ent1" } },
        {
            entity: {
                blocks: [{ children: [null], directive: "text", id: "blkA" }],
                directive: "doc",
                fields: [],
                id: "ent1",
            },
        },
    ];
    for (const candidate of invalidInputFiles) {
        handleInputFile(
            /** @type {any} */ (runtime),
            /** @type {any} */ (controllers),
            /** @type {any} */ (candidate),
            "win-1"
        );
    }
    assert.equal(transitions.length, 0, "malformed or forged handleInputFile payloads must be rejected");
    assert.equal(autoSaveCalls, 0);
    assert.equal(pane.draftFile.entity.id, "ent1");

    // rawMode must reject handleInputFile even for a structurally valid payload.
    pane.rawMode = true;
    const validUpdatedFile = structuredClone(originalFile);
    validUpdatedFile.entity.fields = [
        { arguments: [{ kind: "bare", value: "alpha" }], kind: "field", name: "tag" },
    ];
    handleInputFile(
        /** @type {any} */ (runtime),
        /** @type {any} */ (controllers),
        validUpdatedFile,
        "win-1"
    );
    assert.equal(transitions.length, 0, "handleInputFile must be ignored while pane.rawMode is active");
    pane.rawMode = false;

    // Valid handleInputFile updates draft, preserves canonical version/id/directive, and syncs shell meta.
    handleInputFile(
        /** @type {any} */ (runtime),
        /** @type {any} */ (controllers),
        validUpdatedFile,
        "win-1"
    );
    assert.equal(transitions.length, 1);
    assert.equal(autoSaveCalls, 1);
    assert.equal(shellMetaSyncCalls, 1, "handleInputFile must sync window shell metadata");
    assert.equal(pane.draftFile.nomVersion, "1.0.0");
    assert.equal(pane.draftFile.entity.fields[0].name, "tag");

    // handleMutateFile must reject forged entity IDs, forged directives, and malformed payloads, returning false.
    for (const candidate of invalidInputFiles) {
        const result = await handleMutateFile(
            /** @type {any} */ (runtime),
            /** @type {any} */ (controllers),
            /** @type {any} */ (candidate),
            "win-1"
        );
        assert.equal(result, false, "handleMutateFile must return false for invalid or forged file");
    }
    assert.equal(savedFiles.length, 0);

    // Valid handleMutateFile preserves entity identity and returns true.
    const validMutateOk = await handleMutateFile(
        /** @type {any} */ (runtime),
        /** @type {any} */ (controllers),
        validUpdatedFile,
        "win-1"
    );
    assert.equal(validMutateOk, true);
    assert.equal(savedFiles.length, 1);
    assert.equal(savedFiles[0].entity.id, "ent1");
    assert.equal(savedFiles[0].entity.directive, "doc");
    assert.equal(savedFiles[0].nomVersion, "1.0.0");

    // handleInputBlock and handleMutateBlock must reject malformed non-object or unknown children.
    handleInputBlock(
        /** @type {any} */ (runtime),
        /** @type {any} */ (controllers),
        0,
        /** @type {any} */ ({
            children: [null, { kind: "unknown_node" }],
            directive: "text",
            id: "blkA",
        }),
        "win-1",
        "blkA"
    );
    assert.equal(pane.draftFile.entity.blocks[0].children[0].arguments[0].value, "safe");
    const badBlockMutate = await handleMutateBlock(
        /** @type {any} */ (runtime),
        /** @type {any} */ (controllers),
        0,
        /** @type {any} */ ({
            children: [42, { kind: "field", name: "body", arguments: "bad" }],
            directive: "text",
            id: "blkA",
        }),
        "win-1",
        "blkA"
    );
    assert.equal(badBlockMutate, false);
    assert.equal(savedFiles.length, 1);

    // validateDraftNomFile must fail on malformed block child entries rather than ignoring them.
    const corruptedFile = structuredClone(originalFile);
    corruptedFile.entity.blocks[0].children = [/** @type {any} */ ({ kind: "corrupted" })];
    const validation = validateDraftNomFile(corruptedFile);
    assert.equal(validation.valid, false, "validateDraftNomFile must reject malformed block children");
});

test("sandbox_modules rejects percent-encoded paths, decodes null escapes, and skips rewriteCache on inline entrySource", async () => {
    const percentEncodedPaths = [
        "ui/%2e%2e/secret.js",
        "ui/%2fsecret.js",
        "ui/file%00.js",
        "ui/a%5cb.js",
    ];
    for (const candidate of percentEncodedPaths) {
        assert.throws(
            () => normalizeContainedModulePath(candidate),
            (err) => err?.code === "invalid_module_specifier",
            `normalizeContainedModulePath must reject percent-encoded path: ${candidate}`
        );
    }
    for (const spec of ["./%2e%2e/%2e%2e/secret.js", "./%2fsecret.js", "./a%00.js"]) {
        assert.throws(
            () => resolveContainedPluginModulePath("ui/index.js", spec),
            (err) => err?.code === "invalid_module_specifier",
            `resolveContainedPluginModulePath must reject percent-encoded specifier: ${spec}`
        );
    }

    // \0 escape inside static import specifier must decode to NUL and be rejected as invalid.
    assert.throws(
        () => rewritePluginModuleSource('import "./bad\\0name.js";', "ui/entry.js"),
        (err) => err?.code === "invalid_module_specifier",
        "\\0 escape in static specifier must be decoded to NUL and rejected"
    );

    // Inline entrySource must bypass rewriteCache so caller-provided source is never shadowed by stale cache.
    const rewriteCache = new Map();
    await loadPluginModuleGraph({
        entryPath: "ui/entry.js",
        fetchModuleText: async () => "export const version = 1;",
        rewriteCache,
        rewriteCacheKeyPrefix: "demo",
    });
    const inlineGraph = await loadPluginModuleGraph({
        entryPath: "ui/entry.js",
        entrySource: "export const version = 2;",
        fetchModuleText: async () => "export const version = 1;",
        rewriteCache,
        rewriteCacheKeyPrefix: "demo",
    });
    assert.equal(
        inlineGraph.modules[0].source,
        "export const version = 2;",
        "inline entrySource must not be shadowed by rewriteCache"
    );
});

test("external nom_block propagates async onMutateBlock boolean results, gates readOnly edits, and forwards focus and shortcuts to enclosing tile window", async (t) => {
    const doc = createMockDocument();
    const tileWindow = doc.createElement("section");
    tileWindow.className = "tile-window";
    tileWindow.dataset.windowId = "win-docs-42";
    const blockContainer = doc.createElement("div");
    tileWindow.appendChild(blockContainer);
    doc.body.appendChild(tileWindow);

    /** @type {Array<string>} */
    const focusedWindows = [];
    /** @type {Array<Record<string, any>>} */
    const dispatchedShortcuts = [];
    /** @type {Record<string, any> | null} */
    let capturedNom = null;
    let mutateResult = false;
    let startEditCalls = 0;
    let inputBlockCalls = 0;

    const harness = createSandboxTestHarness({
        resolveModule() {
            return {
                registerNomComponents(win) {
                    if (win.customElements.get("ext-focus-block")) {
                        return;
                    }
                    class ExtFocusBlock extends win.HTMLElement {
                        setPluginContext(ctx) {
                            capturedNom = ctx.nom;
                        }
                        updateNomContext(nextNom) {
                            capturedNom = nextNom;
                        }
                    }
                    win.customElements.define("ext-focus-block", ExtFocusBlock);
                },
            };
        },
        testContext: t,
    });

    const coreDocsPlugin = {
        active: true,
        enabled: true,
        id: "app-docs",
        name: "Documents",
        origin: "core",
        permissions: ["file:read", "file:write"],
        required: true,
        status: "active",
        ui: { entry: "ui/index.js", styles: null, tagName: null },
        uiSlots: [],
    };
    const extBlockPlugin = {
        active: true,
        blockHandlers: [
            {
                appliesTo: ["*"],
                directive: "ext-focus_card",
                priority: 100,
                tagName: "ext-focus-block",
            },
        ],
        enabled: true,
        fileHandlers: [
            {
                extensions: [".demo"],
                mimeTypes: ["application/x-demo"],
                mode: "view",
                priority: 100,
            },
        ],
        id: "ext-focus",
        name: "Ext focus",
        origin: "external",
        permissions: [],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/index.js", styles: null, tagName: "ext-focus-block" },
        uiSlots: [],
        wasmMode: "none",
    };

    const shellApi = createShellApiForPlugin(
        /** @type {any} */ ({
            closeWindowById: async () => true,
            commandRegistry: null,
            contextMenu: { containsNode: () => false, isOpen: () => false, open() {} },
            copyText: async () => true,
            dispatchSandboxShortcut: (shortcut) => dispatchedShortcuts.push(shortcut),
            documentObject: doc,
            emit() {},
            fetchPluginAssetText: async () => "export function registerNomComponents() {}",
            focusWindowById: () => true,
            focusWindowFromSandbox: (windowId) => focusedWindows.push(windowId),
            getFocusedPluginId: () => "app-docs",
            globalObject: harness.globalObject,
            importPluginModule: async () => ({}),
            isModalOpen: () => false,
            isPluginSettingsTabActive: () => false,
            notify() {},
            on: () => () => {},
            onSandboxIframeMounted: harness.onSandboxIframeMounted,
            openEntity: () => true,
            openVaultFile: () => true,
            openVaultPath: async () => true,
            overlayController: null,
            setTheme() {},
            settingsController: { closeSettings() {}, openSettings() {}, registerPluginSection: () => () => {} },
            spawnWindowByType: () => null,
            state: {
                activeVaultEpoch: 1,
                disposed: false,
                pluginDescriptors: new Map([
                    ["app-docs", coreDocsPlugin],
                    ["ext-focus", extBlockPlugin],
                ]),
                theme: "dark",
                transport: {
                    kind: "http",
                    resolvePluginAssetUrl: (id, p) => `mock-plugin://${id}/${p}`,
                },
            },
            toggleTheme() {},
            triggerRebuildIndex: async () => {},
            vaultController: { openQuickSwitcher() {} },
            workspaceStore: {
                getActiveWorkspace: () => ({ focusedWindowId: "win-docs-42" }),
                getAllWindows: () => [],
                getWindow: () => null,
                getWindowType: () => null,
            },
        }),
        /** @type {any} */ (coreDocsPlugin)
    );

    const mounted = await shellApi.nomViews.mountBlockView(
        blockContainer,
        "doc",
        "ext-focus_card",
        /** @type {any} */ ({
            block: { children: [], directive: "ext-focus_card", id: "blk1", modified: null },
            blockIndex: 0,
            isEditing: false,
            onInputBlock: () => {
                inputBlockCalls += 1;
            },
            onMutateBlock: async () => mutateResult,
            onStartEdit: () => {
                startEditCalls += 1;
            },
            readOnly: true,
            theme: "dark",
        })
    );
    assert.ok(mounted);
    t.after(() => mounted.dispose());
    await settleSandboxMessages();

    assert.ok(capturedNom);
    const capturedSandboxDoc = harness.frames[0]?.frameDocument ?? null;
    assert.ok(capturedSandboxDoc);

    // 1. Read-only context rejects onMutateBlock with permission_denied and blocks edit-only callbacks.
    await assert.rejects(
        () => capturedNom.onMutateBlock({ children: [], directive: "ext-focus_card", id: "blk1" }),
        (error) => error?.code === "permission_denied",
        "nom.mutateBlock must reject with permission_denied while readOnly is true"
    );
    await capturedNom.onStartEdit(null);
    await capturedNom.onInputBlock({ children: [], directive: "ext-focus_card", id: "blk1" });
    await settleSandboxMessages();
    assert.equal(startEditCalls, 0, "nom.startEdit must be blocked while readOnly is true");
    assert.equal(inputBlockCalls, 0, "nom.inputBlock must be blocked while readOnly is true");

    // 2. Once editable (readOnly === false), async onMutateBlock propagates exact false/true results over RPC.
    mounted.update({ readOnly: false });
    await settleSandboxMessages();
    mutateResult = false;
    assert.equal(
        await capturedNom.onMutateBlock({ children: [], directive: "ext-focus_card", id: "blk1" }),
        false,
        "nom.mutateBlock RPC must resolve false when host onMutateBlock returns false"
    );
    mutateResult = true;
    assert.equal(
        await capturedNom.onMutateBlock({ children: [], directive: "ext-focus_card", id: "blk1" }),
        true,
        "nom.mutateBlock RPC must resolve true when host onMutateBlock returns true"
    );

    // 3. Clicking inside the external nom_block iframe focuses its enclosing Tile Window and forwards Alt shortcuts.
    doc.activeElement = /** @type {any} */ (mounted.element);
    capturedSandboxDoc.dispatchEvent({ isTrusted: true, type: "pointerdown" });
    capturedSandboxDoc.dispatchEvent({
        altKey: true,
        code: "KeyP",
        ctrlKey: false,
        key: "p",
        metaKey: false,
        preventDefault() {},
        shiftKey: false,
        stopPropagation() {},
        type: "keydown",
    });
    await settleSandboxMessages();
    assert.deepEqual(
        focusedWindows,
        ["win-docs-42"],
        "clicking inside an external nom_block iframe must focus its enclosing tile window"
    );
    assert.equal(dispatchedShortcuts.length, 1);
    assert.equal(dispatchedShortcuts[0].key, "p");

    // 4. mountPluginHostView forwards onFocusFromSandbox and onSandboxShortcut for external file_handler iframes.
    const fileContainer = doc.createElement("div");
    tileWindow.appendChild(fileContainer);
    const fileHarness = createSandboxTestHarness({
        resolveModule() {
            return {};
        },
        testContext: t,
    });
    const fileFocused = [];
    const fileShortcuts = [];
    const fileMounted = await mountPluginHostView(
        fileContainer,
        /** @type {any} */ ({
            fileName: "sample.demo",
            handler: { extensions: [".demo"], mimeTypes: ["application/x-demo"], mode: "view", priority: 100 },
            hasWasm: false,
            kind: "plugin_handled",
            pluginId: "ext-focus",
            relativePath: "sample.demo",
            sizeBytes: 12,
            syncRules: null,
            uiEntry: "ui/index.js",
            uiStyles: null,
            uiTagName: "ext-focus-block",
            wasmEnabled: false,
        }),
        {
            entrySource: "export default {};",
            globalObject: fileHarness.globalObject,
            onFocusFromSandbox: () => fileFocused.push("win-docs-42"),
            onIframeMounted: fileHarness.onSandboxIframeMounted,
            onSandboxShortcut: (shortcut) => fileShortcuts.push(shortcut),
            plugin: /** @type {any} */ (extBlockPlugin),
            transport: {
                kind: "http",
                resolvePluginAssetUrl: (id, p) => `mock-plugin://${id}/${p}`,
            },
            unmountTimeoutMs: 25,
        }
    );
    t.after(() => fileMounted.dispose());
    assert.equal(await fileMounted.ready, true);
    await settleSandboxMessages();
    const fileSandboxDoc = fileHarness.frames[0]?.frameDocument ?? null;
    assert.ok(fileSandboxDoc);
    doc.activeElement = /** @type {any} */ (fileMounted.element);
    fileSandboxDoc.dispatchEvent({ isTrusted: true, type: "pointerdown" });
    fileSandboxDoc.dispatchEvent({
        altKey: true,
        code: "KeyB",
        ctrlKey: false,
        key: "b",
        metaKey: false,
        preventDefault() {},
        shiftKey: false,
        stopPropagation() {},
        type: "keydown",
    });
    await settleSandboxMessages();
    assert.deepEqual(fileFocused, ["win-docs-42"]);
    assert.equal(fileShortcuts.length, 1);
    assert.equal(fileShortcuts[0].key, "b");
});

test("sanitizeIncomingEntityFile preserves and validates entity and block header attributes while rejecting nested or prototype-polluted maps", () => {
    const baseFile = {
        deleted: [],
        entity: {
            attributes: { fixed: "all" },
            blocks: [
                {
                    attributes: { fixed: "top" },
                    children: [],
                    directive: "properties",
                    id: "p1",
                    modified: "2026-12-06T12:00:00Z",
                },
            ],
            directive: "document",
            fields: [],
            id: "8jKaCdOkD2",
            modified: "2026-12-06T12:00:00Z",
        },
        nomVersion: "1.0.0",
    };

    const preserved = sanitizeIncomingEntityFile(baseFile, {
        entity: {
            attributes: { fixed: "all" },
            blocks: baseFile.entity.blocks,
            directive: "document",
            fields: [],
            id: "8jKaCdOkD2",
        },
    });
    assert.deepEqual(preserved?.entity.attributes, { fixed: "all" });
    assert.deepEqual(preserved?.entity.blocks[0].attributes, { fixed: "top" });

    const clearedByOmission = sanitizeIncomingEntityFile(baseFile, {
        entity: {
            blocks: baseFile.entity.blocks,
            directive: "document",
            fields: [],
            id: "8jKaCdOkD2",
        },
    });
    assert.equal("attributes" in (clearedByOmission?.entity ?? {}), false);

    const cleared = sanitizeIncomingEntityFile(baseFile, {
        entity: {
            attributes: {},
            blocks: baseFile.entity.blocks,
            directive: "document",
            fields: [],
            id: "8jKaCdOkD2",
        },
    });
    assert.equal("attributes" in (cleared?.entity ?? {}), false);
    const clearedIdempotent = sanitizeIncomingEntityFile(baseFile, cleared);
    assert.equal("attributes" in (clearedIdempotent?.entity ?? {}), false);

    const polluted = sanitizeIncomingEntityFile(baseFile, {
        entity: {
            attributes: JSON.parse('{"__proto__":"polluted"}'),
            blocks: baseFile.entity.blocks,
            directive: "document",
            fields: [],
            id: "8jKaCdOkD2",
        },
    });
    assert.equal(polluted, null);

    const nestedAttr = sanitizeIncomingEntityFile(baseFile, {
        entity: {
            blocks: [
                {
                    children: [
                        {
                            attributes: { fixed: "top" },
                            children: [],
                            directive: "sub",
                            id: "s1",
                            kind: "sub_block",
                            modified: null,
                        },
                    ],
                    directive: "text",
                    id: "b1",
                    modified: "2026-12-06T12:00:00Z",
                },
            ],
            directive: "document",
            fields: [],
            id: "8jKaCdOkD2",
        },
    });
    assert.equal(nestedAttr, null);

    const cleanedBlockAttrs = sanitizeIncomingEntityFile(baseFile, {
        entity: {
            blocks: [
                {
                    attributes: {},
                    children: [
                        {
                            attributes: null,
                            children: [],
                            directive: "sub",
                            id: "s1",
                            kind: "sub_block",
                            modified: null,
                        },
                    ],
                    directive: "text",
                    id: "b1",
                    modified: "2026-12-06T12:00:00Z",
                },
            ],
            directive: "document",
            fields: [],
            id: "8jKaCdOkD2",
        },
    });
    assert.equal("attributes" in (cleanedBlockAttrs?.entity.blocks[0] ?? {}), false);
    assert.equal(
        "attributes" in (cleanedBlockAttrs?.entity.blocks[0]?.children[0] ?? {}),
        false
    );
});

test("validateDraftNomFile validates NOM Base header attributes on entities, top-level blocks, and nested sub-blocks", () => {
    const valid = validateDraftNomFile({
        deleted: [],
        entity: {
            attributes: { "ext-kit::mode": "v1.2", fixed: "all" },
            blocks: [
                {
                    attributes: { fixed: "top" },
                    children: [
                        {
                            children: [],
                            directive: "item",
                            id: "sub1",
                            kind: "sub_block",
                            modified: null,
                        },
                    ],
                    directive: "properties",
                    id: "p1",
                    modified: "2026-12-06T12:00:00Z",
                },
            ],
            directive: "document",
            fields: [],
            id: "8jKaCdOkD2",
            modified: "2026-12-06T12:00:00Z",
        },
        nomVersion: "1.0.0",
    });
    assert.equal(valid.valid, true);
    assert.equal(valid.errors.length, 0);

    const invalidCases = [
        { entityAttrs: { Fixed: "all" } },
        { entityAttrs: { "a::b::c": "1" } },
        { entityAttrs: { fixed: "bad value" } },
        { entityAttrs: { fixed: "a=b" } },
        { entityAttrs: { ["a".repeat(65)]: "1" } },
        { entityAttrs: { fixed: "v".repeat(65) } },
        {
            entityAttrs: Object.fromEntries(
                Array.from({ length: 17 }, (_, index) => [`k${index}`, "1"])
            ),
        },
        { nestedAttrs: { fixed: "top" } },
    ];
    for (const testCase of invalidCases) {
        const result = validateDraftNomFile({
            deleted: [],
            entity: {
                attributes: testCase.entityAttrs,
                blocks: [
                    {
                        children: [
                            {
                                attributes: testCase.nestedAttrs,
                                children: [],
                                directive: "item",
                                id: "sub1",
                                kind: "sub_block",
                                modified: null,
                            },
                        ],
                        directive: "properties",
                        id: "p1",
                        modified: "2026-12-06T12:00:00Z",
                    },
                ],
                directive: "document",
                fields: [],
                id: "8jKaCdOkD2",
                modified: "2026-12-06T12:00:00Z",
            },
            nomVersion: "1.0.0",
        });
        assert.equal(
            result.valid,
            false,
            `validateDraftNomFile must reject invalid header attributes: ${JSON.stringify(testCase)}`
        );
    }
});
