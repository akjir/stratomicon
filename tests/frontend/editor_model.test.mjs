// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import * as editorModel from "../../plugins/core/app-base/ui/editor_model.js";
import {
    MAX_HEADING_LEVEL,
    MAX_NUMBERED_HEADING_LEVEL,
    MAX_QUERY_LIMIT,
    MIN_HEADING_LEVEL,
    MIN_QUERY_LIMIT,
    allocateNextBlockId,
    applyInlineFormat,
    buildRenamedRelativePath,
    cloneDocument,
    computeHeadingNumbers,
    createDefaultBlock,
    documentsEqual,
    duplicateBlock,
    extractLinkTrigger,
    extractTitleFromRelativePath,
    filterLinkCandidates,
    insertLinkSuggestion,
    moveBlock,
    parseTagsInput,
    validateDocumentFilenameTitle,
    validateDraftDocument,
} from "../../plugins/core/app-base/ui/editor_model.js";

test("applyInlineFormat wraps, unwraps, and inserts placeholder syntax for minimal inline formats", () => {
    const wrappedBold = applyInlineFormat("Hello world", 6, 11, "bold");
    assert.deepEqual(wrappedBold, {
        selectionEnd: 13,
        selectionStart: 8,
        text: "Hello **world**",
    });

    const unwrappedBold = applyInlineFormat("Hello **world**", 8, 13, "bold");
    assert.deepEqual(unwrappedBold, {
        selectionEnd: 11,
        selectionStart: 6,
        text: "Hello world",
    });

    const emptyItalic = applyInlineFormat("Hello ", 6, 6, "italic");
    assert.deepEqual(emptyItalic, {
        selectionEnd: 13,
        selectionStart: 7,
        text: "Hello *italic*",
    });

    const wrappedCode = applyInlineFormat("run cargo", 4, 9, "code");
    assert.deepEqual(wrappedCode, {
        selectionEnd: 10,
        selectionStart: 5,
        text: "run `cargo`",
    });

    const linkInsertion = applyInlineFormat("See ", 4, 4, "link");
    assert.deepEqual(linkInsertion, {
        selectionEnd: 6,
        selectionStart: 6,
        text: "See [[",
    });
});

test("extractLinkTrigger and insertLinkSuggestion handle document links, deep block links, and closed spans", () => {
    assert.equal(extractLinkTrigger("Plain text", 10), null);
    assert.equal(extractLinkTrigger("Done [[doc-a]] next", 19), null);
    assert.equal(extractLinkTrigger("Multiline [[doc\nnext", 20), null);

    const docTrigger = extractLinkTrigger("Link to [[core", 14);
    assert.deepEqual(docTrigger, {
        blockQuery: null,
        documentQuery: "core",
        isBlockLookup: false,
        query: "core",
        triggerStart: 8,
    });

    const blockTrigger = extractLinkTrigger("Jump [[doc-welcome#blk-", 23);
    assert.deepEqual(blockTrigger, {
        blockQuery: "blk-",
        documentQuery: "doc-welcome",
        isBlockLookup: true,
        query: "doc-welcome#blk-",
        triggerStart: 5,
    });

    const insertedDoc = insertLinkSuggestion("Link to [[core", 8, 14, "doc-core-design", null);
    assert.deepEqual(insertedDoc, {
        cursorOffset: 27,
        text: "Link to [[doc-core-design]]",
    });

    const insertedBlock = insertLinkSuggestion(
        "Jump [[doc-welcome#blk-]] tail",
        5,
        23,
        "doc-welcome",
        "blk-props"
    );
    assert.deepEqual(insertedBlock, {
        cursorOffset: 30,
        text: "Jump [[doc-welcome#blk-props]] tail",
    });
});

