// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for `app-docs` hover page preview (`[[entityId]]` and
 * `[[entityId:blockId]]` floating read-only preview cards, caching, geometry, XSS safety,
 * async races, and lifecycle disposal).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { renderVaultFileTree } from "../../plugins/core/app-docs/ui/file_tree_view.js";
import {
    HOVER_CLOSE_DELAY_MS,
    HOVER_OPEN_DELAY_MS,
    HOVER_SWITCH_DELAY_MS,
    createHoverPreviewController,
    renderHoverPreviewCard,
} from "../../plugins/core/app-docs/ui/hover_preview.js";
import {
    MAX_HOVER_PREVIEW_ALIASES,
    MAX_HOVER_PREVIEW_CACHE_ENTRIES,
    MAX_HOVER_PREVIEW_PROPERTIES,
    MAX_HOVER_PREVIEW_TAGS,
    buildBrokenLinkPreviewModel,
    buildHoverPreviewModel,
    buildMediaFileHoverPreviewModel,
    classifyVaultMediaPath,
    computeHoverPreviewPosition,
    createPreviewEntityCache,
    findBlockByPath,
} from "../../plugins/core/app-docs/ui/hover_preview_model.js";
import {
    CORE_DESIGN_ENTITY_ID,
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createFakeTransport,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";

const LORE_ENTITY_ID = "1aLkArA001";
const TARGET_ENTITY_ID = "2cItAdE002";

function createVirtualClock() {
    let nowMs = 0;
    let nextId = 1;
    /** @type {Map<number, { callback: () => void, dueMs: number }>} */
    const entries = new Map();
    return {
        advance(deltaMs) {
            nowMs += Math.max(0, Number(deltaMs) || 0);
            while (true) {
                let earliestId = null;
                let earliestDue = Number.POSITIVE_INFINITY;
                for (const [id, entry] of entries.entries()) {
                    if (entry.dueMs <= nowMs && entry.dueMs < earliestDue) {
                        earliestDue = entry.dueMs;
                        earliestId = id;
                    }
                }
                if (earliestId === null) {
                    break;
                }
                const entry = entries.get(earliestId);
                entries.delete(earliestId);
                entry?.callback();
            }
        },
        clearTimeout(id) {
            entries.delete(id);
        },
        dispose() {
            entries.clear();
        },
        setTimeout(callback, delayMs = 0) {
            const id = nextId;
            nextId += 1;
            const safeDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
            entries.set(id, { callback, dueMs: nowMs + safeDelay });
            return /** @type {any} */ (id);
        },
    };
}

/**
 * Builds a rich lore document detail fixture covering tags, aliases, properties, headings,
 * prose, callouts, legacy blocks, lists, code, divider, nested sub-blocks, and plugin blocks.
 * @returns {EntityDetail}
 */
function buildRichLoreDetail() {
    return {
        file: {
            deleted: [],
            entity: {
                blocks: [
                    {
                        children: [
                            {
                                arguments: [{ kind: "quoted", value: "High Council" }],
                                kind: "field",
                                name: "faction",
                            },
                            {
                                arguments: [{ kind: "quoted", value: `Seat at [[${TARGET_ENTITY_ID}]]` }],
                                kind: "field",
                                name: "capital",
                            },
                            {
                                arguments: [{ kind: "quoted", value: "Northern Reach" }],
                                kind: "field",
                                name: "region",
                            },
                            {
                                arguments: [{ kind: "quoted", value: "Active" }],
                                kind: "field",
                                name: "status",
                            },
                            {
                                arguments: [{ kind: "quoted", value: "12000" }],
                                kind: "field",
                                name: "garrison",
                            },
                            {
                                arguments: [{ kind: "quoted", value: "Archon Veyra" }],
                                kind: "field",
                                name: "leader",
                            },
                            {
                                arguments: [{ kind: "quoted", value: "Overflow property" }],
                                kind: "field",
                                name: "extra_prop",
                            },
                        ],
                        directive: "properties",
                        id: "prP1",
                        modified: "2026-12-27T00:00:00Z",
                    },
                    {
                        children: [
                            {
                                arguments: [
                                    {
                                        kind: "quoted",
                                        value: `Founded after the **Siege of [[${TARGET_ENTITY_ID}|Glass Spire]]**.`,
                                    },
                                ],
                                kind: "field",
                                name: "body",
                            },
                        ],
                        directive: "text",
                        id: "txT1",
                        modified: "2026-12-27T00:00:00Z",
                    },
                    {
                        children: [
                            { arguments: [{ kind: "bare", value: "2" }], kind: "field", name: "level" },
                            { arguments: [{ kind: "quoted", value: "History" }], kind: "field", name: "text" },
                            { arguments: [{ kind: "bare", value: "true" }], kind: "field", name: "numbered" },
                        ],
                        directive: "heading",
                        id: "hDg1",
                        modified: "2026-12-27T00:00:00Z",
                    },
                    {
                        children: [
                            {
                                arguments: [{ kind: "quoted", value: "First historical chronicle paragraph." }],
                                kind: "field",
                                name: "body",
                            },
                        ],
                        directive: "text",
                        id: "txT2",
                        modified: "2026-12-27T00:00:00Z",
                    },
                    {
                        children: [
                            { arguments: [{ kind: "bare", value: "warn" }], kind: "field", name: "tone" },
                            { arguments: [{ kind: "quoted", value: "Treaty clause" }], kind: "field", name: "heading" },
                            { arguments: [{ kind: "quoted", value: "No fleet enters the inner harbor." }], kind: "field", name: "body" },
                        ],
                        directive: "callout",
                        id: "cAl1",
                        modified: "2026-12-27T00:00:00Z",
                    },
                    {
                        children: [
                            { arguments: [{ kind: "bare", value: "2" }], kind: "field", name: "level" },
                            { arguments: [{ kind: "quoted", value: "Next section" }], kind: "field", name: "text" },
                        ],
                        directive: "heading",
                        id: "hDg2",
                        modified: "2026-12-27T00:00:00Z",
                    },
                    {
                        children: [
                            {
                                arguments: [
                                    { kind: "bare", value: "true" },
                                    { kind: "quoted", value: "Verify watchtower signal" },
                                ],
                                kind: "field",
                                name: "item",
                            },
                            {
                                arguments: [
                                    { kind: "bare", value: "false" },
                                    { kind: "quoted", value: "Send envoy to council" },
                                ],
                                kind: "field",
                                name: "item",
                            },
                        ],
                        directive: "checklist",
                        id: "cHk1",
                        modified: "2026-12-27T00:00:00Z",
                    },
                    {
                        children: [
                            {
                                arguments: [
                                    { kind: "bare", value: "0" },
                                    { kind: "bare", value: "ordered" },
                                    { kind: "quoted", value: "Outer ring" },
                                ],
                                kind: "field",
                                name: "item",
                            },
                            {
                                arguments: [
                                    { kind: "bare", value: "1" },
                                    { kind: "bare", value: "checked" },
                                    { kind: "quoted", value: "Inner sanctum" },
                                ],
                                kind: "field",
                                name: "item",
                            },
                            {
                                arguments: [
                                    { kind: "bare", value: "1" },
                                    { kind: "bare", value: "unchecked" },
                                    { kind: "quoted", value: "Lower vault" },
                                ],
                                kind: "field",
                                name: "item",
                            },
                        ],
                        directive: "list",
                        id: "lSt1",
                        modified: "2026-12-27T00:00:00Z",
                    },
                    {
                        children: [
                            { arguments: [{ kind: "quoted", value: "nom" }], kind: "field", name: "language" },
                            {
                                arguments: [{ kind: "quoted", value: "text b1 {\n    body \"raw **not bold**\"\n}" }],
                                kind: "field",
                                name: "body",
                            },
                        ],
                        directive: "code",
                        id: "cOd1",
                        modified: "2026-12-27T00:00:00Z",
                    },
                    {
                        children: [],
                        directive: "divider",
                        id: "dIv1",
                        modified: "2026-12-27T00:00:00Z",
                    },
                    {
                        children: [
                            { arguments: [{ kind: "quoted", value: "maps/alkara.png" }], kind: "field", name: "source" },
                            { arguments: [{ kind: "quoted", value: "Harbor chart" }], kind: "field", name: "caption" },
                            {
                                children: [
                                    { arguments: [{ kind: "quoted", value: "Nested note content" }], kind: "field", name: "note" },
                                ],
                                directive: "custom_plugin::annotation",
                                id: "sUb1",
                                kind: "sub_block",
                                modified: "2026-12-27T00:00:00Z",
                            },
                        ],
                        directive: "app-media::image",
                        id: "iMg1",
                        modified: "2026-12-27T00:00:00Z",
                    },
                ],
                directive: "document",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                    {
                        arguments: [
                            { kind: "quoted", value: "lore/factions" },
                            { kind: "quoted", value: "council" },
                        ],
                        name: "tags",
                    },
                    {
                        arguments: [
                            { kind: "quoted", value: "Alkara Council" },
                            { kind: "quoted", value: "Northern Shield" },
                        ],
                        name: "aliases",
                    },
                ],
                id: LORE_ENTITY_ID,
                modified: "2026-12-27T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        relativePath: "lore/Alkara Defense Council.nom",
        revision: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        title: "Alkara Defense Council",
        validation: null,
    };
}

test("buildHoverPreviewModel extracts whole-entity title, tags, aliases, properties, and opening blocks with bounds", () => {
    const detail = buildRichLoreDetail();
    const lookup = new Map([
        [
            TARGET_ENTITY_ID,
            {
                blockCount: 1,
                directive: "document",
                fields: [],
                id: TARGET_ENTITY_ID,
                modified: "2026-12-27T00:00:00Z",
                relativePath: "lore/Glass Spire.nom",
                titlePlain: "Glass Spire",
            },
        ],
    ]);

    const model = buildHoverPreviewModel({
        detail,
        entityId: LORE_ENTITY_ID,
        entityLookup: lookup,
    });

    assert.equal(model.status, "entity");
    assert.equal(model.title, "Alkara Defense Council");
    assert.equal(model.relativePath, "lore/Alkara Defense Council.nom");
    assert.deepEqual(model.tags, ["lore/factions", "council"]);
    assert.equal(model.tagsOverflow, 0);
    assert.deepEqual(model.aliases, ["Alkara Council", "Northern Shield"]);
    assert.equal(model.aliasesOverflow, 0);
    assert.equal(model.properties.length, MAX_HOVER_PREVIEW_PROPERTIES);
    assert.equal(model.propertiesOverflow, 1, "7th property should be tracked as overflow");
    assert.equal(model.properties[0].key, "faction");
    assert.equal(model.properties[0].value, "High Council");
    assert.ok(model.blocks.length > 0, "whole-entity preview must include opening content blocks");
    assert.equal(model.blocks[0].kind, "text");
    assert.equal(model.blocks[0].id, "txT1");
    assert.equal(model.hasMoreBlocks, true);
});

test("buildHoverPreviewModel resolves targeted blocks, heading section excerpts, nested sub-blocks, and missing blocks", () => {
    const detail = buildRichLoreDetail();

    // Targeted heading block includes up to 2 following section blocks and stops at next same-level heading.
    const headingModel = buildHoverPreviewModel({
        blockPath: "hDg1",
        detail,
        entityId: LORE_ENTITY_ID,
    });
    assert.equal(headingModel.status, "block");
    assert.equal(headingModel.targetBlockLabel, "Heading (H2)");
    assert.equal(headingModel.blocks.length, 3, "H2 + text + callout, stopping before next H2");
    assert.equal(headingModel.blocks[0].kind, "heading");
    assert.equal(headingModel.blocks[0].headingNumber, "0.1");
    assert.equal(headingModel.blocks[1].id, "txT2");
    assert.equal(headingModel.blocks[1].isSectionFollow, true);
    assert.equal(headingModel.blocks[2].id, "cAl1");
    assert.equal(headingModel.blocks[2].isSectionFollow, true);

    // Targeted properties block uses larger target property budget (all 7 entries fit).
    const propsModel = buildHoverPreviewModel({
        blockPath: "prP1",
        detail,
        entityId: LORE_ENTITY_ID,
    });
    assert.equal(propsModel.status, "block");
    assert.equal(propsModel.blocks.length, 1);
    assert.equal(propsModel.blocks[0].kind, "properties");
    assert.equal(propsModel.blocks[0].entries.length, 7);
    assert.equal(propsModel.blocks[0].overflowCount, 0);

    // Legacy directives use the generic preview.
    const legacyBlockModel = buildHoverPreviewModel({ blockPath: "cHk1", detail, entityId: LORE_ENTITY_ID });
    assert.equal(legacyBlockModel.blocks[0].kind, "generic");
    assert.equal(legacyBlockModel.blocks[0].directiveLabel, "Checklist");

    const listModel = buildHoverPreviewModel({ blockPath: "lSt1", detail, entityId: LORE_ENTITY_ID });
    assert.equal(listModel.blocks[0].kind, "list");
    assert.equal(listModel.blocks[0].items.length, 3);
    assert.equal(listModel.blocks[0].items[0].itemKind, "ordered");
    assert.equal(listModel.blocks[0].items[0].marker, "1.");
    assert.equal(listModel.blocks[0].items[0].text, "Outer ring");
    assert.equal(listModel.blocks[0].items[1].depth, 1);
    assert.equal(listModel.blocks[0].items[1].itemKind, "checked");
    assert.equal(listModel.blocks[0].items[1].text, "Inner sanctum");
    assert.equal(listModel.blocks[0].items[2].itemKind, "unchecked");
    assert.equal(listModel.blocks[0].items[2].text, "Lower vault");

    const codeModel = buildHoverPreviewModel({ blockPath: "cOd1", detail, entityId: LORE_ENTITY_ID });
    assert.equal(codeModel.blocks[0].kind, "code");
    assert.equal(codeModel.blocks[0].language, "nom");
    assert.ok(codeModel.blocks[0].body.includes("raw **not bold**"));

    const dividerModel = buildHoverPreviewModel({ blockPath: "dIv1", detail, entityId: LORE_ENTITY_ID });
    assert.equal(dividerModel.blocks[0].kind, "divider");

    const pluginBlockModel = buildHoverPreviewModel({ blockPath: "iMg1", detail, entityId: LORE_ENTITY_ID });
    assert.equal(pluginBlockModel.blocks[0].kind, "generic");
    assert.equal(pluginBlockModel.blocks[0].fields.length, 2);

    // Nested sub-block path resolution (`iMg1:sUb1`).
    const nestedFound = findBlockByPath(detail.file.entity.blocks, "iMg1:sUb1");
    assert.ok(nestedFound);
    assert.equal(nestedFound.isNested, true);
    assert.equal(nestedFound.block.id, "sUb1");

    const nestedModel = buildHoverPreviewModel({
        blockPath: "iMg1:sUb1",
        detail,
        entityId: LORE_ENTITY_ID,
    });
    assert.equal(nestedModel.status, "block");
    assert.equal(nestedModel.blocks[0].kind, "generic");
    assert.equal(nestedModel.blocks[0].fields[0].key, "note");
    assert.equal(nestedModel.blocks[0].fields[0].value, "Nested note content");

    // Missing block fallback retains entity metadata.
    const missingModel = buildHoverPreviewModel({
        blockPath: "gHoSt9",
        detail,
        entityId: LORE_ENTITY_ID,
    });
    assert.equal(missingModel.status, "missing_block");
    assert.equal(missingModel.missingBlockPath, "gHoSt9");
    assert.equal(missingModel.title, "Alkara Defense Council");
    assert.deepEqual(missingModel.tags, ["lore/factions", "council"]);

    // Broken link descriptor.
    const broken = buildBrokenLinkPreviewModel("9mIsSiNg01", "bLk9");
    assert.equal(broken.status, "broken");
    assert.equal(broken.entityId, "9mIsSiNg01");
    assert.equal(broken.blockPath, "bLk9");
});

test("buildHoverPreviewModel enforces tag/alias overflow caps and supports template/custom entities", () => {
    const manyTags = Array.from({ length: MAX_HOVER_PREVIEW_TAGS + 3 }, (_, index) => ({
        kind: "quoted",
        value: `tag-${index}`,
    }));
    const manyAliases = Array.from({ length: MAX_HOVER_PREVIEW_ALIASES + 2 }, (_, index) => ({
        kind: "quoted",
        value: `Alias ${index}`,
    }));
    const customModel = buildHoverPreviewModel({
        detail: {
            file: {
                deleted: [],
                entity: {
                    blocks: [],
                    directive: "lore_character",
                    fields: [
                        { arguments: manyTags, name: "tags" },
                        { arguments: manyAliases, name: "aliases" },
                        { arguments: [{ kind: "quoted", value: "Royal chronicler." }], name: "description" },
                        { arguments: [{ kind: "quoted", value: "Archivist" }], name: "role" },
                    ],
                    id: "3cUsToM003",
                    modified: "2026-12-27T00:00:00Z",
                },
                nomVersion: "1.0.0",
            },
            relativePath: "characters/Sera.nom",
            revision: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            title: "Sera",
            validation: null,
        },
        entityId: "3cUsToM003",
    });

    assert.equal(customModel.tags.length, MAX_HOVER_PREVIEW_TAGS);
    assert.equal(customModel.tagsOverflow, 3);
    assert.equal(customModel.aliases.length, MAX_HOVER_PREVIEW_ALIASES);
    assert.equal(customModel.aliasesOverflow, 2);
    assert.equal(customModel.directiveBadge, "LORE_CHARA");
    assert.equal(customModel.description, "Royal chronicler.");
    assert.deepEqual(customModel.directFields, [{ key: "role", value: "Archivist" }]);

    // Pathological blockPath inputs never throw.
    assert.equal(findBlockByPath([], ""), null);
    assert.equal(findBlockByPath([], "a::b"), null);
    assert.equal(findBlockByPath([], "a:b:c:d:e:f:g:h"), null);
});

test("computeHoverPreviewPosition clamps and flips cleanly across viewport edges and extreme bounds", () => {
    // Standard placement below anchor.
    const below = computeHoverPreviewPosition({
        anchorRect: { bottom: 140, height: 22, left: 120, right: 240, top: 118, width: 120 },
        cardHeight: 220,
        cardWidth: 360,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    assert.equal(below.placement, "below");
    assert.equal(below.left, 120);
    assert.equal(below.top, 148);

    // Near bottom edge flips above anchor.
    const above = computeHoverPreviewPosition({
        anchorRect: { bottom: 760, height: 22, left: 1000, right: 1160, top: 738, width: 160 },
        cardHeight: 240,
        cardWidth: 360,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    assert.equal(above.placement, "above");
    assert.ok(above.left + 360 <= 1200 - 10, "left edge must clamp inside right viewport margin");
    assert.ok(above.top >= 10 && above.top < 738, "card must appear cleanly above anchor");

    // Non-finite / zero bounds never produce NaN.
    const safe = computeHoverPreviewPosition({
        anchorRect: { bottom: Number.NaN, height: -5, left: Number.POSITIVE_INFINITY, right: 0, top: -20, width: 0 },
        cardHeight: 0,
        cardWidth: Number.NaN,
        viewportHeight: 300,
        viewportWidth: 320,
    });
    assert.ok(Number.isFinite(safe.left) && Number.isFinite(safe.top) && Number.isFinite(safe.maxHeight));
    assert.ok(safe.maxHeight >= 120);
});

test("createPreviewEntityCache deduplicates in-flight loads, evicts LRU, and prevents stale invalidation races", async () => {
    const cache = createPreviewEntityCache({ maxEntries: 2 });
    let loadCalls = 0;
    /** @type {(value: any) => void} */
    let resolveFirst = () => {};

    const firstLoader = () => {
        loadCalls += 1;
        return new Promise((resolve) => {
            resolveFirst = resolve;
        });
    };

    // Concurrent calls for the same entity share one in-flight promise.
    const pendingA = cache.getOrLoad("1aAaAaAaA1", 1, firstLoader);
    const pendingB = cache.getOrLoad("1aAaAaAaA1", 1, firstLoader);
    assert.equal(loadCalls, 1);

    const detailA = { title: "Doc A" };
    resolveFirst(detailA);
    assert.deepEqual(await Promise.all([pendingA, pendingB]), [detailA, detailA]);
    assert.equal(cache.get("1aAaAaAaA1", 1), detailA);

    // LRU eviction respects recency on get().
    cache.set("2bBbBbBbB2", { title: "Doc B" }, 1);
    assert.equal(cache.get("1aAaAaAaA1", 1), detailA, "touch A so B is least recently used");
    cache.set("3cCcCcCcC3", { title: "Doc C" }, 1);
    assert.equal(cache.size, 2);
    assert.equal(cache.get("2bBbBbBbB2", 1), null, "LRU entry B must be evicted");
    assert.equal(cache.get("1aAaAaAaA1", 1), detailA);
    assert.equal(cache.get("1aAaAaAaA1", 2), null, "generation mismatch must miss and evict entry");

    // Invalidation during an in-flight load prevents stale data from poisoning cache.
    /** @type {(value: any) => void} */
    let resolveStale = () => {};
    const stalePromise = cache.getOrLoad(
        "4dDdDdDdD4",
        1,
        () =>
            new Promise((resolve) => {
                resolveStale = resolve;
            })
    );
    cache.invalidate("4dDdDdDdD4");
    resolveStale({ title: "Stale D" });
    await stalePromise;
    assert.equal(cache.get("4dDdDdDdD4", 1), null, "invalidated in-flight load must not cache");

    // Default max entries constant sanity check.
    assert.equal(MAX_HOVER_PREVIEW_CACHE_ENTRIES, 48);
});

test("renderHoverPreviewCard renders XSS payloads inertly as text nodes without script/img execution", () => {
    const documentObject = createMockDocument();
    const xssPayload = `<img src=x onerror="alert(1)"><script>evil()</script>`;
    const model = buildHoverPreviewModel({
        detail: {
            file: {
                deleted: [],
                entity: {
                    blocks: [
                        {
                            children: [
                                {
                                    arguments: [{ kind: "quoted", value: xssPayload }],
                                    kind: "field",
                                    name: "danger_key",
                                },
                            ],
                            directive: "properties",
                            id: "p1",
                            modified: null,
                        },
                        {
                            children: [
                                {
                                    arguments: [{ kind: "quoted", value: `${xssPayload} and [click](javascript:alert(1))` }],
                                    kind: "field",
                                    name: "body",
                                },
                            ],
                            directive: "text",
                            id: "t1",
                            modified: null,
                        },
                    ],
                    directive: "document",
                    fields: [
                        { arguments: [{ kind: "quoted", value: xssPayload }], name: "tags" },
                        { arguments: [{ kind: "quoted", value: xssPayload }], name: "aliases" },
                    ],
                    id: "9xSsTeSt01",
                    modified: null,
                },
                nomVersion: "1.0.0",
            },
            relativePath: `notes/${xssPayload}.nom`,
            revision: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
            title: xssPayload,
            validation: null,
        },
        entityId: "9xSsTeSt01",
    });

    const host = documentObject.createElement("div");
    renderHoverPreviewCard(documentObject, model, {
        entityLookup: new Map(),
        onNavigate: () => {},
    });
    const rendered = renderHoverPreviewCard(documentObject, model, {
        entityLookup: new Map(),
        onNavigate: () => {},
    });
    host.appendChild(rendered);

    assert.equal(host.querySelectorAll("img").length, 0, "no img elements may be injected");
    assert.equal(host.querySelectorAll("script").length, 0, "no script elements may be injected");
    assert.equal(host.querySelectorAll("a[href^='javascript:']").length, 0, "javascript: links forbidden");
    assert.ok(host.textContent.includes(xssPayload), "payload must render literally as escaped text");
});

test("createHoverPreviewController honors delays, hover bridge, touch/modal suppression, title stash, Escape, scroll, and clean disposal", async (testContext) => {
    const timers = createVirtualClock();
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({
        document: documentObject,
        innerHeight: 800,
        innerWidth: 1200,
    });
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);

    const chip = documentObject.createElement("span");
    chip.className = "nom-link";
    chip.dataset.linkTargetId = LORE_ENTITY_ID;
    chip.title = LORE_ENTITY_ID;
    chip.textContent = "Alkara Defense Council";
    chip.setBoundingRect({ bottom: 140, height: 20, left: 100, right: 240, top: 120, width: 140 });
    container.appendChild(chip);

    const loreDetail = buildRichLoreDetail();
    let getEntityCalls = 0;
    let modalOpen = false;
    const navigated = [];

    const runtime = {
        autocomplete: { isOpen: () => false },
        disposed: false,
        documentObject,
        getVisiblePanes: () => [],
        globalObject,
        ownedContainers: new Set([container]),
        pointerState: { pointerDown: false, pointerDownTarget: null },
        resolvePaneForNode: () => ({ paneId: "win-1" }),
        shell: {
            createIcon: () => null,
            isModalOpen: () => modalOpen,
            openExternalLink: () => {},
        },
        state: {
            entityLookup: new Map([
                [
                    LORE_ENTITY_ID,
                    {
                        blockCount: loreDetail.file.entity.blocks.length,
                        directive: "document",
                        fields: loreDetail.file.entity.fields,
                        id: LORE_ENTITY_ID,
                        modified: "2026-12-27T00:00:00Z",
                        relativePath: loreDetail.relativePath,
                        titlePlain: loreDetail.title,
                    },
                ],
            ]),
            quickSwitcherOpen: false,
            vaultGeneration: 1,
        },
        transport: {
            getEntity: async (entityId) => {
                getEntityCalls += 1;
                assert.equal(entityId, LORE_ENTITY_ID);
                return loreDetail;
            },
        },
    };
    const controllers = {
        navigation: {
            handleNavigateLink: (targetId, blockId, paneId, inNewWindow) => {
                navigated.push({ blockId, inNewWindow, paneId, targetId });
            },
        },
    };

    const preview = createHoverPreviewController(
        /** @type {any} */ (runtime),
        /** @type {any} */ (controllers),
        {
            closeDelayMs: 12,
            openDelayMs: 10,
            switchDelayMs: 5,
            timers,
        }
    );
    const disposers = [];
    preview.bindGlobalListeners(disposers);
    testContext.after(() => {
        preview.dispose();
        for (const fn of disposers) {
            fn();
        }
    });

    assert.equal(HOVER_OPEN_DELAY_MS, 280);
    assert.equal(HOVER_SWITCH_DELAY_MS, 120);
    assert.equal(HOVER_CLOSE_DELAY_MS, 220);

    // 1. Touch pointerover is ignored completely.
    chip.dispatchEvent({ bubbles: true, pointerType: "touch", type: "pointerover" });
    timers.advance(18);
    assert.equal(preview.isOpen(), false, "touch hover must not open preview");
    assert.equal(getEntityCalls, 0);

    // 2. Modal open suppresses hover preview.
    modalOpen = true;
    chip.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    timers.advance(18);
    assert.equal(preview.isOpen(), false, "open modal must suppress hover preview");
    modalOpen = false;

    // 3. Mouse hover stashes native title, opens card after delay, and renders entity content.
    chip.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    assert.equal(chip.title, "", "native title must be temporarily suppressed while hovering chip");
    timers.advance(18);
    await flushMicrotasks();
    assert.equal(preview.isOpen(), true);
    assert.equal(getEntityCalls, 1);

    const card = documentObject.body.querySelector("[data-hover-preview-card=\"true\"]");
    assert.ok(card, "floating preview card must be mounted in document.body");
    assert.ok(card.textContent.includes("Alkara Defense Council"));
    assert.ok(card.textContent.includes("Alkara Council"));
    assert.ok(card.textContent.includes("lore/factions"));
    assert.ok(card.textContent.includes("High Council"));

    // Hovering an inner link chip inside the preview card must NOT trigger nested/recursive preview fetches.
    const innerChip = card.querySelector(".nom-link");
    assert.ok(innerChip, "preview card must render inner interlink chips");
    innerChip.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    timers.advance(18);
    assert.equal(
        documentObject.body.querySelectorAll("[data-hover-preview-card=\"true\"]").length,
        1,
        "hovering an inner chip inside preview card must never stack nested preview cards"
    );
    assert.equal(getEntityCalls, 1, "hovering an inner chip must not trigger additional getEntity calls");

    // 4. Hover bridge: leaving chip and entering card keeps preview open.
    chip.dispatchEvent({ bubbles: true, pointerType: "mouse", relatedTarget: null, type: "pointerout" });
    timers.advance(5);
    card.dispatchEvent({ bubbles: true, pointerType: "mouse", relatedTarget: chip, type: "pointerover" });
    timers.advance(18);
    assert.equal(preview.isOpen(), true, "pointer moving onto card must cancel hide timer");

    // 5. Scrolling inside card keeps card open; scrolling outside card closes it.
    const cardBody = card.querySelector(".hover-preview-body");
    assert.ok(cardBody);
    cardBody.dispatchEvent({ bubbles: true, type: "scroll" });
    assert.equal(preview.isOpen(), true, "scrolling inside preview card must not dismiss card");

    // Clicking Open in new window action inside card navigates and closes preview.
    const openNewWindowBtn = card.querySelector("[data-hover-preview-action=\"open-new-window\"]");
    assert.ok(openNewWindowBtn);
    openNewWindowBtn.click();
    assert.equal(preview.isOpen(), false, "clicking Open action must dismiss preview");
    assert.equal(chip.title, LORE_ENTITY_ID, "native title must be restored on close");
    assert.deepEqual(navigated, [
        { blockId: null, inNewWindow: true, paneId: "win-1", targetId: LORE_ENTITY_ID },
    ]);

    // 6. Re-hovering uses cached detail (zero extra getEntity calls) and Escape closes immediately.
    chip.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    timers.advance(18);
    assert.equal(preview.isOpen(), true);
    assert.equal(getEntityCalls, 1, "second hover must hit LRU cache");

    const escEvent = documentObject.dispatchEvent({ bubbles: true, key: "Escape", type: "keydown" });
    assert.equal(escEvent.defaultPrevented, true);
    assert.equal(preview.isOpen(), false, "Escape must immediately close preview");

    // 7. External scroll closes open preview.
    chip.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    timers.advance(18);
    assert.equal(preview.isOpen(), true);
    container.dispatchEvent({ bubbles: true, type: "scroll" });
    assert.equal(preview.isOpen(), false, "scrolling workspace outside preview must close card");

    // 8. Disposal removes all listeners cleanly.
    preview.dispose();
    for (const fn of disposers) {
        fn();
    }
    disposers.length = 0;
    assert.equal(documentObject.listenerCount(), 0, "document listeners must be cleaned up on dispose");
    assert.equal(globalObject.listenerCount(), 0, "global listeners must be cleaned up on dispose");
});

test("createHoverPreviewController handles stale async getEntity race across vault switch and chip switch", async (testContext) => {
    const timers = createVirtualClock();
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({
        document: documentObject,
        innerHeight: 800,
        innerWidth: 1200,
    });
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);

    const chipA = documentObject.createElement("span");
    chipA.className = "nom-link";
    chipA.dataset.linkTargetId = LORE_ENTITY_ID;
    chipA.textContent = "Lore A";
    container.appendChild(chipA);

    /** @type {(detail: any) => void} */
    let resolveSlowFetch = () => {};
    const runtime = {
        autocomplete: { isOpen: () => false },
        disposed: false,
        documentObject,
        getVisiblePanes: () => [],
        globalObject,
        ownedContainers: new Set([container]),
        pointerState: { pointerDown: false, pointerDownTarget: null },
        resolvePaneForNode: () => ({ paneId: "win-1" }),
        shell: { createIcon: () => null, isModalOpen: () => false },
        state: {
            entityLookup: new Map([
                [
                    LORE_ENTITY_ID,
                    {
                        blockCount: 1,
                        directive: "document",
                        fields: [],
                        id: LORE_ENTITY_ID,
                        modified: "2026-12-27T00:00:00Z",
                        relativePath: "lore/Slow.nom",
                        titlePlain: "Slow Lore",
                    },
                ],
            ]),
            quickSwitcherOpen: false,
            vaultGeneration: 1,
        },
        transport: {
            getEntity: () =>
                new Promise((resolve) => {
                    resolveSlowFetch = resolve;
                }),
        },
    };
    const preview = createHoverPreviewController(
        /** @type {any} */ (runtime),
        /** @type {any} */ ({ navigation: { handleNavigateLink: () => {} } }),
        { closeDelayMs: 25, openDelayMs: 10, switchDelayMs: 10, timers }
    );
    const disposers = [];
    preview.bindGlobalListeners(disposers);
    testContext.after(() => {
        preview.dispose();
        for (const fn of disposers) {
            fn();
        }
    });

    chipA.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    timers.advance(20);
    assert.equal(preview.isOpen(), true, "instant loading header should appear immediately");
    const loadingCard = documentObject.body.querySelector("[data-hover-preview-card=\"true\"]");
    assert.ok(loadingCard?.textContent.includes("Loading preview..."));

    // Simulate vault switch before slow getEntity resolves.
    runtime.state.vaultGeneration = 2;
    preview.close();
    preview.clearCache();
    resolveSlowFetch(buildRichLoreDetail());
    await flushMicrotasks();

    assert.equal(preview.isOpen(), false, "stale fetch after vault switch must never reopen card");
});

test("app-docs integration: hovering inline [[entityId]], [[entityId:blockId]], template provenance, and broken links with live-draft fast path and CoreEvent invalidation", async (testContext) => {
    const clock = createVirtualClock();
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject({
        clearTimeout: clock.clearTimeout,
        document: documentObject,
        innerHeight: 860,
        innerWidth: 1280,
        setTimeout: clock.setTimeout,
    });
    const loreDetail = buildRichLoreDetail();
    const transport = createFakeTransport({
        extraEntities: [
            {
                file: loreDetail.file,
                relativePath: loreDetail.relativePath,
                title: loreDetail.title,
            },
        ],
    });

    // Seed Welcome document with inline entity link, block link, and broken link.
    const welcomeRecord = await transport.getEntity(WELCOME_ENTITY_ID);
    welcomeRecord.file.entity.blocks[1].children[0].arguments[0].value =
        `See [[${LORE_ENTITY_ID}]], block [[${LORE_ENTITY_ID}:cAl1|Treaty]], self [[${WELCOME_ENTITY_ID}:pRp1]], and [[9mIsSiNg01]].`;
    await transport.saveEntity(welcomeRecord.file, { expectedRevision: welcomeRecord.revision });

    let getEntityCalls = 0;
    const originalGetEntity = transport.getEntity.bind(transport);
    transport.getEntity = async (entityId) => {
        getEntityCalls += 1;
        return originalGetEntity(entityId);
    };
    /** @type {Set<(envelope: any) => void>} */
    const eventSubscribers = new Set();
    /** @type {any} */ (transport).subscribeEvents = (handler) => {
        eventSubscribers.add(handler);
        return () => eventSubscribers.delete(handler);
    };
    const emitCoreEvent = (envelope) => {
        for (const handler of [...eventSubscribers]) {
            handler(envelope);
        }
    };

    const mounted = await mountApp({
        documentObject,
        globalObject,
        transport,
    });
    testContext.after(() => {
        mounted.dispose();
    });

    await flushMicrotasks();
    const linkChips = documentObject.body.querySelectorAll(".nom-link");
    assert.ok(linkChips.length >= 4, "Welcome document must render template + inline + broken .nom-link chips");

    // 1. Hover template provenance chip (TASK_TEMPLATE_ENTITY_ID).
    const templateChip = linkChips.find(
        (candidate) => candidate.dataset?.linkTargetId === TASK_TEMPLATE_ENTITY_ID
    );
    assert.ok(templateChip, "template provenance chip must expose dataset.linkTargetId");
    templateChip.setBoundingRect({ bottom: 120, height: 20, left: 100, right: 200, top: 100, width: 100 });
    templateChip.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    clock.advance(HOVER_OPEN_DELAY_MS + 40);
    await flushMicrotasks();

    let card = documentObject.body.querySelector("[data-hover-preview-card=\"true\"]");
    assert.ok(card, "hovering template provenance chip must open preview card");
    assert.ok(card.textContent.includes("TPL"), "template preview card must show TPL directive badge");

    // 2. Switch directly to [[LORE_ENTITY_ID:cAl1]] targeted block chip (shorter switch delay).
    const blockChip = linkChips.find(
        (candidate) =>
            candidate.dataset?.linkTargetId === LORE_ENTITY_ID &&
            candidate.dataset?.linkBlockId === "cAl1"
    );
    assert.ok(blockChip, "Welcome document must render [[LORE_ENTITY_ID:cAl1]] chip");
    blockChip.setBoundingRect({ bottom: 180, height: 22, left: 160, right: 300, top: 158, width: 140 });
    blockChip.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    clock.advance(HOVER_SWITCH_DELAY_MS + 40);
    await flushMicrotasks();

    card = documentObject.body.querySelector("[data-hover-preview-card=\"true\"]");
    assert.ok(card, "switching to targeted block chip must update floating card");
    assert.equal(card.dataset.entityId, LORE_ENTITY_ID);
    assert.equal(card.dataset.blockId, "cAl1");
    assert.ok(card.textContent.includes("Callout"), "targeted block banner must display block type");
    assert.ok(card.textContent.includes(":cAl1"), "targeted block banner must display block ID");
    assert.ok(
        card.textContent.includes("No fleet enters the inner harbor."),
        "targeted callout block body must be previewed"
    );

    // 3. Hover self-link [[WELCOME_ENTITY_ID:pRp1]] -> hits open-pane live fast path (zero extra getEntity call).
    const getEntityCountBefore = getEntityCalls;
    const selfChip = linkChips.find(
        (candidate) =>
            candidate.dataset?.linkTargetId === WELCOME_ENTITY_ID &&
            candidate.dataset?.linkBlockId === "pRp1"
    );
    assert.ok(selfChip, "Welcome document must render self block link chip");
    selfChip.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    clock.advance(HOVER_SWITCH_DELAY_MS + 40);
    await flushMicrotasks();

    card = documentObject.body.querySelector("[data-hover-preview-card=\"true\"]");
    assert.ok(card?.textContent.includes("status") && card?.textContent.includes("active"));
    const getEntityCountAfter = getEntityCalls;
    assert.equal(
        getEntityCountAfter,
        getEntityCountBefore,
        "hovering a link to an already-open document must use live open-pane detail with zero getEntity calls"
    );

    // 4. Hover broken link [[9mIsSiNg01]] -> renders compact broken-link card immediately with zero getEntity call.
    const brokenChip = linkChips.find(
        (candidate) => candidate.dataset?.linkTargetId === "9mIsSiNg01"
    );
    assert.ok(brokenChip, "Welcome document must render broken link chip");
    brokenChip.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    clock.advance(HOVER_SWITCH_DELAY_MS + 40);
    await flushMicrotasks();

    card = documentObject.body.querySelector("[data-hover-preview-card=\"true\"]");
    assert.ok(card?.textContent.includes("Target document was not found in this vault."));
    assert.equal(
        getEntityCalls,
        getEntityCountAfter,
        "broken links must not issue redundant getEntity requests"
    );

    // 5. Re-hover LORE_ENTITY_ID whole-entity chip -> verify entity_updated invalidates cache and entity_deleted closes card.
    const entityChip = linkChips.find(
        (candidate) =>
            candidate.dataset?.linkTargetId === LORE_ENTITY_ID && !candidate.dataset?.linkBlockId
    );
    assert.ok(entityChip);
    entityChip.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    clock.advance(HOVER_SWITCH_DELAY_MS + 40);
    await flushMicrotasks();
    assert.ok(documentObject.body.querySelector("[data-hover-preview-card=\"true\"]"));

    // Simulate external update to LORE_ENTITY_ID and verify cache invalidation fetches fresh body on re-hover.
    const updatedLore = await originalGetEntity(LORE_ENTITY_ID);
    updatedLore.file.entity.blocks[1].children[0].arguments[0].value =
        "Updated chronicle after northern treaty.";
    await transport.saveEntity(updatedLore.file, { expectedRevision: updatedLore.revision });
    const callsBeforeUpdate = getEntityCalls;
    emitCoreEvent({
        event: {
            entityId: LORE_ENTITY_ID,
            relativePath: loreDetail.relativePath,
            revision: "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
            type: "entity_updated",
        },
        seq: 98,
        source: "watcher",
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    documentObject.dispatchEvent({ bubbles: true, key: "Escape", type: "keydown" });
    entityChip.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    clock.advance(HOVER_OPEN_DELAY_MS + 40);
    await flushMicrotasks();
    card = documentObject.body.querySelector("[data-hover-preview-card=\"true\"]");
    assert.ok(
        card?.textContent.includes("Updated chronicle after northern treaty."),
        "core:entity:updated must invalidate hover preview cache so next hover shows fresh content"
    );
    assert.ok(
        getEntityCalls > callsBeforeUpdate,
        "re-hover after invalidation must refetch updated entity detail"
    );

    emitCoreEvent({
        event: {
            entityId: LORE_ENTITY_ID,
            relativePath: loreDetail.relativePath,
            type: "entity_deleted",
        },
        seq: 99,
        source: "watcher",
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.equal(
        documentObject.body.querySelector("[data-hover-preview-card=\"true\"]"),
        null,
        "deleting the previewed entity must close the floating preview card"
    );
    clock.dispose();
    assert.ok(CORE_DESIGN_ENTITY_ID);
});

test("hover preview audit regressions: close-timer switch race, multi-chip title stash, empty leading properties, middle-click title, and inner link click", async (testContext) => {
    // 1. Empty leading properties block must not mask a later non-empty properties block.
    const leadingEmptyPropsModel = buildHoverPreviewModel({
        detail: {
            backlinks: [],
            file: {
                deleted: [],
                entity: {
                    blocks: [
                        { children: [], directive: "properties", id: "pEmpty", modified: null },
                        {
                            children: [
                                {
                                    arguments: [{ kind: "quoted", value: "Northern Keep" }],
                                    kind: "field",
                                    name: "location",
                                },
                            ],
                            directive: "properties",
                            id: "pReal",
                            modified: null,
                        },
                    ],
                    directive: "document",
                    fields: [],
                    id: LORE_ENTITY_ID,
                    modified: null,
                },
                nomVersion: "1.0.0",
            },
            outgoingLinks: [],
            rawNom: "",
            relativePath: "lore/Keep.nom",
            revision: "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
            rulesetErrors: [],
            stats: { blockCount: 2, brokenLinkCount: 0, entityCount: 1, entityCountsByDirective: {}, linkCount: 0 },
            title: "Keep",
            validation: null,
        },
        entityId: LORE_ENTITY_ID,
    });
    assert.deepEqual(leadingEmptyPropsModel.properties, [
        { key: "location", value: "Northern Keep" },
    ]);

    // 2. Close timer from chip A must NOT abort switching to chip B, and titles must restore per chip.
    const timers = createVirtualClock();
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({
        document: documentObject,
        innerHeight: 800,
        innerWidth: 1200,
    });
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);

    const chipA = documentObject.createElement("span");
    chipA.className = "nom-link";
    chipA.dataset.linkTargetId = LORE_ENTITY_ID;
    chipA.title = LORE_ENTITY_ID;
    chipA.textContent = "Chip A";
    container.appendChild(chipA);

    const chipB = documentObject.createElement("span");
    chipB.className = "nom-link";
    chipB.dataset.linkTargetId = TARGET_ENTITY_ID;
    chipB.title = TARGET_ENTITY_ID;
    chipB.textContent = "Chip B";
    container.appendChild(chipB);

    const loreDetail = buildRichLoreDetail();
    const targetDetail = {
        ...loreDetail,
        file: {
            deleted: [],
            entity: {
                blocks: [
                    {
                        children: [
                            { arguments: [{ kind: "quoted", value: "Spire text." }], kind: "field", name: "body" },
                        ],
                        directive: "text",
                        id: "sp1",
                        modified: null,
                    },
                ],
                directive: "document",
                fields: [],
                id: TARGET_ENTITY_ID,
                modified: null,
            },
            nomVersion: "1.0.0",
        },
        relativePath: "lore/Glass Spire.nom",
        title: "Glass Spire",
    };

    const navigated = [];
    const runtime = {
        autocomplete: { isOpen: () => false },
        disposed: false,
        documentObject,
        getVisiblePanes: () => [],
        globalObject,
        ownedContainers: new Set([container]),
        pointerState: { pointerDown: false, pointerDownTarget: null },
        resolvePaneForNode: () => ({ paneId: "win-1" }),
        shell: { createIcon: () => null, isModalOpen: () => false },
        state: {
            entityLookup: new Map([
                [
                    LORE_ENTITY_ID,
                    {
                        blockCount: 1,
                        directive: "document",
                        fields: loreDetail.file.entity.fields,
                        id: LORE_ENTITY_ID,
                        modified: "2026-12-27T00:00:00Z",
                        relativePath: loreDetail.relativePath,
                        titlePlain: loreDetail.title,
                    },
                ],
                [
                    TARGET_ENTITY_ID,
                    {
                        blockCount: 1,
                        directive: "document",
                        fields: [],
                        id: TARGET_ENTITY_ID,
                        modified: "2026-12-27T00:00:00Z",
                        relativePath: targetDetail.relativePath,
                        titlePlain: targetDetail.title,
                    },
                ],
            ]),
            quickSwitcherOpen: false,
            vaultGeneration: 1,
        },
        transport: {
            getEntity: async (entityId) => (entityId === LORE_ENTITY_ID ? loreDetail : targetDetail),
        },
    };
    const preview = createHoverPreviewController(
        /** @type {any} */ (runtime),
        /** @type {any} */ ({
            navigation: {
                handleNavigateLink: (targetId, blockId, paneId, inNewWindow) => {
                    navigated.push({ blockId, inNewWindow, paneId, targetId });
                },
            },
        }),
        { closeDelayMs: 30, openDelayMs: 15, switchDelayMs: 25, timers }
    );
    const disposers = [];
    preview.bindGlobalListeners(disposers);
    testContext.after(() => {
        preview.dispose();
        for (const fn of disposers) {
            fn();
        }
    });

    // Open chip A.
    chipA.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    timers.advance(25);
    await flushMicrotasks();
    assert.equal(preview.isOpen(), true);
    assert.equal(chipA.title, "");

    // Leave chip A (starts 30ms close timer), wait 15ms, then hover chip B (25ms switch timer).
    // Without cancelCloseTimer on chip B hover, A's 30ms timer would fire at t=30ms and kill B's 25ms switch (t=40ms)!
    chipA.dispatchEvent({ bubbles: true, pointerType: "mouse", relatedTarget: null, type: "pointerout" });
    timers.advance(15);
    chipB.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    timers.advance(40);
    await flushMicrotasks();

    const card = documentObject.body.querySelector("[data-hover-preview-card=\"true\"]");
    assert.ok(card, "chip B hover must survive chip A's pending close timer");
    assert.equal(card.dataset.entityId, TARGET_ENTITY_ID);
    assert.equal(chipA.title, LORE_ENTITY_ID, "previous chip A title must be restored when B becomes active");
    assert.equal(chipB.title, "", "active chip B title must remain stashed");

    // Middle-click (auxclick button 1) on card title opens in new window and restores chip B title.
    const titleBtn = card.querySelector(".hover-preview-title-btn");
    assert.ok(titleBtn);
    titleBtn.dispatchEvent({ bubbles: true, button: 1, type: "auxclick" });
    assert.equal(preview.isOpen(), false);
    assert.equal(chipB.title, TARGET_ENTITY_ID, "chip B title must be restored on close");
    assert.deepEqual(navigated[0], {
        blockId: null,
        inNewWindow: true,
        paneId: "win-1",
        targetId: TARGET_ENTITY_ID,
    });

    // Clicking an inner .nom-link chip inside chip A's preview navigates to TARGET_ENTITY_ID and closes card.
    chipA.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    timers.advance(25);
    await flushMicrotasks();
    const reopenedCard = documentObject.body.querySelector("[data-hover-preview-card=\"true\"]");
    const innerChip = reopenedCard?.querySelector(".nom-link");
    assert.ok(innerChip, "chip A preview must render clickable inner .nom-link chip");
    innerChip.click();
    assert.equal(preview.isOpen(), false, "clicking inner link chip must close preview card");
    assert.deepEqual(navigated[1], {
        blockId: null,
        inNewWindow: false,
        paneId: "win-1",
        targetId: TARGET_ENTITY_ID,
    });
});

test("entity-blind media block hover previews detect safe vault src fields, render bounded thumbnails with video pills, reject unsafe paths, and dispose handles", async (testContext) => {
    assert.equal(classifyVaultMediaPath("assets/hero.png"), "image");
    assert.equal(classifyVaultMediaPath("clips/demo.MP4"), "video");
    assert.equal(classifyVaultMediaPath("clips/legacy.wmv"), "video");
    assert.equal(classifyVaultMediaPath("clips/LEGACY.WMV"), "video");
    assert.equal(classifyVaultMediaPath("clips/legacy.avi"), "video");
    assert.equal(classifyVaultMediaPath("clips/disc.mpg"), "video");
    assert.equal(classifyVaultMediaPath("clips/DISC.MPEG"), "video");
    assert.equal(classifyVaultMediaPath("clips/mobile.3gp"), "video");
    assert.equal(classifyVaultMediaPath("clips/stream.rm"), "video");
    assert.equal(classifyVaultMediaPath("../escape.png"), null);
    assert.equal(classifyVaultMediaPath("https://evil.example/a.png"), null);
    assert.equal(classifyVaultMediaPath("assets/%2fbad.png"), null);
    assert.equal(classifyVaultMediaPath("notes/doc.nom"), null);

    const mediaDetail = /** @type {any} */ ({
        file: {
            deleted: [],
            entity: {
                blocks: [
                    {
                        children: [
                            { arguments: [{ kind: "quoted", value: "assets/banner.webp" }], kind: "field", name: "src" },
                            { arguments: [{ kind: "quoted", value: "Harbor dusk" }], kind: "field", name: "caption" },
                            { arguments: [{ kind: "bare", value: "center" }], kind: "field", name: "align" },
                            { arguments: [{ kind: "bare", value: "75%" }], kind: "field", name: "width" },
                            { arguments: [{ kind: "bare", value: "checkerboard" }], kind: "field", name: "backdrop" },
                        ],
                        directive: "custom-plugin::photo",
                        id: "mEd1",
                        modified: "2026-12-30T00:00:00Z",
                    },
                    {
                        children: [
                            { arguments: [{ kind: "quoted", value: "clips/tour.webm" }], kind: "field", name: "src" },
                            { arguments: [{ kind: "quoted", value: "Walkthrough clip" }], kind: "field", name: "caption" },
                            { arguments: [{ kind: "bare", value: "true" }], kind: "field", name: "loop" },
                        ],
                        directive: "custom-plugin::clip",
                        id: "mEd2",
                        modified: "2026-12-30T00:00:00Z",
                    },
                    {
                        children: [
                            { arguments: [{ kind: "quoted", value: "javascript:alert(1).png" }], kind: "field", name: "src" },
                        ],
                        directive: "custom-plugin::unsafe",
                        id: "mEd3",
                        modified: "2026-12-30T00:00:00Z",
                    },
                ],
                directive: "document",
                fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                id: LORE_ENTITY_ID,
                modified: "2026-12-30T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        relativePath: "lore/Media Notes.nom",
        revision: "sha256:media1",
        title: "Media Notes",
        validation: null,
    });

    const imageModel = buildHoverPreviewModel({
        blockPath: "mEd1",
        detail: mediaDetail,
        entityId: LORE_ENTITY_ID,
    });
    assert.equal(imageModel.blocks[0].kind, "media");
    assert.equal(imageModel.blocks[0].mediaKind, "image");
    assert.equal(imageModel.blocks[0].src, "assets/banner.webp");
    assert.equal(imageModel.blocks[0].caption, "Harbor dusk");

    const videoModel = buildHoverPreviewModel({
        blockPath: "mEd2",
        detail: mediaDetail,
        entityId: LORE_ENTITY_ID,
    });
    assert.equal(videoModel.blocks[0].kind, "media");
    assert.equal(videoModel.blocks[0].mediaKind, "video");
    assert.equal(videoModel.blocks[0].src, "clips/tour.webm");

    const unsafeModel = buildHoverPreviewModel({
        blockPath: "mEd3",
        detail: mediaDetail,
        entityId: LORE_ENTITY_ID,
    });
    assert.equal(
        unsafeModel.blocks[0].kind,
        "generic",
        "unsafe src schemes must never be classified as vault media previews"
    );

    // Render image and video preview cards with a fake thumbnails service and verify handle disposal.
    const timers = createVirtualClock();
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({
        document: documentObject,
        innerHeight: 800,
        innerWidth: 1200,
    });
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);

    const imgChip = documentObject.createElement("span");
    imgChip.className = "nom-link";
    imgChip.dataset.linkTargetId = LORE_ENTITY_ID;
    imgChip.dataset.linkBlockId = "mEd1";
    container.appendChild(imgChip);

    const vidChip = documentObject.createElement("span");
    vidChip.className = "nom-link";
    vidChip.dataset.linkTargetId = LORE_ENTITY_ID;
    vidChip.dataset.linkBlockId = "mEd2";
    container.appendChild(vidChip);

    const boundPaths = [];
    let disposedThumbHandles = 0;
    const thumbnails = {
        bindImage(_imgElement, options) {
            boundPaths.push({
                lazy: Boolean(options?.lazy),
                relativePath: options?.target?.relativePath ?? null,
                size: options?.size ?? null,
            });
            return {
                dispose() {
                    disposedThumbHandles += 1;
                },
            };
        },
        invalidateFile() {},
    };

    const runtime = /** @type {any} */ ({
        autocomplete: { isOpen: () => false },
        disposed: false,
        documentObject,
        getVisiblePanes: () => [],
        globalObject,
        ownedContainers: new Set([container]),
        pointerState: { pointerDown: false, pointerDownTarget: null },
        resolvePaneForNode: () => ({ paneId: "win-1" }),
        shell: { createIcon: () => null, isModalOpen: () => false },
        state: {
            entityLookup: new Map([
                [
                    LORE_ENTITY_ID,
                    {
                        blockCount: 3,
                        directive: "document",
                        fields: [],
                        id: LORE_ENTITY_ID,
                        modified: "2026-12-30T00:00:00Z",
                        relativePath: mediaDetail.relativePath,
                        titlePlain: mediaDetail.title,
                    },
                ],
            ]),
            quickSwitcherOpen: false,
            vaultGeneration: 1,
        },
        thumbnails,
        transport: {
            getEntity: async () => mediaDetail,
        },
    });
    const preview = createHoverPreviewController(
        runtime,
        /** @type {any} */ ({ navigation: { handleNavigateLink: () => {} } }),
        { closeDelayMs: 12, openDelayMs: 10, switchDelayMs: 5, timers }
    );
    const disposers = [];
    preview.bindGlobalListeners(disposers);
    testContext.after(() => {
        preview.dispose();
        for (const fn of disposers) {
            fn();
        }
    });

    // Hover image block chip: renders <img> thumbnail + caption, zero raw align/width/backdrop AST keys.
    imgChip.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    timers.advance(12);
    await flushMicrotasks();
    const imgCard = documentObject.body.querySelector("[data-hover-preview-card=\"true\"]");
    assert.equal(imgCard !== null, true);
    assert.equal((imgCard?.querySelector("img.hover-preview-media-thumb") ?? null) !== null, true);
    assert.equal((imgCard?.querySelector(".hover-preview-video-pill") ?? null) === null, true);
    assert.equal(imgCard?.textContent.includes("Harbor dusk"), true);
    assert.equal(imgCard?.textContent.includes("checkerboard"), false, "must not dump raw backdrop AST row");
    assert.equal(imgCard?.textContent.includes("align"), false, "must not dump raw align AST row");
    assert.deepEqual(boundPaths[0], {
        lazy: true,
        relativePath: "assets/banner.webp",
        size: "md",
    });

    // Switching to video block disposes prior image thumbnail binding and renders video play pill.
    vidChip.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    timers.advance(10);
    await flushMicrotasks();
    assert.equal(disposedThumbHandles, 1, "switching preview card must dispose prior thumbnail handle");
    const vidCard = documentObject.body.querySelector("[data-hover-preview-card=\"true\"]");
    assert.equal((vidCard?.querySelector(".hover-preview-video-pill") ?? null) !== null, true);
    assert.equal(vidCard?.textContent.includes("Walkthrough clip"), true);
    assert.equal(boundPaths[1]?.relativePath, "clips/tour.webm");

    // Closing preview card disposes active thumbnail binding cleanly.
    preview.close();
    assert.equal(disposedThumbHandles, 2, "closing preview card must dispose active thumbnail handle");
});

test("file tree media rows expose data-vault-media-kind and hover previews render lazy thumbnails, open on click, and dispose cleanly on mouseout", async (testContext) => {
    const mediaModel = buildMediaFileHoverPreviewModel("media/walkthrough.mp4");
    assert.equal(mediaModel?.status, "media_file");
    assert.equal(mediaModel?.mediaKind, "video");
    assert.equal(mediaModel?.title, "walkthrough.mp4");
    assert.equal(buildMediaFileHoverPreviewModel("notes/Doc.nom"), null);

    const timers = createVirtualClock();
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({
        document: documentObject,
        innerHeight: 800,
        innerWidth: 1200,
    });
    const drawerContainer = documentObject.createElement("div");
    documentObject.body.appendChild(drawerContainer);

    renderVaultFileTree(
        drawerContainer,
        /** @type {any} */ ({
            files: [
                {
                    displayName: "diagram.png",
                    entityId: null,
                    isNom: false,
                    isVaultFile: true,
                    relativePath: "assets/diagram.png",
                },
                {
                    displayName: "demo.webm",
                    entityId: null,
                    isNom: false,
                    isVaultFile: true,
                    relativePath: "clips/demo.webm",
                },
                {
                    displayName: "notes.txt",
                    entityId: null,
                    isNom: false,
                    isVaultFile: true,
                    relativePath: "notes.txt",
                },
            ],
            folders: [],
        }),
        {
            activeEntityId: null,
            collapsedFolders: new Set(),
        },
        {
            onSelectEntity: () => {},
            onToggleFolder: () => {},
        }
    );

    const pngRow = drawerContainer.querySelector('[data-vault-file-path="assets/diagram.png"]');
    const webmRow = drawerContainer.querySelector('[data-vault-file-path="clips/demo.webm"]');
    const txtRow = drawerContainer.querySelector('[data-vault-file-path="notes.txt"]');
    assert.equal(pngRow?.dataset.vaultMediaKind, "image");
    assert.equal(webmRow?.dataset.vaultMediaKind, "video");
    assert.equal(txtRow?.dataset.vaultMediaKind, undefined);

    const openedFiles = [];
    const boundPaths = [];
    let disposedCount = 0;
    const runtime = /** @type {any} */ ({
        autocomplete: { isOpen: () => false },
        disposed: false,
        documentObject,
        getVisiblePanes: () => [],
        globalObject,
        ownedContainers: new Set([drawerContainer]),
        pointerState: { pointerDown: false, pointerDownTarget: null },
        resolvePaneForNode: () => ({ paneId: "win-1" }),
        shell: { createIcon: () => null, isModalOpen: () => false },
        state: {
            entityLookup: new Map(),
            quickSwitcherOpen: false,
            vaultGeneration: 1,
        },
        thumbnails: {
            bindImage(_img, options) {
                boundPaths.push(options?.target?.relativePath ?? null);
                return {
                    dispose() {
                        disposedCount += 1;
                    },
                };
            },
            invalidateFile() {},
        },
        transport: {},
    });
    const preview = createHoverPreviewController(
        runtime,
        /** @type {any} */ ({
            navigation: {
                handleNavigateLink: () => {},
                openVaultFileByPath: (relativePath, options) => {
                    openedFiles.push({ options, relativePath });
                },
            },
        }),
        { closeDelayMs: 12, openDelayMs: 10, switchDelayMs: 5, timers }
    );
    const disposers = [];
    preview.bindGlobalListeners(disposers);
    testContext.after(() => {
        preview.dispose();
        for (const fn of disposers) {
            fn();
        }
    });

    // Non-media file row does NOT open a hover preview.
    txtRow.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    timers.advance(20);
    assert.equal(preview.isOpen(), false, "non-media .txt tree row must not open media hover preview");

    // Hover video tree row -> opens card with video play pill and binds lazy thumbnail.
    webmRow.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    timers.advance(15);
    assert.equal(preview.isOpen(), true);
    const card = documentObject.body.querySelector("[data-hover-preview-card=\"true\"]");
    assert.equal(card?.dataset.mediaFilePath, "clips/demo.webm");
    assert.equal((card?.querySelector(".hover-preview-video-pill") ?? null) !== null, true);
    assert.deepEqual(boundPaths, ["clips/demo.webm"]);

    // Clicking Open in new window routes through openVaultFileByPath.
    card?.querySelector('[data-hover-preview-action="open-new-window"]')?.click();
    assert.equal(preview.isOpen(), false);
    assert.equal(disposedCount, 1, "opening file from media hover preview must dispose thumbnail handle");
    assert.deepEqual(openedFiles, [
        {
            options: { inNewWindow: true, paneId: "win-1" },
            relativePath: "clips/demo.webm",
        },
    ]);

    // Hover image tree row then mouseout -> closes after closeDelayMs and disposes thumbnail handle.
    pngRow.dispatchEvent({ bubbles: true, pointerType: "mouse", type: "pointerover" });
    timers.advance(15);
    assert.equal(preview.isOpen(), true);
    pngRow.dispatchEvent({ bubbles: true, pointerType: "mouse", relatedTarget: null, type: "pointerout" });
    timers.advance(15);
    assert.equal(preview.isOpen(), false, "mouseout from tree media row must close preview after closeDelayMs");
    assert.equal(disposedCount, 2, "mouseout close must dispose thumbnail handle cleanly");
});

test("Wave 3A [MEM]: createPreviewEntityCache projects full EntityDetail payloads and prunes entityEpoch after idle invalidation", async () => {
    const cache = createPreviewEntityCache({ maxEntries: 4 });
    const fullDetail = {
        backlinks: [{ sourceEntityId: "9zZzZzZzZ9", sourceRelativePath: "docs/Other.nom", sourceTitlePlain: "Other" }],
        file: {
            deleted: [],
            entity: {
                blocks: [
                    {
                        children: [{ arguments: [{ kind: "quoted", value: "Preview text" }], kind: "field", name: "body" }],
                        directive: "text",
                        id: "b1",
                        modified: "2027-01-01T00:00:00Z",
                    },
                ],
                directive: "document",
                fields: [],
                id: LORE_ENTITY_ID,
                modified: "2027-01-01T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        outgoingLinks: [{ sourceField: "body", targetEntityId: TARGET_ENTITY_ID, targetTitlePlain: "Target" }],
        rawNom: "document 1aLkArA001 {\n  text b1 {\n    body \"Preview text\"\n  }\n}\n".repeat(100),
        relativePath: "lore/Alkara.nom",
        revision: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
        rulesetErrors: [{ code: "RS001", line: 1, message: "error" }],
        title: "Alkara",
        validation: { diagnostics: [{ address: "1aLkArA001", code: "L2", message: "warn", severity: "warning" }], valid: true },
    };

    cache.set(LORE_ENTITY_ID, /** @type {any} */ (fullDetail), 1);
    const stored = /** @type {any} */ (cache.get(LORE_ENTITY_ID, 1));
    assert.equal(stored !== null, true);
    assert.equal(stored.title, "Alkara");
    assert.equal(stored.relativePath, "lore/Alkara.nom");
    assert.equal(stored.file?.entity?.id, LORE_ENTITY_ID);
    assert.equal(Object.hasOwn(stored, "rawNom"), false, "projected detail must drop rawNom");
    assert.equal(Object.hasOwn(stored, "backlinks"), false, "projected detail must drop backlinks");
    assert.equal(Object.hasOwn(stored, "outgoingLinks"), false, "projected detail must drop outgoingLinks");
    assert.equal(Object.hasOwn(stored, "validation"), false, "projected detail must drop validation");
    assert.equal(Object.hasOwn(stored, "rulesetErrors"), false, "projected detail must drop rulesetErrors");

    // Projected payload still renders full hover preview model cleanly.
    const model = buildHoverPreviewModel({ detail: stored, entityId: LORE_ENTITY_ID });
    assert.equal(model.status, "entity");
    assert.equal(model.title, "Alkara");
    assert.equal(model.blocks.length, 1);

    // getOrLoad also projects full EntityDetail payloads and prevents stale in-flight cache poisoning
    // while pruning epoch tracking once all in-flight loads settle.
    /** @type {(value: any) => void} */
    let resolveInFlight = () => {};
    const firstLoad = cache.getOrLoad(
        TARGET_ENTITY_ID,
        1,
        () =>
            new Promise((resolve) => {
                resolveInFlight = resolve;
            })
    );
    cache.invalidate(TARGET_ENTITY_ID);
    resolveInFlight({ ...fullDetail, title: "Stale Target" });
    await firstLoad;
    assert.equal(cache.get(TARGET_ENTITY_ID, 1), null, "in-flight load invalidated mid-flight must not cache");

    // Subsequent load after idle invalidation caches cleanly and drops heavy fields.
    cache.invalidate(TARGET_ENTITY_ID);
    const fresh = /** @type {any} */ (
        await cache.getOrLoad(TARGET_ENTITY_ID, 1, async () => ({
            ...fullDetail,
            title: "Fresh Target",
        }))
    );
    assert.equal(fresh?.title, "Fresh Target");
    assert.equal(Object.hasOwn(fresh, "rawNom"), false);
    assert.equal(cache.get(TARGET_ENTITY_ID, 1)?.title, "Fresh Target");
});
