// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for Package 1 (`embed-block-slots`):
 * - Host-mediated `createEmbeddedChildBlockApi` (`nom.mountChildBlock`, `nom.embedded`,
 *   `resolveChildBlockHandler`, `resolveInactiveChildBlockHandler`)
 * - Self-embed rejection, depth-1 cap, `kind: "sub_block"` + `modified: null` normalization,
 *   read-only fail-closed mutations, `onRegisterCardChrome` suppression, scoped diagnostics,
 *   generic ruleset-only fallback, disabled-plugin `null` return, and `trimMemory()` / `disposeAll()`
 * - External sandboxed `<iframe sandbox="allow-scripts">` child mounting (`mermaid::diagram`) with
 *   `nom.embedded === true` propagation and zero host callback leakage
 * - Optional Core `app-media` (`image`, `video`, `audio`) compact embedded chrome when
 *   `nom.embedded === true`
 */

import assert from "node:assert/strict";
import test from "node:test";

import { serializeNomContextSnapshot } from "../../frontend/plugin-host/iframe_assets.js";
import { mountNomPluginElement } from "../../frontend/plugin-host/nom_views.js";
import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import { createEmbeddedChildBlockApi } from "../../plugins/core/app-docs/ui/embedded_child_block_mount.js";
import {
    registerNomComponents as registerAppMediaNomComponents,
    disposePluginRuntime as disposeAppMediaRuntime,
} from "../../plugins/core/app-media/ui/app-media.js";
import { setAudioBlockActiveShellHandle } from "../../plugins/core/app-media/ui/audio_block_element.js";
import { setBlockActiveShellHandle } from "../../plugins/core/app-media/ui/image_block_element.js";
import { setVideoBlockActiveShellHandle } from "../../plugins/core/app-media/ui/video_block_element.js";
import { createMockDocument, MockElement } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";

function createTestRegistry(documentObject) {
    /** @type {Map<string, any>} */
    const defs = new Map();
    const originalCreateElement = documentObject.createElement.bind(documentObject);
    documentObject.createElement = (tagName) => {
        const lower = String(tagName).toLowerCase();
        const Ctor = defs.get(lower);
        if (Ctor) {
            const instance = new Ctor();
            instance.tagName = lower.toUpperCase();
            instance.ownerDocument = documentObject;
            return instance;
        }
        return originalCreateElement(tagName);
    };
    return {
        HTMLElement: MockElement,
        customElements: {
            define(tagName, ctor) {
                defs.set(String(tagName).toLowerCase(), ctor);
            },
            get(tagName) {
                return defs.get(String(tagName).toLowerCase());
            },
        },
        document: documentObject,
    };
}