test("filterLinkCandidates ranks document matches and resolves active document block deep links", () => {
    const documents = [
        {
            id: "doc-welcome",
            relativePath: "welcome.nom",
            titlePlain: "Welcome to Stratomicon",
        },
        {
            id: "doc-core-design",
            relativePath: "projects/core-architecture.nom",
            titlePlain: "Core architecture",
        },
        {
            id: "doc-task-core",
            relativePath: "tasks/core-parser.nom",
            titlePlain: "Build parser",
        },
    ];
    const activeBlocks = [
        { id: "blk-props", type: "properties" },
        { id: "blk-steps", type: "checklist" },
    ];

    const docMatches = filterLinkCandidates(
        documents,
        activeBlocks,
        "doc-welcome",
        {
            blockQuery: null,
            documentQuery: "core",
            isBlockLookup: false,
            query: "core",
            triggerStart: 0,
        },
        5
    );
    assert.equal(docMatches.length, 2);
    assert.equal(docMatches[0].documentId, "doc-core-design");
    assert.equal(docMatches[0].blockId, null);

    const blockMatches = filterLinkCandidates(
        documents,
        activeBlocks,
        "doc-welcome",
        {
            blockQuery: "st",
            documentQuery: "doc-welcome",
            isBlockLookup: true,
            query: "doc-welcome#st",
            triggerStart: 0,
        },
        5
    );
    assert.equal(blockMatches.length, 1);
    assert.equal(blockMatches[0].documentId, "doc-welcome");
    assert.equal(blockMatches[0].blockId, "blk-steps");
});

test("block list helpers allocate unique IDs, create defaults, move, duplicate, and compare documents", () => {
    const blocks = [
        createDefaultBlock("properties", "blk-1"),
        createDefaultBlock("text", "blk-2"),
    ];
    assert.equal(allocateNextBlockId(blocks), "blk-3");
    assert.equal(allocateNextBlockId([{ id: "blk-2" }]), "blk-3");

    const duplicated = duplicateBlock(blocks, 0);
    assert.ok(duplicated !== null);
    assert.equal(duplicated.insertedIndex, 1);
    assert.equal(duplicated.insertedBlockId, "blk-3");
    assert.equal(duplicated.blocks.length, 3);
    assert.deepEqual(duplicated.blocks[1].entries, duplicated.blocks[0].entries);
    duplicated.blocks[1].entries[0].value = "changed";
    assert.equal(duplicated.blocks[0].entries[0].value, "open");

    const moved = moveBlock(blocks, 1, -1);
    assert.ok(moved !== null);
    assert.equal(moved.movedIndex, 0);
    assert.equal(moved.blocks[0].id, "blk-2");
    moved.blocks[1].entries[0].value = "mutated";
    assert.equal(blocks[0].entries[0].value, "open", "moveBlock must not mutate source array");

    const fourBlocks = [
        createDefaultBlock("properties", "blk-1"),
        createDefaultBlock("text", "blk-2"),
        createDefaultBlock("checklist", "blk-3"),
        createDefaultBlock("callout", "blk-4"),
    ];
    const movedDownTwo = moveBlock(fourBlocks, 0, 2);
    assert.ok(movedDownTwo !== null);
    assert.equal(movedDownTwo.movedIndex, 2);
    assert.deepEqual(
        movedDownTwo.blocks.map((block) => block.id),
        ["blk-2", "blk-3", "blk-1", "blk-4"]
    );
    const movedUpTwo = moveBlock(fourBlocks, 3, -2);
    assert.ok(movedUpTwo !== null);
    assert.equal(movedUpTwo.movedIndex, 1);
    assert.deepEqual(
        movedUpTwo.blocks.map((block) => block.id),
        ["blk-1", "blk-4", "blk-2", "blk-3"]
    );

    assert.equal(moveBlock(blocks, 0, -1), null);
    assert.equal(moveBlock(blocks, 1, 1), null);
    assert.equal(moveBlock(blocks, -1, 1), null);
    assert.equal(moveBlock(blocks, 0, 0), null);
    assert.equal(moveBlock(blocks, 0, Number.NaN), null);
    assert.equal(moveBlock([], 0, 1), null);
    assert.equal(moveBlock(null, 0, 1), null);

    const documentA = {
        blocks,
        id: "doc-test",
        kind: "note",
        tags: ["core"],
        templateId: null,
    };
    const documentB = cloneDocument(documentA);
    assert.equal(documentsEqual(documentA, documentB), true);
    documentB.tags.push("changed");
    assert.equal(documentsEqual(documentA, documentB), false);
});

