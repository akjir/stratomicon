// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for `app-docs` wiki authoring aids:
 * - Linkable inline range scanning (`collectLinkableInlineRanges`)
 * - Unlinked mentions detection, one-click link conversion, and Backlinks drawer UI
 * - Blocks outline headings-only (TOC) mode and session-state round-trip
 * - Subtle document word count indicator with live updates
 */

import assert from "node:assert/strict";
import test from "node:test";

import { collectLinkableInlineRanges, parseInline } from "../../plugins/core/app-docs/ui/inline.js";
import {
    applyUnlinkedMentionLinksToFile,
    buildReplacementLinkToken,
    collectMentionSearchTerms,
    countDocumentWords,
    findUnlinkedMentionsInEntity,
    formatWordCountLabel,
    formatWordCountTooltip,
} from "../../plugins/core/app-docs/ui/wiki_aids_model.js";
import {
    reconcileAppBaseWorkspaceState,
} from "../../plugins/core/app-docs/ui/workspace_session_state.js";
import {
    CORE_DESIGN_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createFakeTransport,
    expandFileTreeFolder,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";

function createStringField(name, value, tokenKind = "quoted") {
    return {
        arguments: [{ kind: tokenKind, value }],
        kind: "field",
        name,
    };
}

function createBareField(name, value) {
    return {
        arguments: [{ kind: "bare", value: String(value) }],
        kind: "field",
        name,
    };
}

function createListItemField(depth, value, itemKind = "bullet") {
    return {
        arguments: [
            { kind: "bare", value: String(depth) },
            { kind: "bare", value: itemKind },
            { kind: "quoted", value },
        ],
        kind: "field",
        name: "item",
    };
}

function createDocFile(entityId, blocks, entityFields = []) {
    return {
        deleted: [],
        entity: {
            blocks: blocks.map((block) => ({
                children: block.children ?? [],
                directive: block.directive,
                id: block.id,
                modified: block.modified ?? "2026-12-27T00:00:00Z",
            })),
            directive: "document",
            fields: [
                { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                ...entityFields,
            ],
            id: entityId,
            modified: "2026-12-27T00:00:00Z",
        },
        nomVersion: "1.0.0",
    };
}

function createEntityDetail(entityId, relativePath, title, blocks, entityFields = []) {
    return {
        backlinks: [],
        file: createDocFile(entityId, blocks, entityFields),
        outgoingLinks: [],
        rawNom: "",
        relativePath,
        revision: `rev-${entityId}`,
        title,
    };
}

test("collectLinkableInlineRanges matches plain text and formatted containers while excluding code, links, and URLs", () => {
    const input =
        "Visit **Eldoria** and *[[tArGeT0001|Eldoria]] near Eldoria* plus `Eldoria` and [Eldoria](https://example.com) and https://example.com/Eldoria and ==Eldoria==.";
    const ranges = collectLinkableInlineRanges(input);
    const slices = ranges.map((range) => input.slice(range.start, range.end));

    assert.deepEqual(slices, [
        "Visit ",
        "Eldoria",
        " and ",
        " near Eldoria",
        " plus ",
        " and ",
        " and ",
        " and ",
        "Eldoria",
        ".",
    ]);
    assert.deepEqual(collectLinkableInlineRanges("Plain text without syntax"), [
        { end: 25, start: 0 },
    ]);
    assert.deepEqual(collectLinkableInlineRanges(""), []);
});

test("collectMentionSearchTerms deduplicates case-insensitively, sorts longest-first, and enforces bounds", () => {
    const targetDetail = createEntityDetail(
        "tArGeT0001",
        "Wiki/Arden.nom",
        "Arden",
        [],
        [
            {
                arguments: [
                    { kind: "quoted", value: "Arden Vale" },
                    { kind: "quoted", value: "arden" },
                    { kind: "quoted", value: "A" },
                    { kind: "quoted", value: "  The High Citadel  " },
                    { kind: "quoted", value: "Bad[[Link]]" },
                ],
                name: "aliases",
            },
        ]
    );

    const terms = collectMentionSearchTerms(targetDetail, targetDetail.file);
    assert.deepEqual(terms, ["The High Citadel", "Arden Vale", "Arden"]);
});

test("findUnlinkedMentionsInEntity enforces Unicode word boundaries, occurrence-level scanning, and inline/block exclusions", () => {
    const targetId = "tArGeT0001";
    const sourceDetail = createEntityDetail(
        "sOuRcE0002",
        "Geschichten/Chronik.nom",
        "Chronik",
        [
            {
                children: [
                    createStringField(
                        "body",
                        "Bereits verlinkt: [[tArGeT0001|Königreich]]. Aber Königreich und **Straße** gelten, nicht Königreichs oder Hauptstraße, und `Königreich` sowie [Königreich](https://example.com) bleiben unberührt."
                    ),
                ],
                directive: "text",
                id: "bLkTxT0001",
                updatedUtc: "2026-12-27T00:00:00Z",
            },
            {
                children: [
                    createBareField("level", 2),
                    createStringField("text", "Weg ins Königreich"),
                ],
                directive: "heading",
                id: "bLkHdG0002",
                updatedUtc: "2026-12-27T00:00:00Z",
            },
            {
                children: [
                    createBareField("tone", "info"),
                    createStringField("heading", "Hinweis zur Straße"),
                    createStringField("body", "Details über das Königreich."),
                ],
                directive: "callout",
                id: "bLkClT0003",
                updatedUtc: "2026-12-27T00:00:00Z",
            },
            {
                children: [
                    createListItemField(0, "Karte von Königreich prüfen", "unchecked"),
                ],
                directive: "list",
                id: "bLkChK0004",
                updatedUtc: "2026-12-27T00:00:00Z",
            },
            {
                children: [
                    createListItemField(0, "Alte Straße dokumentieren"),
                ],
                directive: "list",
                id: "bLkLsT0005",
                updatedUtc: "2026-12-27T00:00:00Z",
            },
            {
                children: [createStringField("region", "Königreich")],
                directive: "properties",
                id: "bLkPrP0006",
                updatedUtc: "2026-12-27T00:00:00Z",
            },
            {
                children: [
                    createStringField("language", "text"),
                    createStringField("body", "Königreich im Codeblock"),
                ],
                directive: "code",
                id: "bLkCdE0007",
                updatedUtc: "2026-12-27T00:00:00Z",
            },
            {
                children: [createStringField("markdown", "| Königreich |")],
                directive: "app-table::table",
                id: "bLkPlG0008",
                updatedUtc: "2026-12-27T00:00:00Z",
            },
        ],
        [
            {
                arguments: [{ kind: "quoted", value: "Königreich" }],
                name: "tags",
            },
        ]
    );

    const mentions = findUnlinkedMentionsInEntity(
        sourceDetail,
        targetId,
        "Königreich",
        ["Königreich", "Straße"]
    );

    assert.equal(mentions.length, 8);
    assert.deepEqual(
        mentions.map((mention) => ({
            blockId: mention.blockId,
            fieldName: mention.fieldName,
            matchedText: mention.matchedText,
        })),
        [
            { blockId: "bLkTxT0001", fieldName: "body", matchedText: "Königreich" },
            { blockId: "bLkTxT0001", fieldName: "body", matchedText: "Straße" },
            { blockId: "bLkHdG0002", fieldName: "text", matchedText: "Königreich" },
            { blockId: "bLkClT0003", fieldName: "heading", matchedText: "Straße" },
            { blockId: "bLkClT0003", fieldName: "body", matchedText: "Königreich" },
            { blockId: "bLkChK0004", fieldName: "item", matchedText: "Königreich" },
            { blockId: "bLkLsT0005", fieldName: "item", matchedText: "Straße" },
            { blockId: "bLkPrP0006", fieldName: "region", matchedText: "Königreich" },
        ]
    );

    // Self-entity mentions must always be excluded.
    assert.deepEqual(
        findUnlinkedMentionsInEntity(sourceDetail, "sOuRcE0002", "Chronik", ["Königreich"]),
        []
    );

    // Documents that only contain linked references produce 0 unlinked mentions.
    const linkedOnlyDetail = createEntityDetail("lInKeD0003", "Linked.nom", "Linked", [
        {
            children: [createStringField("body", "Siehe [[tArGeT0001|Königreich]] und [[tArGeT0001]].")],
            directive: "text",
            id: "bLkLnK0001",
            updatedUtc: "2026-12-27T00:00:00Z",
        },
    ]);
    assert.deepEqual(
        findUnlinkedMentionsInEntity(linkedOnlyDetail, targetId, "Königreich", ["Königreich"]),
        []
    );
});

test("buildReplacementLinkToken and applyUnlinkedMentionLinksToFile convert mentions losslessly right-to-left", () => {
    const targetId = "tArGeT0001";
    assert.equal(buildReplacementLinkToken(targetId, "Arden", "Arden"), "[[tArGeT0001]]");
    assert.equal(
        buildReplacementLinkToken(targetId, "Arden", "arden"),
        "[[tArGeT0001|arden]]"
    );
    assert.equal(
        buildReplacementLinkToken(targetId, "Arden", "Arden Vale"),
        "[[tArGeT0001|Arden Vale]]"
    );

    const sourceDetail = createEntityDetail("sOuRcE0002", "Story.nom", "Story", [
        {
            children: [
                createStringField("body", "Arden Vale borders arden and Arden."),
            ],
            directive: "text",
            id: "bLkTxT0001",
            updatedUtc: "2026-12-27T00:00:00Z",
        },
        {
            children: [
                createListItemField(0, "Unchanged item"),
                createListItemField(1, "Visit Arden Vale"),
            ],
            directive: "list",
            id: "bLkLsT0002",
            updatedUtc: "2026-12-27T00:00:00Z",
        },
        {
            children: [createStringField("region", "Arden", "bare")],
            directive: "properties",
            id: "bLkPrP0004",
        },
        {
            children: [createStringField("custom_payload", "Arden")],
            directive: "custom-plugin::card",
            id: "bLkPlG0003",
            updatedUtc: "2026-12-27T00:00:00Z",
        },
    ]);
    const originalSnapshot = JSON.stringify(sourceDetail.file);
    const mentions = findUnlinkedMentionsInEntity(
        sourceDetail,
        targetId,
        "Arden",
        ["Arden Vale", "Arden"]
    );
    assert.equal(mentions.length, 5);

    const applied = applyUnlinkedMentionLinksToFile(
        sourceDetail.file,
        targetId,
        "Arden",
        mentions
    );
    assert.equal(applied.changed, true);
    assert.equal(applied.appliedCount, 5);
    assert.equal(JSON.stringify(sourceDetail.file), originalSnapshot, "source AST must not be mutated");
    assert.equal(
        applied.file.entity.blocks[0].children[0].arguments[0].value,
        "[[tArGeT0001|Arden Vale]] borders [[tArGeT0001|arden]] and [[tArGeT0001]]."
    );
    assert.equal(
        applied.file.entity.blocks[1].children[0].arguments[2].value,
        "Unchanged item"
    );
    assert.equal(
        applied.file.entity.blocks[1].children[1].arguments[2].value,
        "Visit [[tArGeT0001|Arden Vale]]"
    );
    assert.equal(
        applied.file.entity.blocks[2].children[0].arguments[0].kind,
        "quoted",
        "bare property value must be promoted to quoted token when converted to interlink"
    );
    assert.equal(
        applied.file.entity.blocks[2].children[0].arguments[0].value,
        "[[tArGeT0001]]"
    );
    assert.equal(
        applied.file.entity.blocks[3].children[0].arguments[0].value,
        "Arden",
        "namespaced plugin blocks must be preserved untouched"
    );

    // Every replaced link token must parse cleanly through parseInline.
    const parsedSpans = parseInline(applied.file.entity.blocks[0].children[0].arguments[0].value);
    assert.equal(parsedSpans.filter((span) => span.type === "link").length, 3);

    // Re-applying stale mentions against the already-linked file must be a safe no-op.
    const staleAttempt = applyUnlinkedMentionLinksToFile(
        applied.file,
        targetId,
        "Arden",
        mentions
    );
    assert.equal(staleAttempt.changed, false);
    assert.equal(staleAttempt.appliedCount, 0);
});

test("countDocumentWords counts prose blocks with German Unicode and resolved links while excluding metadata, code, divider, and plugin blocks", () => {
    const entityLookup = new Map([
        ["tArGeT0001", { id: "tArGeT0001", titlePlain: "Das Alte Königreich" }],
    ]);

    const stubFile = createDocFile("sTuB000001", [
        {
            children: [
                createStringField("status", "Entwurf"),
                createStringField("region", "Nordmark"),
            ],
            directive: "properties",
            id: "bLkPrP0001",
            updatedUtc: "2026-12-27T00:00:00Z",
        },
        {
            children: [
                createStringField("language", "rust"),
                createStringField("body", "fn main() { println!(\"hello world\"); }"),
            ],
            directive: "code",
            id: "bLkCdE0002",
            updatedUtc: "2026-12-27T00:00:00Z",
        },
        {
            children: [],
            directive: "divider",
            id: "bLkDvD0003",
            updatedUtc: "2026-12-27T00:00:00Z",
        },
        {
            children: [createStringField("markdown", "| Spalte | Wert |")],
            directive: "app-table::table",
            id: "bLkTbL0004",
            updatedUtc: "2026-12-27T00:00:00Z",
        },
    ]);

    const stubStats = countDocumentWords(stubFile, entityLookup);
    assert.equal(stubStats.wordCount, 0);
    assert.equal(formatWordCountLabel(stubStats.wordCount), "0 words");

    const storyFile = createDocFile("sToRy00002", [
        {
            children: [
                createBareField("level", 1),
                createStringField("text", "Kapitel Eins"),
            ],
            directive: "heading",
            id: "bLkHdG0001",
            updatedUtc: "2026-12-27T00:00:00Z",
        },
        {
            children: [
                createStringField(
                    "body",
                    "„Über die Straße“ — [[tArGeT0001]] und [[tArGeT0001|Nord-Reich]] sowie [[mIsSiNg999]]."
                ),
            ],
            directive: "text",
            id: "bLkTxT0002",
            updatedUtc: "2026-12-27T00:00:00Z",
        },
        {
            children: [
                createBareField("tone", "note"),
                createStringField("heading", "Notiz"),
                createStringField("body", "Zwei Wörter."),
            ],
            directive: "callout",
            id: "bLkClT0003",
            updatedUtc: "2026-12-27T00:00:00Z",
        },
        {
            children: [createListItemField(0, "Erster Punkt")],
            directive: "list",
            id: "bLkLsT0004",
            updatedUtc: "2026-12-27T00:00:00Z",
        },
        {
            children: [createListItemField(0, "Geprüft", "checked")],
            directive: "list",
            id: "bLkChK0005",
            updatedUtc: "2026-12-27T00:00:00Z",
        },
    ]);

    const stats = countDocumentWords(storyFile, entityLookup);
    // Heading: "Kapitel Eins" (2)
    // Text: "Über" "die" "Straße" (3) + "Das" "Alte" "Königreich" (3) + "und" (1) + "Nord-Reich" (1) + "sowie" (1) + "mIsSiNg999" (1) = 10
    // Callout: "Notiz" (1) + "Zwei" "Wörter" (2) = 3
    // List: "Erster" "Punkt" (2)
    // Checked list item: "Geprüft" (1)
    // Total = 18 words
    assert.equal(stats.wordCount, 18);
    assert.equal(stats.headingCount, 1);
    assert.equal(stats.readingMinutes, 1);
    assert.equal(formatWordCountLabel(1), "1 word");
    assert.equal(formatWordCountLabel(1240), "1,240 words");
    assert.match(formatWordCountTooltip(stats), /^18 words · \d+ characters · ~1 min read$/);
});

test("Backlinks drawer scans unlinked mentions lazily on open and converts single and all mentions with OCC and live backlink sync", async (t) => {
    const targetEntityId = "wIkIaRdEn1";
    const storyEntityId = "gEsChIcHt2";
    const linkedOnlyEntityId = "lInKeDoNl3";

    const doc = createMockDocumentFromIndexHtml();
    let listEntitiesPageCalls = 0;
    const baseTransport = createFakeTransport({
        enforceOcc: true,
        extraEntities: [
            {
                file: createDocFile(
                    targetEntityId,
                    [
                        {
                            children: [createStringField("body", "Hauptstadt im Norden.")],
                            directive: "text",
                            id: "bLkArDn001",
                            updatedUtc: "2026-12-27T00:00:00Z",
                        },
                    ],
                    [
                        {
                            arguments: [
                                { kind: "quoted", value: "Goldene Stadt" },
                                { kind: "quoted", value: "Königreichs-Hauptstadt" },
                            ],
                            name: "aliases",
                        },
                    ]
                ),
                relativePath: "Wiki/Arden.nom",
            },
            {
                file: createDocFile(storyEntityId, [
                    {
                        children: [
                            createStringField(
                                "body",
                                "Reise nach Arden im Frühjahr. Nicht Ardens oder `Arden`."
                            ),
                        ],
                        directive: "text",
                        id: "bLkStRy001",
                    },
                    {
                        children: [
                            createStringField(
                                "body",
                                "Später führte der Weg durch die Goldene Stadt."
                            ),
                        ],
                        directive: "text",
                        id: "bLkStRy003",
                    },
                    {
                        children: [
                            createStringField("language", "txt"),
                            createStringField("body", "Arden im Codeblock"),
                        ],
                        directive: "code",
                        id: "bLkStRy002",
                        updatedUtc: "2026-12-27T00:00:00Z",
                    },
                ]),
                relativePath: "Geschichten/Reise.nom",
            },
            {
                file: createDocFile(linkedOnlyEntityId, [
                    {
                        children: [
                            createStringField("body", "Schon verlinkt: [[wIkIaRdEn1|Arden]]."),
                        ],
                        directive: "text",
                        id: "bLkLnKd001",
                        updatedUtc: "2026-12-27T00:00:00Z",
                    },
                ]),
                relativePath: "Wiki/Verlinkt.nom",
            },
        ],
    });
    const transport = {
        ...baseTransport,
        async listEntitiesPage(filter) {
            listEntitiesPageCalls += 1;
            const items = await baseTransport.listEntities(filter);
            return {
                hasMore: false,
                items,
                limit: 50,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                totalCount: items.length,
            };
        },
    };

    const app = mountApp({
        autoSaveDebounceMs: 250,
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    // Open Arden while Right drawer is closed: ZERO FTS5 unlinked-mention scans must run.
    expandFileTreeFolder(doc, "Wiki");
    const ardenTreeButton = doc.querySelector(`[data-entity-id="${targetEntityId}"]`);
    assert.ok(ardenTreeButton, "Arden document must appear in Files tree");
    ardenTreeButton.click();
    await flushMicrotasks();
    assert.equal(
        listEntitiesPageCalls,
        0,
        "closed Right drawer must not execute FTS5 unlinked-mention queries"
    );

    // Open Right drawer (Backlinks is default): lazy scan runs once and finds 2 mentions in Reise.nom.
    doc.querySelector(".tile-window-right-toggle").click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.ok(listEntitiesPageCalls >= 1, "opening Backlinks drawer must trigger lazy FTS5 scan");
    assert.equal(doc.getElementById("backlinks-count").textContent, "1");
    assert.equal(doc.getElementById("unlinked-mentions-count").textContent, "2");
    const mentionGroups = doc
        .getElementById("unlinked-mentions-list")
        .querySelectorAll(".unlinked-mention-group");
    assert.equal(mentionGroups.length, 1, "only Geschichten/Reise.nom has unlinked mentions");
    assert.equal(mentionGroups[0].dataset.entityId, storyEntityId);
    assert.equal(
        doc.getElementById("unlinked-mentions-list").querySelectorAll(".unlinked-mention-row").length,
        2
    );

    // Filtering narrows visible mentions without extra FTS5 scans.
    const callsBeforeFilter = listEntitiesPageCalls;
    const backlinksPane = doc.querySelector('.tile-drawer-view-pane[data-drawer-view-id="backlinks"]');
    const backlinksFilterInput = backlinksPane.querySelector(".right-view-filter");
    backlinksFilterInput.value = "Goldene";
    backlinksFilterInput.dispatchEvent({ type: "input" });
    await flushMicrotasks();
    assert.equal(listEntitiesPageCalls, callsBeforeFilter, "filtering must use cached scan results");
    assert.equal(
        doc.getElementById("unlinked-mentions-list").querySelectorAll(".unlinked-mention-row").length,
        1
    );
    backlinksFilterInput.value = "";
    backlinksFilterInput.dispatchEvent({ type: "input" });
    await flushMicrotasks();

    // Collapse and re-expand toggle preserves DOM state cleanly.
    const toggleButton = doc.getElementById("unlinked-mentions-toggle");
    assert.equal(toggleButton.getAttribute("aria-expanded"), "true");
    toggleButton.click();
    assert.equal(toggleButton.getAttribute("aria-expanded"), "false");
    assert.equal(doc.getElementById("unlinked-mentions-body").hidden, true);
    toggleButton.click();
    assert.equal(toggleButton.getAttribute("aria-expanded"), "true");
    assert.equal(doc.getElementById("unlinked-mentions-body").hidden, false);

    // One-click "Link" converts the first mention ("Arden") into [[wIkIaRdEn1]] and updates incoming backlinks.
    const firstLinkButton = doc
        .getElementById("unlinked-mentions-list")
        .querySelector('[data-action="link-one"]');
    assert.ok(firstLinkButton);
    firstLinkButton.click();
    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();

    const storyAfterOne = await transport.getEntity(storyEntityId);
    assert.equal(
        storyAfterOne.file.entity.blocks[0].children[0].arguments[0].value,
        "Reise nach [[wIkIaRdEn1]] im Frühjahr. Nicht Ardens oder `Arden`."
    );
    assert.equal(
        storyAfterOne.file.entity.blocks[2].children[1].arguments[0].value,
        "Arden im Codeblock",
        "code block content must remain verbatim"
    );
    assert.equal(
        doc.getElementById("backlinks-count").textContent,
        "2",
        "incoming backlinks must include newly linked source document"
    );
    assert.equal(
        doc.getElementById("unlinked-mentions-count").textContent,
        "1",
        "remaining alias mention must still appear at occurrence level"
    );

    // Link the remaining alias mention ("Goldene Stadt" -> [[wIkIaRdEn1|Goldene Stadt]]).
    const secondLinkButton = doc
        .getElementById("unlinked-mentions-list")
        .querySelector('[data-action="link-one"]');
    assert.ok(secondLinkButton);
    secondLinkButton.click();
    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();

    const storyAfterAll = await transport.getEntity(storyEntityId);
    assert.equal(
        storyAfterAll.file.entity.blocks[1].children[0].arguments[0].value,
        "Später führte der Weg durch die [[wIkIaRdEn1|Goldene Stadt]]."
    );
    assert.equal(doc.getElementById("unlinked-mentions-count").textContent, "0");
    assert.match(
        doc.getElementById("unlinked-mentions-list").textContent,
        /No unlinked mentions found\./
    );
});

test("Blocks outline headings-only toggle switches to TOC mode, persists in session state, and word count updates live", async (t) => {
    const storyEntityId = "gEsChIcHt4";
    const stubEntityId = "sTuBeNtRy5";

    const doc = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({
        extraEntities: [
            {
                file: createDocFile(storyEntityId, [
                    {
                        children: [
                            createBareField("level", 1),
                            createStringField("text", "Erstes Kapitel"),
                            createBareField("numbered", "true"),
                        ],
                        directive: "heading",
                        id: "bLkHdG0010",
                    },
                    {
                        children: [createStringField("body", "Ein kurzer Absatz mit fünf Wörtern.")],
                        directive: "text",
                        id: "bLkTxT0011",
                    },
                    {
                        children: [
                            createBareField("level", 2),
                            createStringField("text", "Unterabschnitt"),
                            createBareField("numbered", "true"),
                        ],
                        directive: "heading",
                        id: "bLkHdG0012",
                    },
                    {
                        children: [createStringField("status", "Entwurf")],
                        directive: "properties",
                        id: "bLkPrP0013",
                        updatedUtc: "2026-12-27T00:00:00Z",
                    },
                ]),
                relativePath: "Geschichten/Kapitel.nom",
            },
            {
                file: createDocFile(stubEntityId, [
                    {
                        children: [createStringField("region", "Nordmark")],
                        directive: "properties",
                        id: "bLkPrP0020",
                        updatedUtc: "2026-12-27T00:00:00Z",
                    },
                ]),
                relativePath: "Wiki/Stub.nom",
            },
        ],
        includeRawTextFile: true,
    });

    const app = mountApp({
        autoSaveDebounceMs: 250,
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    // Open Geschichten/Kapitel.nom and inspect subtle word count indicator.
    expandFileTreeFolder(doc, "Geschichten");
    expandFileTreeFolder(doc, "Wiki");
    doc.querySelector(`[data-entity-id="${storyEntityId}"]`).click();
    await flushMicrotasks();

    const wordCountBadge = doc.getElementById("doc-word-count");
    assert.ok(wordCountBadge);
    assert.equal(wordCountBadge.hidden, false);
    // "Erstes Kapitel" (2) + "Ein kurzer Absatz mit fünf Wörtern" (6) + "Unterabschnitt" (1) = 9 words
    assert.equal(wordCountBadge.textContent, "9 words");
    assert.match(wordCountBadge.title, /^9 words · \d+ characters · ~1 min read$/);

    // Open Right drawer and switch to Outline tab.
    doc.querySelector(".tile-window-right-toggle").click();
    await flushMicrotasks();
    doc.querySelector('.tile-drawer-tab[data-drawer-view-id="blocks-outline"]').dispatchEvent({
        type: "click",
    });
    await flushMicrotasks();

    const outlineList = doc.getElementById("block-outline-list");
    const outlineCount = doc.getElementById("outline-count");
    const headingsToggle = doc.getElementById("outline-headings-toggle");
    assert.ok(headingsToggle);
    assert.equal(headingsToggle.getAttribute("aria-pressed"), "false");
    assert.equal(outlineCount.textContent, "4");
    assert.equal(outlineList.querySelectorAll(".outline-item").length, 4);

    // Enable Headings-only (TOC) mode.
    headingsToggle.click();
    await flushMicrotasks();
    assert.equal(headingsToggle.getAttribute("aria-pressed"), "true");
    assert.equal(outlineList.classList.contains("outline-list-toc"), true);
    assert.equal(outlineCount.textContent, "2");
    const headingItems = outlineList.querySelectorAll(".outline-item");
    assert.equal(headingItems.length, 2);
    assert.equal(headingItems[0].dataset.headingLevel, "1");
    assert.equal(headingItems[1].dataset.headingLevel, "2");
    assert.match(headingItems[0].textContent, /1\..*Erstes Kapitel/);
    assert.match(headingItems[1].textContent, /1\.1.*Unterabschnitt/);

    // Clicking a TOC heading highlights it.
    headingItems[1].click();
    assert.equal(headingItems[1].classList.contains("outline-item-active"), true);

    // Switching to metadata-only stub shows "0 words" and contextual empty TOC message.
    doc.querySelector(`[data-entity-id="${stubEntityId}"]`).click();
    await flushMicrotasks();
    assert.equal(wordCountBadge.hidden, false);
    assert.equal(wordCountBadge.textContent, "0 words");
    assert.equal(outlineCount.textContent, "0");
    assert.match(outlineList.textContent, /No headings in this document\./);

    // Opening a non-.nom vault text file hides the document word count badge cleanly.
    expandFileTreeFolder(doc, "scratch");
    const rawFileNode = doc.querySelector('[data-vault-file-path="scratch/notes.txt"]');
    assert.ok(rawFileNode, "scratch/notes.txt must appear in Files tree");
    rawFileNode.click();
    await flushMicrotasks();
    assert.equal(wordCountBadge.hidden, true);

    // Session state reconciliation preserves outlineHeadingsOnly and defaults legacy payloads to false.
    const entityLookup = new Map([
        [WELCOME_ENTITY_ID, { id: WELCOME_ENTITY_ID, relativePath: "Welcome.nom" }],
        [CORE_DESIGN_ENTITY_ID, { id: CORE_DESIGN_ENTITY_ID, relativePath: "Core Design.nom" }],
    ]);
    const reconciled = reconcileAppBaseWorkspaceState(
        {
            expandedFolders: [],
            explorer: { filterDirective: "all", searchQuery: "" },
            windows: {
                "win-1": {
                    rightPanelFilters: {
                        backlinks: "",
                        outgoing: "",
                        outline: "",
                        outlineHeadingsOnly: true,
                    },
                    view: { entityId: WELCOME_ENTITY_ID, kind: "entity" },
                },
                "win-2": {
                    rightPanelFilters: { backlinks: "", outgoing: "", outline: "" },
                    view: { entityId: CORE_DESIGN_ENTITY_ID, kind: "entity" },
                },
            },
        },
        { entityLookup, vaultFiles: [], vaultFolders: [] }
    );
    assert.equal(reconciled.windows["win-1"].rightPanelFilters.outlineHeadingsOnly, true);
    assert.equal(reconciled.windows["win-2"].rightPanelFilters.outlineHeadingsOnly, false);
});

test("Link all converts every unlinked mention in one source document and live inline editing updates word count", async (t) => {
    const targetEntityId = "wIkITaRgE6";
    const sourceEntityId = "wIkISoUrC7";

    const doc = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({
        extraEntities: [
            {
                file: createDocFile(
                    targetEntityId,
                    [
                        {
                            children: [createStringField("body", "Wort eins zwei.")],
                            directive: "text",
                            id: "bLkTrG0001",
                            updatedUtc: "2026-12-27T00:00:00Z",
                        },
                    ],
                    [
                        {
                            arguments: [{ kind: "quoted", value: "Nordturm" }],
                            name: "aliases",
                        },
                    ]
                ),
                relativePath: "Wiki/Wachturm.nom",
            },
            {
                file: createDocFile(sourceEntityId, [
                    {
                        children: [
                            createStringField("body", "Der Wachturm und der alte Nordturm wachen über das Tal."),
                        ],
                        directive: "text",
                        id: "bLkSrC0001",
                        updatedUtc: "2026-12-27T00:00:00Z",
                    },
                ]),
                relativePath: "Geschichten/Wache.nom",
            },
        ],
    });

    const app = mountApp({
        autoSaveDebounceMs: 250,
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    expandFileTreeFolder(doc, "Wiki");
    doc.querySelector(`[data-entity-id="${targetEntityId}"]`).click();
    await flushMicrotasks();

    // Open Backlinks drawer and trigger "Link all" on Geschichten/Wache.nom.
    doc.querySelector(".tile-window-right-toggle").click();
    await flushMicrotasks();
    await flushMicrotasks();

    const linkAllButton = doc
        .getElementById("unlinked-mentions-list")
        .querySelector('[data-action="link-all"]');
    assert.ok(linkAllButton, "group with 2 occurrences must render a Link all button");
    linkAllButton.click();
    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();

    const updatedSource = await transport.getEntity(sourceEntityId);
    assert.equal(
        updatedSource.file.entity.blocks[0].children[0].arguments[0].value,
        "Der [[wIkITaRgE6]] und der alte [[wIkITaRgE6|Nordturm]] wachen über das Tal."
    );
    assert.equal(doc.getElementById("unlinked-mentions-count").textContent, "0");

    // Switch into Edit mode, edit the text block inline, and confirm word count updates live.
    const wordCountBadge = doc.getElementById("doc-word-count");
    assert.equal(wordCountBadge.textContent, "3 words");

    doc.getElementById("mode-toggle-button").click();
    await flushMicrotasks();
    const restingSurface = doc
        .getElementById("display-blocks")
        .querySelector(".inline-editable-surface");
    assert.ok(restingSurface, "editable text block surface must render in Edit mode");
    restingSurface.click();
    await flushMicrotasks();

    const textarea = doc.getElementById("display-blocks").querySelector("textarea");
    assert.ok(textarea, "inline textarea must mount on block click");
    textarea.value = "Wort eins zwei drei vier fünf.";
    textarea.dispatchEvent({ type: "input" });
    await flushMicrotasks();
    assert.equal(
        wordCountBadge.textContent,
        "6 words",
        "word count indicator must update live on inline text input"
    );
});

test("Unlinked mention linking protects unsaved raw edits in a sibling window viewing the source document", async (t) => {
    const targetEntityId = "wIkITaRgE8";
    const sourceEntityId = "wIkISoUrC9";

    const doc = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({
        extraEntities: [
            {
                file: createDocFile(targetEntityId, [
                    {
                        children: [createStringField("body", "Zielartikel.")],
                        directive: "text",
                        id: "bLkTrG0008",
                    },
                ]),
                relativePath: "Wiki/Zitadelle.nom",
            },
            {
                file: createDocFile(sourceEntityId, [
                    {
                        children: [createStringField("body", "Blick auf Zitadelle im Morgennebel.")],
                        directive: "text",
                        id: "bLkSrC0009",
                    },
                ]),
                relativePath: "Geschichten/Morgennebel.nom",
            },
        ],
    });

    const app = mountApp({
        autoSaveDebounceMs: 250,
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    // Open source document in window 1, split into window 2, and open target Wiki/Zitadelle.nom in window 2.
    expandFileTreeFolder(doc, "Geschichten");
    doc.querySelector(`[data-entity-id="${sourceEntityId}"]`).click();
    await flushMicrotasks();

    doc.getElementById("split-viewport-button").click();
    await flushMicrotasks();
    const windows = [...doc.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]')];
    assert.equal(windows.length, 2);
    const secondWindow = windows[1];
    secondWindow.querySelector(".tile-window-left-toggle").click();
    await flushMicrotasks();
    expandFileTreeFolder(secondWindow, "Wiki");
    const secondTargetBtn = secondWindow.querySelector(`[data-entity-id="${targetEntityId}"]`);
    assert.ok(secondTargetBtn);
    secondTargetBtn.click();
    await flushMicrotasks();

    // Open Backlinks drawer in window 2 to populate the unlinked mention for Geschichten/Morgennebel.nom.
    secondWindow.querySelector(".tile-window-right-toggle").click();
    await flushMicrotasks();
    await flushMicrotasks();

    // Now switch window 1 (Geschichten/Morgennebel.nom) into Edit + Raw mode and make unsaved raw changes.
    doc.getElementById("mode-toggle-button").click();
    await flushMicrotasks();
    doc.getElementById("mode-raw-button").click();
    await flushMicrotasks();
    const rawEditor = doc.getElementById("raw-nom-editor");
    rawEditor.value = `${rawEditor.value}\n// unsaved raw note`;
    rawEditor.dispatchEvent({ type: "input" });
    await flushMicrotasks();

    // Clicking "Link" in window 2 must refuse to overwrite window 1's unsaved raw edits.
    const linkButton = secondWindow.querySelector('[data-action="link-one"]');
    assert.ok(linkButton);
    linkButton.click();
    await flushMicrotasks();
    await flushMicrotasks();

    // Source file on disk must NOT have been overwritten while window 1 has unsaved raw edits.
    const unchangedSource = await transport.getEntity(sourceEntityId);
    assert.equal(
        unchangedSource.file.entity.blocks[0].children[0].arguments[0].value,
        "Blick auf Zitadelle im Morgennebel."
    );
});

test("Step 5 regressions: multi-unit lowercase boundary guard, collapsed document-switch reset, and single-scan Link refresh", async (t) => {
    // 1. Multi-unit Unicode lowercase expansion ("İ" -> "i\u0307") must never produce partial raw matches.
    const unicodeDetail = createEntityDetail("uNiCoDe001", "Unicode.nom", "Unicode", [
        {
            children: [createStringField("body", "Abİ und İnfo stehen im Text.")],
            directive: "text",
            id: "bLkUnI0001",
        },
    ]);
    assert.deepEqual(
        findUnlinkedMentionsInEntity(unicodeDetail, "tArGeT9999", "abi", ["abi"]),
        [],
        'term "abi" must not partially match inside "Abİ"'
    );
    const infoMatches = findUnlinkedMentionsInEntity(unicodeDetail, "tArGeT9998", "İnfo", ["İnfo"]);
    assert.equal(infoMatches.length, 1);
    assert.equal(infoMatches[0].matchedText, "İnfo");

    // 1b. Unified 3-arg list items (`item <depth> <kind> <text>`) scan and convert arg 2 without touching `<kind>`.
    const unifiedListDetail = createEntityDetail("uNiFiEdLs1", "Unified.nom", "Unified", [
        {
            children: [
                {
                    arguments: [
                        { kind: "bare", value: "0" },
                        { kind: "bare", value: "unchecked" },
                        { kind: "quoted", value: "Besuche Arden bald" },
                    ],
                    kind: "field",
                    name: "item",
                },
            ],
            directive: "list",
            id: "bLkUnL0001",
        },
    ]);
    const listMentions = findUnlinkedMentionsInEntity(unifiedListDetail, "tArGeT0001", "Arden", [
        "Arden",
        "unchecked",
    ]);
    assert.equal(listMentions.length, 1);
    assert.equal(listMentions[0].argIndex, 2);
    assert.equal(listMentions[0].matchedText, "Arden");
    const linkedList = applyUnlinkedMentionLinksToFile(
        unifiedListDetail.file,
        "tArGeT0001",
        "Arden",
        listMentions
    );
    assert.equal(linkedList.appliedCount, 1);
    assert.equal(linkedList.file.entity.blocks[0].children[0].arguments[1].value, "unchecked");
    assert.equal(
        linkedList.file.entity.blocks[0].children[0].arguments[2].value,
        "Besuche [[tArGeT0001]] bald"
    );
    assert.equal(countDocumentWords(unifiedListDetail.file, null).wordCount, 3);

    // 2. Switching documents while Unlinked Mentions is collapsed resets stale count without running FTS5 scans,
    //    and clicking Link runs exactly one FTS5 scan per term (not duplicate scans).
    const doc = createMockDocumentFromIndexHtml();
    const targetOneId = "tArGeToNe1";
    const targetTwoId = "tArGeTtWo2";
    const mentionDocId = "mEnTiOnDc3";
    let listEntitiesPageCalls = 0;

    const baseTransport = createFakeTransport({
        extraEntities: [
            {
                file: createDocFile(targetOneId, [
                    {
                        children: [createStringField("body", "Erster Artikel.")],
                        directive: "text",
                        id: "bLkTgT0001",
                    },
                ]),
                relativePath: "Wiki/Falkenstein.nom",
            },
            {
                file: createDocFile(targetTwoId, [
                    {
                        children: [createStringField("body", "Zweiter Artikel ohne Erwähnungen.")],
                        directive: "text",
                        id: "bLkTgT0002",
                    },
                ]),
                relativePath: "Wiki/Silbersee.nom",
            },
            {
                file: createDocFile(mentionDocId, [
                    {
                        children: [createStringField("body", "Die Burg Falkenstein liegt am Berg.")],
                        directive: "text",
                        id: "bLkMnT0003",
                    },
                ]),
                relativePath: "Geschichten/Burg.nom",
            },
        ],
    });
    const transport = {
        ...baseTransport,
        async listEntitiesPage(filter) {
            listEntitiesPageCalls += 1;
            const items = await baseTransport.listEntities(filter);
            return {
                hasMore: false,
                items,
                limit: 50,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                totalCount: items.length,
            };
        },
    };

    const app = mountApp({
        autoSaveDebounceMs: 250,
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    // Open Falkenstein and open Backlinks drawer (1 mention found).
    expandFileTreeFolder(doc, "Wiki");
    doc.querySelector(`[data-entity-id="${targetOneId}"]`).click();
    await flushMicrotasks();
    doc.querySelector(".tile-window-right-toggle").click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(doc.getElementById("unlinked-mentions-count").textContent, "1");

    // Collapse Unlinked Mentions and switch to Silbersee: count must clear to 0 with ZERO new FTS5 calls.
    doc.getElementById("unlinked-mentions-toggle").click();
    const callsWhileCollapsed = listEntitiesPageCalls;
    doc.querySelector(`[data-entity-id="${targetTwoId}"]`).click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(
        doc.getElementById("unlinked-mentions-count").textContent,
        "0",
        "switching documents while collapsed must clear stale mention count from previous document"
    );
    assert.equal(
        listEntitiesPageCalls,
        callsWhileCollapsed,
        "collapsed Unlinked Mentions must not issue FTS5 scans on document switch"
    );

    // Switch back to Falkenstein, expand, and click Link: must trigger exactly 1 FTS5 scan (1 term), not 2.
    doc.querySelector(`[data-entity-id="${targetOneId}"]`).click();
    await flushMicrotasks();
    doc.getElementById("unlinked-mentions-toggle").click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(doc.getElementById("unlinked-mentions-count").textContent, "1");

    const callsBeforeLink = listEntitiesPageCalls;
    doc.getElementById("unlinked-mentions-list").querySelector('[data-action="link-one"]').click();
    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(
        listEntitiesPageCalls - callsBeforeLink,
        1,
        "linking a mention must trigger exactly one FTS5 refresh scan rather than duplicate scans"
    );
    assert.equal(doc.getElementById("unlinked-mentions-count").textContent, "0");
});