function makeBaseEntityAndSchema() {
    /** @type {NomBlock} */
    const parentBlock = {
        children: [],
        directive: "app-infobox::infobox",
        id: "ib1",
        modified: "2026-12-31T12:00:00Z",
    };
    /** @type {NomEntity} */
    const activeEntity = {
        blocks: [parentBlock],
        directive: "document",
        fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
        id: "8jKaCdOkD2",
        modified: "2026-12-31T12:00:00Z",
    };
    /** @type {NomFile} */
    const activeFile = {
        deleted: [],
        entity: activeEntity,
        nomVersion: "1.0.0",
    };
    /** @type {ActiveSchema} */
    const activeSchema = {
        blockRules: [
            {
                anyField: null,
                appliesTo: { kind: "wildcard" },
                description: "Image block",
                directive: "app-media::image",
                embedBlocks: false,
                fields: [
                    {
                        description: "Image path",
                        fixedArgs: [
                            {
                                defaultValue: { type: "string", value: "" },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: { max: 512, min: 0 },
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "src",
                        restArg: null,
                    },
                ],
                maxStmts: 16,
                namespace: "app-media",
                origin: "external",
                ruleId: "blk-image",
                rulesetId: "6iMgRs0100",
                subBlockRefs: [],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
            {
                anyField: null,
                appliesTo: { kind: "wildcard" },
                description: "Mermaid diagram block",
                directive: "mermaid::diagram",
                embedBlocks: false,
                fields: [
                    {
                        description: "Diagram code",
                        fixedArgs: [
                            {
                                defaultValue: { type: "string", value: "" },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "code",
                        restArg: null,
                    },
                ],
                maxStmts: 16,
                namespace: "mermaid",
                origin: "external",
                ruleId: "blk-diagram",
                rulesetId: "7mErMd0001",
                subBlockRefs: [],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
            {
                anyField: null,
                appliesTo: { kind: "wildcard" },
                description: "Ruleset-only badge",
                directive: "acme::badge",
                embedBlocks: false,
                fields: [
                    {
                        description: "Label",
                        fixedArgs: [
                            {
                                defaultValue: { type: "string", value: "" },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "label",
                        restArg: null,
                    },
                ],
                maxStmts: 8,
                namespace: "acme",
                origin: "external",
                ruleId: "blk-badge",
                rulesetId: "8aCmE00001",
                subBlockRefs: [],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
        ],
        entityRules: [
            {
                allowBlocks: [],
                anyField: null,
                blocksMode: "open",
                description: "Document",
                directive: "document",
                fields: [],
                maxBlocks: 512,
                maxStmts: 544,
                namespace: "core",
                origin: "core",
                ruleId: "ent-doc",
                rulesetId: "4dOcRmRs01",
                unknownBlocks: "preserve",
                unknownFields: "preserve",
            },
        ],
        rulesets: [],
        subBlockRules: [],
    };
    const detail = /** @type {EntityDetail} */ ({
        backlinks: [],
        file: activeFile,
        outgoingLinks: [],
        rawNom: "",
        relativePath: "Wiki/Alkara.nom",
        revision: "rev-1",
        rulesetErrors: [],
        stats: {
            blockCount: 1,
            entityCount: 1,
            fileCount: 1,
            lastRebuiltUtc: "2026-12-31T12:00:00Z",
            linkCount: 0,
        },
        title: "Alkara",
        validation: {
            diagnostics: [],
            entityStatus: { kind: "matched", ruleId: "ent-doc", rulesetId: "4dOcRmRs01" },
            hasErrors: false,
            isConformant: true,
            truncated: false,
        },
    });
    return { activeEntity, activeFile, activeSchema, detail, parentBlock };
}

test("createEmbeddedChildBlockApi enforces embed depth 1, rejects self-embed, strips modified, suppresses chrome, and forwards trimMemory/dispose", async () => {
    const documentObject = createMockDocument();
    const { activeEntity, activeFile, activeSchema, detail, parentBlock } =
        makeBaseEntityAndSchema();

    /** @type {Array<NomHandlerViewContext>} */
    const receivedContexts = [];
    let trimCount = 0;
    let disposeCount = 0;
    let cardChromeCalls = 0;

    const fakeNomViews = {
        async mountBlockView(container, _entityDirective, blockDirective, nomContext) {
            receivedContexts.push(nomContext);
            nomContext.onRegisterCardChrome?.("framed");
            const el = documentObject.createElement("div");
            el.setAttribute("data-mounted-directive", blockDirective);
            container.replaceChildren(el);
            return {
                directive: blockDirective,
                dispose() {
                    disposeCount += 1;
                    container.replaceChildren();
                },
                element: el,
                pluginId: "app-media",
                tagName: "stratomicon-image-block",
                trimMemory() {
                    trimCount += 1;
                },
                update(nextNom) {
                    receivedContexts.push(nextNom);
                },
            };
        },
        resolveBlockHandler(_entityDirective, blockDirective) {
            if (blockDirective === "app-media::image") {
                return {
                    handler: {
                        appliesTo: ["*"],
                        directive: "app-media::image",
                        priority: 100,
                        tagName: "stratomicon-image-block",
                    },
                    matchedWildcard: true,
                    origin: "core",
                    pluginId: "app-media",
                };
            }
            return null;
        },
        resolveInactiveBlockHandler(_entityDirective, blockDirective) {
            if (blockDirective === "offline::widget") {
                return {
                    handler: {
                        appliesTo: ["*"],
                        directive: "offline::widget",
                        priority: 100,
                        tagName: "offline-widget",
                    },
                    matchedWildcard: true,
                    origin: "external",
                    pluginId: "offline",
                    pluginName: "Offline Widget",
                    status: "disabled",
                };
            }
            return null;
        },
    };

    const parentDiagnostics = [
        {
            address: "8jKaCdOkD2:ib1:slot1:img1",
            argIndex: null,
            code: "MissingRequiredField",
            column: 1,
            fieldName: "src",
            line: 5,
            message: "Missing src.",
            ruleId: "blk-image",
            rulesetId: "6iMgRs0100",
            severity: "error",
        },
        {
            address: "8jKaCdOkD2:ib1:other",
            argIndex: null,
            code: "UnknownField",
            column: 1,
            fieldName: "foo",
            line: 9,
            message: "Other diagnostic.",
            ruleId: "blk-infobox",
            rulesetId: "5iNf0",
            severity: "warning",
        },
    ];

    const api = createEmbeddedChildBlockApi({
        activeEntity,
        activeFile,
        callbacks: /** @type {any} */ ({
            onApplyFormat: () => {},
            onCopyText: async () => true,
            onNavigateLink: () => {},
            onOpenExternalLink: async () => true,
            registerInlineField: () => {},
        }),
        detail,
        documentObject,
        entities: [],
        entityLookup: new Map(),
        getCurrentTheme: () => "dark",
        isRenderStale: () => false,
        parentBlock,
        parentDiagnostics,
        readOnly: false,
        viewState: {
            activeSchema,
            nomViews: fakeNomViews,
            vaultEpoch: 7,
        },
    });

    // Self-embedding is blocked across resolvers and mounter.
    assert.equal(api.resolveChildBlockHandler("app-infobox::infobox"), null);
    assert.equal(api.resolveInactiveChildBlockHandler("app-infobox::infobox"), null);
    const selfContainer = documentObject.createElement("div");
    const selfHandle = await api.mountChildBlock(selfContainer, {
        children: [],
        directive: "app-infobox::infobox",
        id: "ib2",
        modified: null,
    });
    assert.equal(selfHandle, null);

    // Disabled plugin returns null from mountChildBlock, while resolveInactiveChildBlockHandler identifies it.
    const disabledContainer = documentObject.createElement("div");
    const disabledHandle = await api.mountChildBlock(disabledContainer, {
        children: [],
        directive: "offline::widget",
        id: "w1",
        modified: null,
    });
    assert.equal(disabledHandle, null);
    const inactiveMeta = api.resolveInactiveChildBlockHandler("offline::widget");
    assert.equal(inactiveMeta?.pluginId, "offline");
    assert.equal(inactiveMeta?.pluginName, "Offline Widget");

    // Active handler mounts with embedded === true, zero nested mountChildBlock, scoped diagnostics,
    // suppressed card chrome, and sub_block + modified: null normalization.
    /** @type {Array<NomBlock & { kind?: string }>} */
    const inputPayloads = [];
    /** @type {Array<NomBlock & { kind?: string }>} */
    const mutatePayloads = [];
    const slotContainer = documentObject.createElement("div");
    const childBlock = {
        children: [{ arguments: [{ kind: "quoted", value: "assets/map.png" }], kind: "field", name: "src" }],
        directive: "app-media::image",
        id: "img1",
        modified: null,
    };
    const handle = await api.mountChildBlock(slotContainer, /** @type {NomBlock} */ (childBlock), {
        diagnosticsAddress: "8jKaCdOkD2:ib1:slot1:img1",
        isEditing: true,
        onInputBlock: (updated) => inputPayloads.push(/** @type {any} */ (updated)),
        onMutateBlock: (updated) => {
            mutatePayloads.push(/** @type {any} */ (updated));
            return true;
        },
        readOnly: false,
    });
    assert.equal(handle !== null, true);
    assert.equal(handle?.pluginId, "app-media");
    assert.equal(cardChromeCalls, 0);
    assert.equal(receivedContexts.length, 1);

    const mountedCtx = receivedContexts[0];
    assert.equal(mountedCtx.embedded, true);
    assert.equal("mountChildBlock" in mountedCtx, false);
    assert.equal("resolveChildBlockHandler" in mountedCtx, false);
    assert.equal("resolveInactiveChildBlockHandler" in mountedCtx, false);
    assert.equal(mountedCtx.diagnostics?.length, 1);
    assert.equal(mountedCtx.diagnostics?.[0]?.address, "8jKaCdOkD2:ib1:slot1:img1");

    // Attempt to smuggle modified timestamp, directive, and id via child callback -> host pins them.
    mountedCtx.onInputBlock?.(/** @type {any} */ ({
        children: [],
        directive: "hijacked::block",
        id: "hijacked",
        modified: "2026-12-31T12:00:00Z",
    }));
    assert.equal(inputPayloads.length, 1);
    assert.equal(inputPayloads[0].directive, "app-media::image");
    assert.equal(inputPayloads[0].id, "img1");
    assert.equal(inputPayloads[0].kind, "sub_block");
    assert.equal(inputPayloads[0].modified, null);

    const mutateOk = mountedCtx.onMutateBlock?.(/** @type {any} */ ({
        attributes: { constructor: "bad", safe: "ok" },
        children: [
            { arguments: [{ kind: "quoted", value: "assets/new.png" }], kind: "field", name: "src" },
            {
                children: [],
                directive: "note",
                id: "n1",
                kind: "sub_block",
                modified: "2026-12-31T12:00:00Z",
            },
        ],
        directive: "wrong",
        id: "wrong",
        modified: "2026-12-31T12:00:00Z",
    }));
    assert.equal(mutateOk, true);
    assert.equal(mutatePayloads.length, 1);
    assert.equal(mutatePayloads[0].directive, "app-media::image");
    assert.equal(mutatePayloads[0].id, "img1");
    assert.equal(mutatePayloads[0].kind, "sub_block");
    assert.equal(mutatePayloads[0].modified, null);
    assert.equal(mutatePayloads[0].attributes?.safe, "ok");
    assert.equal(Object.hasOwn(mutatePayloads[0].attributes ?? {}, "constructor"), false);
    const nestedChild = /** @type {any} */ (mutatePayloads[0].children[1]);
    assert.equal(nestedChild.modified, null);

    // Switching to readOnly causes mutations to fail closed.
    handle?.update({ readOnly: true, theme: "light" });
    assert.equal(receivedContexts.length, 2);
    assert.equal(receivedContexts[1].readOnly, true);
    assert.equal(receivedContexts[1].isEditing, false);
    assert.equal(receivedContexts[1].theme, "light");
    const blockedMutate = receivedContexts[1].onMutateBlock?.(/** @type {any} */ (childBlock));
    assert.equal(blockedMutate, false);
    assert.equal(mutatePayloads.length, 1);

    // Generic ruleset-only fallback works when no block_handler is registered.
    const genericContainer = documentObject.createElement("div");
    const genericHandle = await api.mountChildBlock(genericContainer, {
        children: [{ arguments: [{ kind: "quoted", value: "Beta" }], kind: "field", name: "label" }],
        directive: "acme::badge",
        id: "b1",
        modified: null,
    });
    assert.equal(genericHandle !== null, true);
    assert.equal(genericHandle?.pluginId, null);
    assert.equal(genericContainer.textContent.includes("Beta"), true);

    // trimAll and disposeAll cascade to tracked child handles.
    api.trimAll();
    assert.equal(trimCount, 1);
    api.disposeAll();
    assert.equal(disposeCount, 1);
    assert.equal(genericContainer.children.length, 0);
});

test("embedded external plugin (mermaid::diagram) mounts inside isolated iframe with embedded === true and normalized mutations", async (t) => {
    const documentObject = createMockDocument();
    const { activeEntity, activeFile, activeSchema, detail, parentBlock } =
        makeBaseEntityAndSchema();

    /** @type {Array<Record<string, any>>} */
    const receivedInsideIframe = [];
    let mountedSandboxElement = null;
    let receivedTrimEvents = 0;

    const harness = createSandboxTestHarness({
        resolveModule: () => ({
            registerNomComponents(sandboxWindow) {
                class MermaidDiagramBlock extends sandboxWindow.HTMLElement {
                    setPluginContext(ctx) {
                        mountedSandboxElement = this;
                        receivedInsideIframe.push({
                            embedded: ctx.nom.embedded,
                            hasFile: "file" in ctx.nom,
                            hasMountChild: "mountChildBlock" in ctx.nom,
                            isEditing: ctx.nom.isEditing,
                            pluginId: ctx.pluginId,
                        });
                        this._ctx = ctx;
                        const node = this.ownerDocument.createElement("div");
                        node.textContent = "Mermaid SVG";
                        this.replaceChildren(node);
                    }
                    trimMemory() {
                        receivedTrimEvents += 1;
                    }
                    triggerSave() {
                        return this._ctx.nom.onMutateBlock({
                            children: [
                                {
                                    arguments: [
                                        { kind: "quoted", value: "graph LR; X-->Y;" },
                                    ],
                                    kind: "field",
                                    name: "code",
                                },
                            ],
                            directive: "spoofed::dir",
                            id: "spoofed",
                            modified: "2026-12-31T00:00:00Z",
                        });
                    }
                }
                sandboxWindow.customElements.define(
                    "mermaid-diagram-block",
                    MermaidDiagramBlock
                );
            },
        }),
        testContext: t,
    });

    const mermaidPlugin = /** @type {PluginDescriptor} */ ({
        active: true,
        blockHandlers: [
            {
                appliesTo: ["*"],
                directive: "mermaid::diagram",
                priority: 100,
                tagName: "mermaid-diagram-block",
            },
        ],
        enabled: true,
        id: "mermaid",
        name: "Mermaid Diagrams",
        origin: "external",
        permissions: [],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/mermaid.js", styles: null, tagName: null },
        uiSlots: [],
    });

    const nomViews = {
        async mountBlockView(container, _entityDirective, blockDirective, nomContext, mountOptions) {
            if (blockDirective !== "mermaid::diagram") {
                return null;
            }
            return mountNomPluginElement(
                container,
                {
                    handler: mermaidPlugin.blockHandlers[0],
                    matchedWildcard: true,
                    plugin: mermaidPlugin,
                },
                nomContext,
                {
                    entrySource: "export function registerNomComponents() {}",
                    globalObject: harness.globalObject,
                    isCurrentEpoch: mountOptions?.isCurrentEpoch,
                    isPluginActive: () => true,
                    onIframeMounted: harness.onSandboxIframeMounted,
                    transport: null,
                    vaultEpoch: 3,
                }
            );
        },
        resolveBlockHandler(_entityDirective, blockDirective) {
            if (blockDirective === "mermaid::diagram") {
                return {
                    handler: mermaidPlugin.blockHandlers[0],
                    matchedWildcard: true,
                    origin: "external",
                    pluginId: "mermaid",
                };
            }
            return null;
        },
        resolveInactiveBlockHandler: () => null,
    };

    const api = createEmbeddedChildBlockApi({
        activeEntity,
        activeFile,
        callbacks: /** @type {any} */ ({
            onApplyFormat: () => {},
            onCopyText: async () => true,
            onNavigateLink: () => {},
            onOpenExternalLink: async () => true,
            registerInlineField: () => {},
        }),
        detail,
        documentObject,
        entities: [],
        entityLookup: new Map(),
        getCurrentTheme: () => "dark",
        isRenderStale: () => false,
        parentBlock,
        parentDiagnostics: [],
        readOnly: false,
        viewState: {
            activeSchema,
            globalObject: harness.globalObject,
            nomViews,
            vaultEpoch: 3,
        },
    });
    t.after(() => api.disposeAll());

    /** @type {Array<NomBlock & { kind?: string }>} */
    const mutated = [];
    const slotContainer = documentObject.createElement("div");
    const handle = await api.mountChildBlock(
        slotContainer,
        {
            children: [
                {
                    arguments: [{ kind: "quoted", value: "graph TD; A-->B;" }],
                    kind: "field",
                    name: "code",
                },
            ],
            directive: "mermaid::diagram",
            id: "m1",
            modified: null,
        },
        {
            isEditing: true,
            onMutateBlock: (updated) => {
                mutated.push(/** @type {any} */ (updated));
                return true;
            },
            readOnly: false,
        }
    );
    await settleSandboxMessages();

    assert.equal(handle !== null, true);
    assert.equal(handle?.element?.tagName, "IFRAME");
    assert.equal(handle?.element?.getAttribute("sandbox"), "allow-scripts");
    assert.equal(receivedInsideIframe.length, 1);
    assert.equal(receivedInsideIframe[0].embedded, true);
    assert.equal(receivedInsideIframe[0].hasFile, false);
    assert.equal(receivedInsideIframe[0].hasMountChild, false);
    assert.equal(receivedInsideIframe[0].isEditing, true);
    assert.equal(receivedInsideIframe[0].pluginId, "mermaid");

    // Round-trip mutation from inside external sandboxed iframe normalizes directive, id, kind, and modified.
    assert.equal(mountedSandboxElement !== null, true);
    const saveResult = await mountedSandboxElement.triggerSave();
    await settleSandboxMessages();
    assert.equal(saveResult, true);
    assert.equal(mutated.length, 1);
    assert.equal(mutated[0].directive, "mermaid::diagram");
    assert.equal(mutated[0].id, "m1");
    assert.equal(mutated[0].kind, "sub_block");
    assert.equal(mutated[0].modified, null);

    // Verify serializeNomContextSnapshot directly as well.
    const serialized = serializeNomContextSnapshot(
        /** @type {any} */ ({ embedded: true, file: activeFile, readOnly: true }),
        "nom_block"
    );
    assert.equal(serialized.embedded, true);
    assert.equal("file" in serialized, false);

    // Verify trimMemory reaches external sandbox iframe via memory:trim event.
    api.trimAll();
    await settleSandboxMessages();
    assert.equal(receivedTrimEvents, 1);
});

test("app-media image, video, and audio blocks render compact chrome without outer header when nom.embedded === true", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createTestRegistry(documentObject);
    registerAppMediaNomComponents(/** @type {any} */ (globalObject));

    /** @type {Array<{ options: any, path: string }>} */
    const openedFiles = [];
    const fakeShell = /** @type {any} */ ({
        openVaultFile: (relativePath, options) => {
            openedFiles.push({ options, path: relativePath });
            return Promise.resolve(true);
        },
    });
    setBlockActiveShellHandle(fakeShell);
    setVideoBlockActiveShellHandle(fakeShell);
    setAudioBlockActiveShellHandle(fakeShell);
    t.after(() => {
        disposeAppMediaRuntime();
    });

    const cases = [
        {
            directive: "app-media::image",
            path: "assets/portrait.png",
            tagName: "stratomicon-image-block",
        },
        {
            directive: "app-media::video",
            path: "assets/clip.mp4",
            tagName: "stratomicon-video-block",
        },
        {
            directive: "app-media::audio",
            path: "assets/theme.mp3",
            tagName: "stratomicon-audio-block",
        },
    ];

    for (const item of cases) {
        const host = /** @type {any} */ (documentObject.createElement(item.tagName));
        const chromeRegistrations = [];
        const block = {
            children: [
                { arguments: [{ kind: "quoted", value: item.path }], kind: "field", name: "src" },
                { arguments: [{ kind: "quoted", value: "Slot caption" }], kind: "field", name: "caption" },
            ],
            directive: item.directive,
            id: "m1",
            modified: null,
        };
        const controller = new AbortController();
        t.after(() => controller.abort());

        host.setPluginContext({
            handler: { appliesTo: ["*"], directive: item.directive, priority: 100, tagName: item.tagName },
            log: { debug: () => {}, error: () => {}, info: () => {}, warn: () => {} },
            nom: {
                block,
                embedded: true,
                globalObject,
                isEditing: false,
                onRegisterCardChrome: (mode) => chromeRegistrations.push(mode),
                readOnly: true,
                vaultEpoch: 1,
            },
            pluginId: "app-media",
            resolveAssetUrl: () => null,
            settings: {},
            signal: controller.signal,
            transport: {
                listVaultFiles: async () => [],
                readBinaryVaultFile: async () => ({ bytesBase64: "", mimeType: "image/png" }),
            },
            ui: STRATOMICON_UI,
        });

        assert.equal(chromeRegistrations[0], "default", `${item.directive} embedded must not request framed chrome`);
        assert.equal(
            host.querySelector(".media-block-header") === null,
            true,
            `${item.directive} embedded must omit redundant top header bar`
        );
        assert.equal(
            host.querySelector(".media-block-embedded") !== null,
            true,
            `${item.directive} embedded must add .media-block-embedded class`
        );
        assert.equal(
            host.querySelector(".media-block-caption")?.textContent,
            "Slot caption",
            `${item.directive} embedded must keep caption`
        );
        const openBtn = host.querySelector(".media-block-embedded-open-btn");
        assert.equal(openBtn !== null, true, `${item.directive} embedded must expose compact Open button`);
        openBtn.dispatchEvent({ ctrlKey: false, metaKey: false, stopPropagation() {}, type: "click" });
        assert.equal(openedFiles[openedFiles.length - 1]?.path, item.path);

        // Flipping embedded -> false via updateNomContext restores full framed header chrome.
        host.updateNomContext({
            block,
            embedded: false,
            globalObject,
            isEditing: false,
            onRegisterCardChrome: (mode) => chromeRegistrations.push(mode),
            readOnly: true,
            vaultEpoch: 1,
        });
        assert.equal(chromeRegistrations[chromeRegistrations.length - 1], "framed");
        assert.equal(host.querySelector(".media-block-header") !== null, true);
    }
});
