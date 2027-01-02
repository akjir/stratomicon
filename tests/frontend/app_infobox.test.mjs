// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Comprehensive unit and integration tests for Optional Core `app-infobox` (`app-infobox::infobox`):
 * - Pure AST round-trips (`parseInfoboxBlock` / `serializeInfoboxBlock`), `block.attributes`
 *   (`fixed=top`) preservation, exact key preservation, German umlaut slugifier, multi-value
 *   `arg rest` rows, `NOM-EXT-001` unknown field/sub-block preservation, and `modified: null`
 *   enforcement on depth >= 3 nested sub-blocks
 * - Markdown summary serialization (`serializeInfoboxMarkdown`)
 * - `<stratomicon-infobox-block>` resting Framed Block Card (`onRegisterCardChrome("framed")`),
 *   ephemeral Display section collapse, `Copy` Markdown button, layout/accent/badge rendering,
 *   keyed embedded child block mounting (`app-media::image` Core and `mermaid::diagram` sandboxed
 *   External), Archetype 6 disabled-plugin degradation, `trimMemory()` cascade, and full disposal
 * - Archetype 3 inline editor: fresh-block starter seed, UTF-8 display label & optional query-key
 *   edit, multi-value row add/remove, `nom.registerInlineField` & `nom.onRegisterFormatHandler`,
 *   `+ Add image` shortcut, generic `+ Embed block...` picker (excluding self-embed), embedded
 *   child inline editing with scoped `Escape`, and `Ctrl+Enter` commit
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountNomPluginElement } from "../../frontend/plugin-host/nom_views.js";
import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import { createEmbeddedChildBlockApi } from "../../plugins/core/app-docs/ui/embedded_child_block_mount.js";
import {
    APP_INFOBOX_BLOCK_DIRECTIVE,
    INFOBOX_BLOCK_TAG_NAME,
    disposePluginRuntime,
    registerNomComponents,
    trimPluginMemory,
} from "../../plugins/core/app-infobox/ui/app-infobox.js";
import { serializeInfoboxMarkdown } from "../../plugins/core/app-infobox/ui/infobox_markdown.js";
import {
    allocateSubBlockId,
    formatAutoLabel,
    isValidNomFieldKey,
    parseInfoboxBlock,
    serializeInfoboxBlock,
    slugifyFieldKey,
} from "../../plugins/core/app-infobox/ui/infobox_model.js";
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

function makeRichInfoboxBlock() {
    /** @type {NomBlock} */
    return {
        attributes: { fixed: "top" },
        children: [
            {
                children: [
                    { arguments: [{ kind: "quoted", value: "Kingdom of Alkara" }], kind: "field", name: "title" },
                    { arguments: [{ kind: "quoted", value: "Western Marches" }], kind: "field", name: "subtitle" },
                    { arguments: [{ kind: "quoted", value: "Active" }], kind: "field", name: "badge" },
                    { arguments: [{ kind: "bare", value: "success" }], kind: "field", name: "badge_tone" },
                    { arguments: [{ kind: "bare", value: "split-right" }], kind: "field", name: "layout" },
                    { arguments: [{ kind: "bare", value: "accent" }], kind: "field", name: "accent" },
                    { arguments: [{ kind: "quoted", value: "kept" }], kind: "field", name: "future_hdr_opt" },
                ],
                directive: "header",
                id: "hdr",
                kind: "sub_block",
                modified: null,
            },
            {
                children: [
                    { arguments: [{ kind: "quoted", value: "Coat of arms" }], kind: "field", name: "caption" },
                    {
                        children: [
                            { arguments: [{ kind: "quoted", value: "assets/crest.png" }], kind: "field", name: "src" },
                        ],
                        directive: "app-media::image",
                        id: "img1",
                        kind: "sub_block",
                        modified: null,
                    },
                ],
                directive: "slot",
                id: "sl1",
                kind: "sub_block",
                modified: null,
            },
            {
                children: [
                    { arguments: [{ kind: "quoted", value: "Politics" }], kind: "field", name: "title" },
                    { arguments: [{ kind: "bare", value: "true" }], kind: "field", name: "collapsed" },
                ],
                directive: "section",
                id: "sec1",
                kind: "sub_block",
                modified: null,
            },
            {
                arguments: [{ kind: "quoted", value: "[[5cApAlK001|Alkara Capital]]" }],
                kind: "field",
                name: "hauptstadt",
            },
            {
                arguments: [
                    { kind: "quoted", value: "Common" },
                    { kind: "quoted", value: "High Alkaran" },
                ],
                kind: "field",
                name: "sprachen",
            },
            {
                children: [
                    { arguments: [{ kind: "bare", value: "body" }], kind: "field", name: "placement" },
                    {
                        children: [
                            { arguments: [{ kind: "quoted", value: "graph TD; A-->B;" }], kind: "field", name: "code" },
                        ],
                        directive: "mermaid::diagram",
                        id: "m1",
                        kind: "sub_block",
                        modified: null,
                    },
                ],
                directive: "slot",
                id: "sl2",
                kind: "sub_block",
                modified: null,
            },
            {
                children: [
                    { arguments: [{ kind: "quoted", value: "Hauptstadt (Sitz)" }], kind: "field", name: "hauptstadt" },
                ],
                directive: "labels",
                id: "lbl",
                kind: "sub_block",
                modified: null,
            },
            {
                children: [{ arguments: [{ kind: "quoted", value: "v1" }], kind: "field", name: "ext_field" }],
                directive: "future::extra",
                id: "ext1",
                kind: "sub_block",
                modified: null,
            },
        ],
        directive: APP_INFOBOX_BLOCK_DIRECTIVE,
        id: "ib001",
        modified: "2027-01-01T12:00:00Z",
    };
}