test("parseTagsInput normalizes commas, leading hashes, whitespace, and duplicates", () => {
    assert.deepEqual(parseTagsInput(" #guide, core, #guide ,  task "), [
        "guide",
        "core",
        "task",
    ]);
    assert.deepEqual(parseTagsInput("   , , "), []);
});

test("validateDraftDocument checks identifiers, query bounds, and paired property filters without requiring document title", () => {
    const validDocument = {
        blocks: [
            createDefaultBlock("properties", "blk-1"),
            createDefaultBlock("text", "blk-2"),
            createDefaultBlock("checklist", "blk-3"),
            createDefaultBlock("callout", "blk-4"),
            createDefaultBlock("query", "blk-5"),
            createDefaultBlock("custom", "blk-6"),
        ],
        id: "doc-valid",
        kind: "note",
        tags: ["core"],
        templateId: null,
    };
    assert.deepEqual(validateDraftDocument(validDocument), {
        errors: [],
        valid: true,
    });

    const invalidDocument = {
        blocks: [
            {
                entries: [{ key: "Bad Key", value: "open" }],
                id: "blk-1",
                type: "properties",
            },
            {
                filterKind: "note",
                filterPropertyKey: "status",
                filterPropertyValue: null,
                filterTag: null,
                filterTemplate: "Invalid Template",
                heading: "Broken query",
                id: "blk-2",
                limit: MAX_QUERY_LIMIT + 1,
                type: "query",
            },
            {
                blockType: "custom_box",
                entries: [{ arguments: ["value"], keyword: "INVALID" }],
                id: "blk-2",
                type: "custom",
            },
        ],
        id: "doc-invalid",
        kind: "note",
        tags: [],
        templateId: null,
    };
    const result = validateDraftDocument(invalidDocument);
    assert.equal(result.valid, false);
    assert.equal(result.errors.some((issue) => issue.field === "title"), false);
    assert.ok(result.errors.some((issue) => issue.blockId === "blk-1"));
    assert.ok(result.errors.some((issue) => issue.field === "filterPropertyValue"));
    assert.ok(result.errors.some((issue) => issue.field === "filterTemplate"));
    assert.ok(result.errors.some((issue) => issue.field === "limit"));
    assert.ok(result.errors.some((issue) => issue.field === "id"));
    assert.ok(result.errors.some((issue) => issue.field === "keyword"));
    assert.equal(MIN_QUERY_LIMIT, 1);
});

test("extractTitleFromRelativePath, validateDocumentFilenameTitle, and buildRenamedRelativePath enforce cross-platform filename-as-title rules", () => {
    assert.equal(extractTitleFromRelativePath("Welcome to Stratomicon.nom"), "Welcome to Stratomicon");
    assert.equal(extractTitleFromRelativePath("projects/Meeting (Q4).nom"), "Meeting (Q4)");
    assert.equal(extractTitleFromRelativePath("projects\\Nested\\Note.NOM"), "Note");
    assert.equal(extractTitleFromRelativePath(""), "");

    for (const validName of [
        "Welcome to Stratomicon",
        "  Meeting (Q4)  ",
        "Übersicht 2026 - v1.2",
        "Untitled 1",
        "ü".repeat(100),
    ]) {
        const result = validateDocumentFilenameTitle(validName);
        assert.equal(result.valid, true, `must accept valid filename title: ${validName}`);
        assert.equal(result.trimmed, validName.trim());
        assert.equal(result.message, null);
    }

    for (const invalidName of [
        "",
        "   ",
        ".hidden",
        "..",
        "a/b",
        "a\\b",
        "note:1",
        "bad*name",
        "what?",
        'quote"name',
        "less<than",
        "greater>than",
        "pipe|name",
        "ctrl\nchar",
        "del\x7fchar",
        "c1\u0085char",
        "null\0byte",
        "bidi\u202Eoverride",
        "bidi\u2066isolate",
        "trailing.",
        "CON",
        "nul",
        "COM1",
        "lpt9.backup",
        "a".repeat(201),
        "ü".repeat(101),
    ]) {
        const result = validateDocumentFilenameTitle(invalidName);
        assert.equal(result.valid, false, `must reject invalid filename title: ${JSON.stringify(invalidName)}`);
        assert.equal(typeof result.message, "string");
        assert.ok(result.message.length > 0);
    }

    assert.equal(
        buildRenamedRelativePath("projects/Old.nom", "New Name"),
        "projects/New Name.nom"
    );
    assert.equal(
        buildRenamedRelativePath("archive/2026/Old.nom", "  Trimmed Name  "),
        "archive/2026/Trimmed Name.nom"
    );
    assert.equal(buildRenamedRelativePath("Old.nom", "New Name"), "New Name.nom");
});