test("infobox_model round-trips attributes, order, multi-value rows, umlaut slugs, and NOM-EXT-001 members losslessly", () => {
    const rawBlock = makeRichInfoboxBlock();
    const parsed = parseInfoboxBlock(rawBlock);

    assert.equal(parsed.header.title, "Kingdom of Alkara");
    assert.equal(parsed.header.badgeTone, "success");
    assert.equal(parsed.header.layout, "split-right");
    assert.equal(parsed.header.accent, "accent");
    assert.equal(parsed.header.extraChildren.length, 1);
    assert.equal(parsed.items.length, 5);
    assert.equal(parsed.items[0].kind, "slot");
    assert.equal(parsed.items[1].kind, "section");
    assert.equal(parsed.items[2].kind, "row");
    assert.equal(parsed.items[3].kind, "row");
    assert.equal(parsed.items[4].kind, "slot");
    assert.equal(parsed.unknownSubBlocks.length, 1);

    const rowCapital = /** @type {any} */ (parsed.items[2]);
    assert.equal(rowCapital.key, "hauptstadt");
    assert.equal(rowCapital.label, "Hauptstadt (Sitz)");

    const rowLanguages = /** @type {any} */ (parsed.items[3]);
    assert.equal(rowLanguages.key, "sprachen");
    assert.equal(rowLanguages.label, "Sprachen");
    assert.deepEqual(rowLanguages.values, ["Common", "High Alkaran"]);

    const serialized = serializeInfoboxBlock(rawBlock, parsed);
    assert.equal(serialized.id, "ib001");
    assert.equal(serialized.directive, APP_INFOBOX_BLOCK_DIRECTIVE);
    assert.equal(serialized.modified, "2027-01-01T12:00:00Z");
    assert.equal(serialized.attributes?.fixed, "top");

    // Verify all nested sub-blocks strictly enforce modified === null.
    for (const member of serialized.children) {
        if (member.kind === "sub_block") {
            assert.equal(member.modified, null);
            for (const nested of member.children) {
                if (nested.kind === "sub_block") {
                    assert.equal(nested.modified, null);
                }
            }
        }
    }

    // Verify labels sub-block omits default auto-labels ("Sprachen") and keeps overrides ("Hauptstadt (Sitz)").
    const labelsBlock = serialized.children.find(
        (member) => member.kind === "sub_block" && member.directive === "labels"
    );
    assert.equal(labelsBlock !== undefined, true);
    const labelNames =
        labelsBlock && labelsBlock.kind === "sub_block"
            ? labelsBlock.children.filter((m) => m.kind === "field").map((m) => m.name)
            : [];
    assert.deepEqual(labelNames, ["hauptstadt"]);

    // Verify German umlaut transliteration and collision disambiguation.
    const usedKeys = new Set(["groesse", "ueberblick"]);
    assert.equal(slugifyFieldKey("Größe", usedKeys), "groesse_2");
    assert.equal(slugifyFieldKey("Königreich / Straße", usedKeys), "koenigreich_strasse");
    assert.equal(slugifyFieldKey("123 Rang", usedKeys), "f_123_rang");
    assert.equal(formatAutoLabel("herkunft_land"), "Herkunft land");
    assert.equal(isValidNomFieldKey("valid_key-1"), true);
    assert.equal(isValidNomFieldKey("9bad"), false);

    const usedIds = new Set(["sl1"]);
    const newId = allocateSubBlockId(usedIds, "sl");
    assert.equal(newId.startsWith("sl"), true);
    assert.equal(newId !== "sl1", true);

    // Markdown summary output.
    const markdown = serializeInfoboxMarkdown(parsed, {
        formatInline: (raw) => raw.replace("[[5cApAlK001|Alkara Capital]]", "Alkara Capital"),
    });
    assert.equal(markdown.includes("### Kingdom of Alkara (Active)"), true);
    assert.equal(markdown.includes("#### Politics"), true);
    assert.equal(markdown.includes("- **Hauptstadt (Sitz):** Alkara Capital"), true);
    assert.equal(markdown.includes("- **Sprachen:** Common, High Alkaran"), true);
});

test("stratomicon-infobox-block renders resting Framed Card, ephemeral section collapse, embedded Core + External sandbox blocks, disabled degradation, and trimMemory", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createTestRegistry(documentObject);
    registerNomComponents(/** @type {any} */ (globalObject));
    t.after(() => disposePluginRuntime());

    const block = makeRichInfoboxBlock();
    const activeEntity = {
        blocks: [block],
        directive: "document",
        fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
        id: "5rLmAlK001",
        modified: "2027-01-01T12:00:00Z",
    };
    const activeFile = { deleted: [], entity: activeEntity, nomVersion: "1.0.0" };

    let externalMountedCount = 0;
    let externalTrimCount = 0;
    const harness = createSandboxTestHarness({
        resolveModule: () => ({
            registerNomComponents(sandboxWindow) {
                class MermaidBlock extends sandboxWindow.HTMLElement {
                    setPluginContext(ctx) {
                        externalMountedCount += 1;
                        assert.equal(ctx.nom.embedded, true);
                        const div = this.ownerDocument.createElement("div");
                        div.textContent = "Mermaid Diagram";
                        this.replaceChildren(div);
                    }
                    trimMemory() {
                        externalTrimCount += 1;
                    }
                }
                sandboxWindow.customElements.define("mermaid-diagram-block", MermaidBlock);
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
        name: "Mermaid",
        origin: "external",
        permissions: [],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/mermaid.js", styles: null, tagName: null },
        uiSlots: [],
    });

    const nomViews = {
        async mountBlockView(container, _entityDir, blockDirective, nomContext, mountOptions) {
            if (blockDirective === "mermaid::diagram") {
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
                        vaultEpoch: 1,
                    }
                );
            }
            return null;
        },
        resolveBlockHandler(_entityDir, blockDirective) {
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
        resolveInactiveBlockHandler(_entityDir, blockDirective) {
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
                    pluginName: "Media",
                    status: "disabled",
                };
            }
            return null;
        },
    };

    const embeddedApi = createEmbeddedChildBlockApi({
        activeEntity: /** @type {any} */ (activeEntity),
        activeFile: /** @type {any} */ (activeFile),
        callbacks: /** @type {any} */ ({
            onApplyFormat: () => {},
            onCopyText: async () => true,
            onNavigateLink: () => {},
            onOpenExternalLink: async () => true,
            registerInlineField: () => {},
        }),
        detail: /** @type {any} */ ({ file: activeFile, title: "Alkara Realm", validation: { diagnostics: [] } }),
        documentObject,
        entities: [],
        entityLookup: new Map(),
        getCurrentTheme: () => "dark",
        isRenderStale: () => false,
        parentBlock: block,
        parentDiagnostics: [],
        readOnly: true,
        viewState: {
            activeSchema: { blockRules: [], entityRules: [], rulesets: [], subBlockRules: [] },
            globalObject: harness.globalObject,
            nomViews,
            vaultEpoch: 1,
        },
    });
    t.after(() => embeddedApi.disposeAll());

    const copiedTexts = [];
    const chromeModes = [];
    const host = /** @type {any} */ (documentObject.createElement(INFOBOX_BLOCK_TAG_NAME));
    const controller = new AbortController();
    t.after(() => controller.abort());

    host.setPluginContext({
        handler: {
            appliesTo: ["*"],
            directive: APP_INFOBOX_BLOCK_DIRECTIVE,
            priority: 100,
            tagName: INFOBOX_BLOCK_TAG_NAME,
        },
        log: { debug: () => {}, error: () => {}, info: () => {}, warn: () => {} },
        nom: {
            activeSchema: { blockRules: [], entityRules: [], rulesets: [], subBlockRules: [] },
            block,
            embedded: false,
            file: activeFile,
            inlineToDisplayText: (raw) => raw.replace("[[5cApAlK001|Alkara Capital]]", "Alkara Capital"),
            isEditing: false,
            mountChildBlock: embeddedApi.mountChildBlock,
            onCopyText: async (text) => {
                copiedTexts.push(text);
                return true;
            },
            onRegisterCardChrome: (mode) => chromeModes.push(mode),
            readOnly: true,
            resolveChildBlockHandler: embeddedApi.resolveChildBlockHandler,
            resolveInactiveChildBlockHandler: embeddedApi.resolveInactiveChildBlockHandler,
            theme: "dark",
            vaultEpoch: 1,
        },
        pluginId: "app-infobox",
        resolveAssetUrl: () => null,
        settings: {},
        signal: controller.signal,
        transport: {},
        ui: STRATOMICON_UI,
    });
    await settleSandboxMessages();

    assert.equal(chromeModes[0], "framed");
    const restingRoot = host.querySelector(".app-infobox-resting");
    assert.equal(restingRoot !== null, true);
    assert.equal(restingRoot.getAttribute("data-layout"), "split-right");
    assert.equal(restingRoot.getAttribute("data-accent"), "accent");
    assert.equal(host.querySelector(".app-infobox-title")?.textContent, "Kingdom of Alkara");
    assert.equal(host.querySelector(".app-infobox-badge")?.textContent, "Active");

    // Disabled app-media::image degrades gracefully to Archetype 6 read-only notice naming "Media".
    const disabledNotice = host.querySelector('[data-disabled-embedded-directive="app-media::image"]');
    assert.equal(disabledNotice !== null, true);
    assert.equal(disabledNotice.textContent.includes('Plugin "Media" is disabled'), true);

    // Active external mermaid::diagram mounted inside isolated iframe.
    assert.equal(externalMountedCount, 1);
    const iframeEl = host.querySelector("iframe");
    assert.equal(iframeEl !== null, true);
    assert.equal(iframeEl.getAttribute("sandbox"), "allow-scripts");

    // Ephemeral Display section collapse starts collapsed (`sec1` had `collapsed true`) and toggles.
    const toggleBtn = host.querySelector('[data-section-toggle="sec1"]');
    assert.equal(toggleBtn !== null, true);
    assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");
    toggleBtn.dispatchEvent({ stopPropagation() {}, type: "click" });
    assert.equal(toggleBtn.getAttribute("aria-expanded"), "true");

    // Copy Markdown button produces formatted summary.
    const copyBtn = host.querySelector('[data-infobox-action="copy-markdown"]');
    assert.equal(copyBtn !== null, true);
    copyBtn.dispatchEvent({ stopPropagation() {}, type: "click" });
    assert.equal(copiedTexts.length, 1);
    assert.equal(copiedTexts[0].includes("### Kingdom of Alkara (Active)"), true);

    // trimPluginMemory cascades down to mounted external iframe.
    trimPluginMemory();
    await settleSandboxMessages();
    assert.equal(externalTrimCount, 1);
});