test("editor_model exposes no removed block-drag helpers", () => {
    assert.equal("computeBlockDropPlacement" in editorModel, false);
    assert.equal("reorderBlock" in editorModel, false);
});

test("heading defaults, constants, and computeHeadingNumbers enforce H1 to H3 numbering with continuous resets and H4 to H6 unnumbered invariant", () => {
    assert.equal(MIN_HEADING_LEVEL, 1);
    assert.equal(MAX_HEADING_LEVEL, 6);
    assert.equal(MAX_NUMBERED_HEADING_LEVEL, 3);

    assert.deepEqual(createDefaultBlock("heading", "blk-h-default"), {
        continuous: true,
        id: "blk-h-default",
        level: 2,
        numbered: false,
        text: "",
        type: "heading",
    });

    assert.deepEqual([...computeHeadingNumbers(null)], []);
    assert.deepEqual([...computeHeadingNumbers([])], []);

    const blocks = [
        { body: "Lead text", id: "blk-text", type: "text" },
        { continuous: true, id: "blk-h1-a", level: 1, numbered: true, text: "First", type: "heading" },
        { continuous: true, id: "blk-h2-a", level: 2, numbered: true, text: "Sub A", type: "heading" },
        { continuous: true, id: "blk-h3-a", level: 3, numbered: true, text: "Subsub A", type: "heading" },
        { continuous: true, id: "blk-h3-b", level: 3, numbered: true, text: "Subsub B", type: "heading" },
        { continuous: true, id: "blk-h4-num", level: 4, numbered: true, text: "H4 never numbered", type: "heading" },
        { continuous: true, id: "blk-h5-num", level: 5, numbered: true, text: "H5 never numbered", type: "heading" },
        { continuous: true, id: "blk-h6-num", level: 6, numbered: true, text: "H6 never numbered", type: "heading" },
        { continuous: true, id: "blk-h2-unnum", level: 2, numbered: false, text: "Unnumbered H2", type: "heading" },
        { continuous: true, id: "blk-h2-b", level: 2, numbered: true, text: "Sub B", type: "heading" },
        { continuous: false, id: "blk-h2-reset", level: 2, numbered: true, text: "Sub reset", type: "heading" },
        { continuous: true, id: "blk-h3-after-reset", level: 3, numbered: true, text: "Subsub C", type: "heading" },
        { continuous: false, id: "blk-h3-reset", level: 3, numbered: true, text: "Subsub reset", type: "heading" },
        { continuous: true, id: "blk-h1-b", level: 1, numbered: true, text: "Second", type: "heading" },
        { continuous: false, id: "blk-h1-reset", level: 1, numbered: true, text: "Restarted", type: "heading" },
        { continuous: true, id: "blk-h2-under-restart", level: 2, numbered: true, text: "Under restart", type: "heading" },
        { continuous: true, id: "blk-invalid-level", level: 0, numbered: true, text: "Invalid", type: "heading" },
    ];

    const numbers = computeHeadingNumbers(blocks);
    assert.equal(numbers.has("blk-text"), false);
    assert.equal(numbers.get("blk-h1-a"), "1.");
    assert.equal(numbers.get("blk-h2-a"), "1.1");
    assert.equal(numbers.get("blk-h3-a"), "1.1.1");
    assert.equal(numbers.get("blk-h3-b"), "1.1.2");
    assert.equal(numbers.get("blk-h4-num"), null, "H4 must never receive a number");
    assert.equal(numbers.get("blk-h5-num"), null, "H5 must never receive a number");
    assert.equal(numbers.get("blk-h6-num"), null, "H6 must never receive a number");
    assert.equal(numbers.get("blk-h2-unnum"), null, "unnumbered heading must not receive a number");
    assert.equal(numbers.get("blk-h2-b"), "1.2", "H4..H6 and unnumbered headings must not alter counters");
    assert.equal(numbers.get("blk-h2-reset"), "1.1", "continuous=false on H2 resets c2 to 1 and c3 to 0");
    assert.equal(numbers.get("blk-h3-after-reset"), "1.1.1");
    assert.equal(numbers.get("blk-h3-reset"), "1.1.1", "continuous=false on H3 resets c3 to 1");
    assert.equal(numbers.get("blk-h1-b"), "2.");
    assert.equal(numbers.get("blk-h1-reset"), "1.", "continuous=false on H1 resets c1 to 1");
    assert.equal(numbers.get("blk-h2-under-restart"), "1.1");
    assert.equal(numbers.get("blk-invalid-level"), null);

    const orphanSubHeadings = computeHeadingNumbers([
        { continuous: true, id: "blk-orphan-h2", level: 2, numbered: true, text: "No H1 yet", type: "heading" },
        { continuous: true, id: "blk-orphan-h3", level: 3, numbered: true, text: "Under 0.1", type: "heading" },
    ]);
    assert.equal(orphanSubHeadings.get("blk-orphan-h2"), "0.1");
    assert.equal(orphanSubHeadings.get("blk-orphan-h3"), "0.1.1");
});