test("stratomicon-infobox-block inline editor seeds fresh block, registers inline fields, embeds via picker without self-embed, and scopes Escape", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createTestRegistry(documentObject);
    registerNomComponents(/** @type {any} */ (globalObject));
    t.after(() => disposePluginRuntime());

    const freshBlock = /** @type {NomBlock} */ ({
        attributes: { fixed: "top" },
        children: [],
        directive: APP_INFOBOX_BLOCK_DIRECTIVE,
        id: "ibNew1",
        modified: null,
    });
    /** @type {Array<NomBlock>} */
    const inputUpdates = [];
    let inlineFieldRegistrations = 0;
    let formatHandlerRegistered = false;
    let commitCount = 0;
    const mountedEmbeddedCalls = [];

    const activeSchema = /** @type {ActiveSchema} */ ({
        blockRules: [
            {
                anyField: null,
                appliesTo: { kind: "wildcard" },
                description: "Infobox",
                directive: APP_INFOBOX_BLOCK_DIRECTIVE,
                embedBlocks: false,
                fields: [],
                maxStmts: 176,
                namespace: "app-infobox",
                origin: "external",
                ruleId: "blk-infobox",
                rulesetId: "7iNfOrS001",
                subBlockRefs: [],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
            {
                anyField: null,
                appliesTo: { kind: "wildcard" },
                description: "Image",
                directive: "app-media::image",
                embedBlocks: false,
                fields: [
                    {
                        description: "Path",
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
                description: "Mermaid diagram",
                directive: "mermaid::diagram",
                embedBlocks: false,
                fields: [
                    {
                        description: "Code",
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
        ],
        entityRules: [],
        rulesets: [],
        subBlockRules: [],
    });

    const host = /** @type {any} */ (documentObject.createElement(INFOBOX_BLOCK_TAG_NAME));
    const controller = new AbortController();
    t.after(() => controller.abort());

    host.setPluginContext({
        handler: {
            appliesTo: ["*"],
            directive: APP_INFOBOX_BLOCK_DIRECTIVE,
            priority: 100,
            tagName: INFOBOX_BLOCK_TAG_NAME,
        },
        log: { debug: () => {}, error: () => {}, info: () => {}, warn: () => {} },
        nom: {
            activeSchema,
            block: freshBlock,
            embedded: false,
            file: {
                deleted: [],
                entity: { blocks: [freshBlock], directive: "document", fields: [], id: "8jKaCdOkD2", modified: null },
                nomVersion: "1.0.0",
            },
            isEditing: true,
            mountChildBlock: async (container, childBlock, opts) => {
                mountedEmbeddedCalls.push({ directive: childBlock.directive, isEditing: Boolean(opts?.isEditing) });
                const stub = documentObject.createElement("div");
                stub.textContent = `Mounted ${childBlock.directive}`;
                container.replaceChildren(stub);
                return {
                    directive: childBlock.directive,
                    dispose() {},
                    element: stub,
                    pluginId: "test",
                    tagName: "test-el",
                    trimMemory() {},
                    update() {},
                };
            },
            onApplyFormat: () => {},
            onCommitInline: () => {
                commitCount += 1;
            },
            onInputBlock: (updated) => {
                inputUpdates.push(updated);
            },
            onRegisterCardChrome: () => {},
            onRegisterCommitMode: () => {},
            onRegisterFocusTarget: () => {},
            onRegisterFormatHandler: () => {
                formatHandlerRegistered = true;
            },
            readOnly: false,
            registerInlineField: () => {
                inlineFieldRegistrations += 1;
            },
            theme: "dark",
            vaultEpoch: 1,
        },
        pluginId: "app-infobox",
        resolveAssetUrl: () => null,
        settings: {},
        signal: controller.signal,
        transport: {},
        ui: STRATOMICON_UI,
    });

    // Fresh empty block seeds starter rows while preserving fixed=top attribute.
    assert.equal(inputUpdates.length, 1);
    assert.equal(inputUpdates[0].attributes?.fixed, "top");
    assert.equal(formatHandlerRegistered, true);
    assert.equal(inlineFieldRegistrations >= 2, true);

    // Generic embed picker excludes self-embed app-infobox::infobox and includes mermaid::diagram.
    const picker = host.querySelector('[data-infobox-action="embed-block-picker"]');
    assert.equal(picker !== null, true);
    const pickerValues = picker.children.map((opt) => opt.value);
    assert.equal(pickerValues.includes(APP_INFOBOX_BLOCK_DIRECTIVE), false);
    assert.equal(pickerValues.includes("mermaid::diagram"), true);
    assert.equal(pickerValues.includes("app-media::image"), true);

    // Quick "+ Add image" button creates a hero slot with app-media::image in editing state.
    const addImageBtn = host.querySelector('[data-infobox-action="add-image-slot"]');
    assert.equal(addImageBtn !== null, true);
    addImageBtn.dispatchEvent({ stopPropagation() {}, type: "click" });
    await Promise.resolve();
    assert.equal(
        mountedEmbeddedCalls.some((c) => c.directive === "app-media::image" && c.isEditing),
        true
    );

    // Scoped Escape closes active embedded editor without propagating to outer card cancel.
    const editorRoot = host.querySelector(".app-infobox-editor");
    let escapeStopped = false;
    editorRoot.dispatchEvent({
        isComposing: false,
        key: "Escape",
        keyCode: 27,
        preventDefault() {},
        stopPropagation() {
            escapeStopped = true;
        },
        type: "keydown",
    });
    assert.equal(escapeStopped, true);

    // Ctrl+Enter commits inline editor.
    editorRoot.dispatchEvent({
        ctrlKey: true,
        isComposing: false,
        key: "Enter",
        keyCode: 13,
        metaKey: false,
        preventDefault() {},
        type: "keydown",
    });
    assert.equal(commitCount, 1);
});

test("app-infobox: blocks prototype keys, escapes XSS labels/values, and logs embedded mount failures safely", async (t) => {
    // Prototype-key rejection in slugifier, validator, and block attribute cloning.
    assert.equal(isValidNomFieldKey("__proto__"), false);
    assert.equal(isValidNomFieldKey("constructor"), false);
    assert.equal(isValidNomFieldKey("prototype"), false);
    assert.equal(slugifyFieldKey("constructor", new Set()), "constructor_field");
    assert.equal(slugifyFieldKey("prototype", new Set()), "prototype_field");

    const poisonedAttributes = Object.assign(Object.create(null), {
        constructor: "bad",
        fixed: "top",
        prototype: "bad",
    });
    const roundTripped = serializeInfoboxBlock(
        {
            attributes: poisonedAttributes,
            children: [],
            directive: APP_INFOBOX_BLOCK_DIRECTIVE,
            id: "ibSafe1",
            modified: "2027-01-01T00:00:00Z",
        },
        parseInfoboxBlock({
            children: [
                {
                    arguments: [{ kind: "quoted", value: '<img src=x onerror="alert(1)">' }],
                    kind: "field",
                    name: "region",
                },
            ],
            directive: APP_INFOBOX_BLOCK_DIRECTIVE,
            id: "ibSafe1",
            modified: "2027-01-01T00:00:00Z",
        })
    );
    assert.equal(Object.hasOwn(roundTripped.attributes ?? {}, "fixed"), true);
    assert.equal(Object.hasOwn(roundTripped.attributes ?? {}, "constructor"), false);
    assert.equal(Object.hasOwn(roundTripped.attributes ?? {}, "prototype"), false);

    // Mount rejection logs structured warning and renders Archetype 6 fallback notice.
    const documentObject = createMockDocument();
    const globalObject = createTestRegistry(documentObject);
    registerNomComponents(globalObject);
    const ElementCtor = globalObject.customElements.get(INFOBOX_BLOCK_TAG_NAME);
    const host = new ElementCtor();
    host.ownerDocument = documentObject;
    const controller = new AbortController();
    t.after(() => {
        controller.abort();
        disposePluginRuntime();
    });

    /** @type {Array<{ event: string, fields: Record<string, unknown>, message: string | null }>} */
    const warnings = [];
    const blockWithSlot = {
        children: [
            {
                children: [
                    {
                        children: [
                            { arguments: [{ kind: "quoted", value: "graph TD; A-->B" }], kind: "field", name: "code" },
                        ],
                        directive: "mermaid::diagram",
                        id: "mFail1",
                        kind: "sub_block",
                        modified: null,
                    },
                ],
                directive: "slot",
                id: "slFail1",
                kind: "sub_block",
                modified: null,
            },
            {
                arguments: [{ kind: "quoted", value: '<svg onload="alert(1)">' }],
                kind: "field",
                name: "summary",
            },
        ],
        directive: APP_INFOBOX_BLOCK_DIRECTIVE,
        id: "ibFail1",
        modified: "2027-01-01T00:00:00Z",
    };

    host.setPluginContext({
        log: {
            debug: async () => ({}),
            error: async () => ({}),
            info: async () => ({}),
            warn: async (event, fields, message) => {
                warnings.push({ event, fields: fields ?? {}, message: message ?? null });
                return {};
            },
        },
        nom: {
            block: blockWithSlot,
            file: { entity: { directive: "document", id: "5aLkArA001" } },
            isEditing: false,
            mountChildBlock: async () => {
                const err = new Error("sandbox failed");
                /** @type {Error & { code?: string }} */ (err).code = "sandbox_timeout";
                throw err;
            },
            onCopyText: async () => {
                const err = new Error("clipboard denied");
                /** @type {Error & { code?: string }} */ (err).code = "clipboard_denied";
                throw err;
            },
            readOnly: true,
            renderInline: (raw) => documentObject.createTextNode(raw),
            resolveInactiveChildBlockHandler: () => null,
            theme: "dark",
            vaultEpoch: 1,
        },
        pluginId: "app-infobox",
        resolveAssetUrl: () => null,
        settings: {},
        signal: controller.signal,
        transport: {},
        ui: STRATOMICON_UI,
    });

    await Promise.resolve();
    await Promise.resolve();

    // Verify XSS payload stayed text-only (no <img> or <svg> elements created).
    assert.equal(host.querySelector("svg") === null, true);
    assert.equal(host.querySelector("img") === null, true);
    assert.equal(host.textContent.includes('<svg onload="alert(1)">'), true);

    // Verify mountChildBlock rejection logged cleanly and rendered Archetype 6 fallback.
    const fallbackNotice = host.querySelector('[data-disabled-embedded-directive="mermaid::diagram"]');
    assert.equal(fallbackNotice !== null, true);
    assert.equal(
        warnings.some(
            (entry) =>
                entry.event === "embedded_child_mount_failed" &&
                entry.fields.directive === "mermaid::diagram" &&
                entry.fields.reason === "sandbox_timeout"
        ),
        true
    );

    // Verify copy failure logs warning without throwing unhandled rejection.
    const copyBtn = host.querySelector('[data-infobox-action="copy-markdown"]');
    assert.equal(copyBtn !== null, true);
    copyBtn.dispatchEvent({ stopPropagation() {}, type: "click" });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(
        warnings.some(
            (entry) =>
                entry.event === "infobox_copy_markdown_failed" &&
                entry.fields.reason === "clipboard_denied"
        ),
        true
    );
});

test("Wave 3A [BUG/MEM/UI/TRACE]: infobox disposes overwritten child handles, clears activeEmbeddedKey and stale focus, prunes collapsed sections, uses bubble switches, and logs trace spans", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createTestRegistry(documentObject);
    registerNomComponents(globalObject);
    const ElementCtor = globalObject.customElements.get(INFOBOX_BLOCK_TAG_NAME);
    const host = new ElementCtor();
    host.ownerDocument = documentObject;
    const controller = new AbortController();
    t.after(() => {
        controller.abort();
        disposePluginRuntime();
    });

    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string }>} */
    const logEntries = [];
    const log = {
        debug: async (event, fields) => {
            logEntries.push({ event, fields: fields ?? {}, level: "debug" });
            return {};
        },
        error: async (event, fields) => {
            logEntries.push({ event, fields: fields ?? {}, level: "error" });
            return {};
        },
        info: async (event, fields) => {
            logEntries.push({ event, fields: fields ?? {}, level: "info" });
            return {};
        },
        trace: async (event, fields) => {
            logEntries.push({ event, fields: fields ?? {}, level: "trace" });
            return {};
        },
        warn: async (event, fields) => {
            logEntries.push({ event, fields: fields ?? {}, level: "warn" });
            return {};
        },
    };

    // 1. Resting duplicate childKey overwrite disposes prior mounted handle cleanly and emits trace span.
    /** @type {Array<{ disposed: boolean, id: number }>} */
    const mountedHandles = [];
    const duplicateSlotBlock = {
        children: [
            {
                children: [
                    {
                        children: [
                            { arguments: [{ kind: "quoted", value: "assets/a.png" }], kind: "field", name: "src" },
                        ],
                        directive: "app-media::image",
                        id: "dupImg",
                        kind: "sub_block",
                        modified: null,
                    },
                    {
                        children: [
                            { arguments: [{ kind: "quoted", value: "assets/b.png" }], kind: "field", name: "src" },
                        ],
                        directive: "app-media::image",
                        id: "dupImg",
                        kind: "sub_block",
                        modified: null,
                    },
                ],
                directive: "slot",
                id: "dupSlot",
                kind: "sub_block",
                modified: null,
            },
            {
                children: [
                    { arguments: [{ kind: "quoted", value: "Section A" }], kind: "field", name: "title" },
                    { arguments: [{ kind: "bare", value: "false" }], kind: "field", name: "collapsed" },
                ],
                directive: "section",
                id: "secA",
                kind: "sub_block",
                modified: null,
            },
            {
                arguments: [{ kind: "quoted", value: "Val A" }],
                kind: "field",
                name: "field_a",
            },
        ],
        directive: APP_INFOBOX_BLOCK_DIRECTIVE,
        id: "ibWave3a1",
        modified: "2027-01-01T00:00:00Z",
    };

    const mountChildBlock = async () => {
        const record = { disposed: false, id: mountedHandles.length + 1 };
        mountedHandles.push(record);
        return {
            dispose() {
                record.disposed = true;
            },
            trimMemory() {},
            update() {},
        };
    };

    host.setPluginContext({
        log,
        nom: {
            block: duplicateSlotBlock,
            file: { entity: { directive: "document", id: "5aLkArA001" } },
            isEditing: false,
            mountChildBlock,
            readOnly: true,
            renderInline: (raw) => documentObject.createTextNode(raw),
            theme: "dark",
            vaultEpoch: 1,
        },
        pluginId: "app-infobox",
        resolveAssetUrl: () => null,
        settings: {},
        signal: controller.signal,
        transport: {},
        ui: STRATOMICON_UI,
    });
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(mountedHandles.length, 2);
    assert.equal(mountedHandles[0].disposed, true, "overwritten resting childKey handle must be disposed");
    assert.equal(mountedHandles[1].disposed, false, "latest resting childKey handle stays alive");
    assert.equal(
        logEntries.some(
            (entry) =>
                entry.level === "trace" &&
                entry.event === "infobox.embedded_child_mount" &&
                entry.fields.mode === "resting" &&
                typeof entry.fields.duration_ms === "number"
        ),
        true,
        "resting embedded child mount must emit trace span with duration_ms"
    );

    // 2. Collapse Section A in resting mode, remove Section A, then re-add Section A -> must NOT remember stale collapsed state.
    const secToggle = host.querySelector(".app-infobox-section-toggle");
    assert.equal(secToggle !== null, true);
    assert.equal(secToggle.getAttribute("aria-expanded"), "true");
    secToggle.dispatchEvent({ stopPropagation() {}, type: "click" });
    assert.equal(
        host.querySelector(".app-infobox-section-toggle")?.getAttribute("aria-expanded"),
        "false"
    );

    // Update block without secA so #collapsedSections prunes "secA".
    const withoutSecA = {
        ...duplicateSlotBlock,
        children: [duplicateSlotBlock.children[2]],
    };
    host.updateNomContext({
        block: withoutSecA,
        file: { entity: { directive: "document", id: "5aLkArA001" } },
        isEditing: false,
        mountChildBlock,
        readOnly: true,
        renderInline: (raw) => documentObject.createTextNode(raw),
        theme: "dark",
        vaultEpoch: 1,
    });

    // Re-add secA with default collapsed=false; pruned state must render expanded (true).
    const withSecAAgain = {
        ...duplicateSlotBlock,
        children: [duplicateSlotBlock.children[1], duplicateSlotBlock.children[2]],
    };
    host.updateNomContext({
        block: withSecAAgain,
        file: { entity: { directive: "document", id: "5aLkArA001" } },
        isEditing: false,
        mountChildBlock,
        readOnly: true,
        renderInline: (raw) => documentObject.createTextNode(raw),
        theme: "dark",
        vaultEpoch: 1,
    });
    assert.equal(
        host.querySelector(".app-infobox-section-toggle")?.getAttribute("aria-expanded"),
        "true",
        "#collapsedSections must prune removed section IDs on block update"
    );

    // 3. Edit mode: duplicate childKey disposes overwritten handle, section collapse renders as bubble switch,
    //    slot removal clears activeEmbeddedKey so Escape is not swallowed, and renderEditor clears lastFocusedInlineInput.
    mountedHandles.length = 0;
    /** @type {((kind: string) => boolean) | null} */
    let formatHandler = null;
    let formattedInputCalls = 0;
    /** @type {NomBlock | null} */
    let latestMutatedBlock = null;
    host.updateNomContext({
        block: duplicateSlotBlock,
        file: { entity: { directive: "document", id: "5aLkArA001" } },
        isEditing: true,
        mountChildBlock,
        onApplyFormat: () => {
            formattedInputCalls += 1;
        },
        onInputBlock: (nextBlock) => {
            latestMutatedBlock = nextBlock;
        },
        onRegisterFormatHandler: (handler) => {
            formatHandler = handler;
        },
        readOnly: false,
        renderInline: (raw) => documentObject.createTextNode(raw),
        theme: "dark",
        vaultEpoch: 1,
    });
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(mountedHandles.length, 2);
    assert.equal(mountedHandles[0].disposed, true, "overwritten edit childKey handle must be disposed");
    assert.equal(mountedHandles[1].disposed, false);
    assert.equal(
        logEntries.some(
            (entry) =>
                entry.level === "trace" &&
                entry.event === "infobox.embedded_child_mount" &&
                entry.fields.mode === "edit" &&
                typeof entry.fields.duration_ms === "number"
        ),
        true,
        "edit embedded child mount must emit trace span with duration_ms"
    );

    // Section collapse uses STRAT-UI bubble switch (button[role="switch"].skit-toggle), zero checkbox inputs.
    assert.equal(host.querySelectorAll('input[type="checkbox"]').length, 0);
    const collapseSwitch = host.querySelector('button[role="switch"].skit-toggle');
    assert.equal(collapseSwitch !== null, true);
    assert.equal(collapseSwitch.getAttribute("aria-checked"), "false");
    collapseSwitch.dispatchEvent({ type: "click" });
    assert.equal(collapseSwitch.getAttribute("aria-checked"), "true");
    assert.equal(latestMutatedBlock !== null, true);
    const parsedAfterToggle = parseInfoboxBlock(latestMutatedBlock);
    const toggledSection = parsedAfterToggle.items.find((item) => item.kind === "section");
    assert.equal(toggledSection?.kind === "section" && toggledSection.collapsed, true);

    // Focus an inline input, verify formatHandler applies to it, then trigger renderEditor via editToggle
    // and verify stale detached lastFocusedInlineInput was cleared (formatHandler does not call onApplyFormat).
    const titleInput = host.querySelector('input[aria-label="Infobox title"]');
    assert.equal(titleInput !== null, true);
    titleInput.dispatchEvent({ type: "focus" });
    formatHandler?.("bold");
    assert.equal(formattedInputCalls, 1);

    // Enter embedded edit on first child -> triggers renderEditor(), clearing lastFocusedInlineInput.
    const editChildButtons = host
        .querySelectorAll("button")
        .filter((btn) => btn.textContent === "Edit block");
    assert.equal(editChildButtons.length, 2);
    editChildButtons[0].dispatchEvent({ stopPropagation() {}, type: "click" });
    formatHandler?.("bold");
    assert.equal(
        formattedInputCalls,
        1,
        "renderEditor must clear lastFocusedInlineInput so format does not target detached input"
    );

    // Remove the slot item directly (via the slot card's Remove button) while activeEmbeddedKey is set;
    // Escape must then NOT be stopped (because activeEmbeddedKey was cleared on slot removal).
    const removeButtons = host
        .querySelectorAll("button")
        .filter((btn) => btn.textContent === "Remove");
    // Remove both embedded children so the slot itself is removed, or click slot remove button if present.
    const slotRemoveButton = host.querySelector('.app-infobox-editor-slot .btn-ghost-danger[aria-label="Remove item"]');
    if (slotRemoveButton !== null) {
        slotRemoveButton.dispatchEvent({ stopPropagation() {}, type: "click" });
    } else if (removeButtons.length > 0) {
        removeButtons[0].dispatchEvent({ stopPropagation() {}, type: "click" });
    }
    let escapeStopped = false;
    const editorRoot = host.querySelector("[data-infobox-editor]");
    assert.equal(editorRoot !== null, true);
    editorRoot.dispatchEvent({
        isComposing: false,
        key: "Escape",
        keyCode: 27,
        preventDefault() {},
        stopPropagation() {
            escapeStopped = true;
        },
        type: "keydown",
    });
    assert.equal(
        escapeStopped,
        false,
        "removing owning slot must clear activeEmbeddedKey so Escape propagates cleanly"
    );
});