test("validateDraftDocument validates heading level bounds, text string, and boolean flags", () => {
    const validHeadingDoc = {
        blocks: [1, 2, 3, 4, 5, 6].map((level) => ({
            continuous: level % 2 === 0,
            id: `blk-h${level}`,
            level,
            numbered: level <= 3,
            text: `Heading ${level}`,
            type: "heading",
        })),
        id: "doc-headings-valid",
        kind: "note",
        tags: [],
        templateId: null,
    };
    assert.deepEqual(validateDraftDocument(validHeadingDoc), {
        errors: [],
        valid: true,
    });

    const invalidHeadingDoc = {
        blocks: [
            { continuous: true, id: "blk-low", level: 0, numbered: false, text: "Too low", type: "heading" },
            { continuous: true, id: "blk-high", level: 7, numbered: false, text: "Too high", type: "heading" },
            { continuous: true, id: "blk-float", level: 2.5, numbered: false, text: "Float", type: "heading" },
            { continuous: true, id: "blk-str-level", level: "2", numbered: false, text: "String level", type: "heading" },
            { continuous: true, id: "blk-bad-text", level: 2, numbered: false, text: 42, type: "heading" },
            { continuous: true, id: "blk-bad-num", level: 2, numbered: "true", text: "Bad numbered", type: "heading" },
            { continuous: "false", id: "blk-bad-cont", level: 2, numbered: true, text: "Bad continuous", type: "heading" },
        ],
        id: "doc-headings-invalid",
        kind: "note",
        tags: [],
        templateId: null,
    };
    const result = validateDraftDocument(invalidHeadingDoc);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((issue) => issue.blockId === "blk-low" && issue.field === "level"));
    assert.ok(result.errors.some((issue) => issue.blockId === "blk-high" && issue.field === "level"));
    assert.ok(result.errors.some((issue) => issue.blockId === "blk-float" && issue.field === "level"));
    assert.ok(result.errors.some((issue) => issue.blockId === "blk-str-level" && issue.field === "level"));
    assert.ok(result.errors.some((issue) => issue.blockId === "blk-bad-text" && issue.field === "text"));
    assert.ok(result.errors.some((issue) => issue.blockId === "blk-bad-num" && issue.field === "numbered"));
    assert.ok(result.errors.some((issue) => issue.blockId === "blk-bad-cont" && issue.field === "continuous"));
});
