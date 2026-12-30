// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit tests for `app-table` pure data models:
 * - `table_model.js`: AST codec, Obsidian 2x(1+1) starter, optional header-less tables,
 *   row/column operations, natural-numeric sorting, `NOM-EXT-001` preservation, and bounds
 * - `table_markdown.js`: linear `O(N)` GFM pipe table parsing/serialization, alignment,
 *   escaped pipes, inline code pipes, Stratomicon `[[entityId|label]]` interlinks, `<br>`
 * - `query_table_model.js`: `app-table::query` codec, `selectBlockFields` compilation,
 *   `self` link expansion, `DeclarativeView` `view_ref` merging, and Markdown export
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    compileQueryTableSpec,
    createStarterQueryTableSpec,
    extractQueryCellValue,
    parseFieldReference,
    parseQueryTableBlock,
    resolveViewRefFromPlugins,
    serializeQueryResultsToMarkdown,
    serializeQueryTableBlock,
} from "../../plugins/core/app-table/ui/query_table_model.js";
import {
    isMarkdownTableText,
    parseMarkdownTable,
    serializeMarkdownTable,
    splitMarkdownTableRow,
} from "../../plugins/core/app-table/ui/table_markdown.js";
import {
    APP_TABLE_BLOCK_DIRECTIVE,
    APP_TABLE_QUERY_BLOCK_DIRECTIVE,
    MAX_TABLE_COLUMNS,
    createStarterTableModel,
    deleteColumn,
    deleteRow,
    extractColumnData,
    extractRowData,
    insertColumn,
    insertColumnWithData,
    insertRow,
    insertRowWithData,
    moveColumn,
    moveRow,
    parseTableBlock,
    serializeTableBlock,
    setCaption,
    setCellValue,
    setColumnAlignment,
    sortRowsByColumn,
    toggleHeaderRow,
} from "../../plugins/core/app-table/ui/table_model.js";

test("parseTableBlock expands fresh unsaved empty scaffold to Obsidian 2x(1+1) default while preserving saved empty blocks", () => {
    const freshBlock = {
        children: [],
        directive: APP_TABLE_BLOCK_DIRECTIVE,
        id: "tbl001",
        modified: null,
    };
    const starter = parseTableBlock(freshBlock, { expandFreshDefault: true });
    assert.equal(starter.hasHeader, true);
    assert.deepEqual(starter.header, ["", ""]);
    assert.deepEqual(starter.align, ["left", "left"]);
    assert.deepEqual(starter.rows, [["", ""]]);

    const savedEmptyBlock = {
        children: [],
        directive: APP_TABLE_BLOCK_DIRECTIVE,
        id: "tbl002",
        modified: "2026-12-27T00:00:00Z",
    };
    const decodedSaved = parseTableBlock(savedEmptyBlock, { expandFreshDefault: true });
    assert.equal(decodedSaved.hasHeader, false);
    assert.deepEqual(decodedSaved.rows, []);
});

test("table_model preserves optional header-less tables, unknown fields (NOM-EXT-001), and alignment compactness", () => {
    const headerlessBlock = {
        children: [
            {
                arguments: [
                    { kind: "quoted", value: "Planet" },
                    { kind: "quoted", value: "[[4aLkArA001|Alkara Prime]]" },
                ],
                kind: "field",
                name: "row",
            },
            {
                arguments: [
                    { kind: "quoted", value: "Population" },
                    { kind: "quoted", value: "4,200,000" },
                ],
                kind: "field",
                name: "row",
            },
            {
                arguments: [{ kind: "bare", value: "left" }, { kind: "bare", value: "right" }],
                kind: "field",
                name: "align",
            },
            {
                arguments: [{ kind: "bare", value: "preserved_future_value" }],
                kind: "field",
                name: "future_ext",
            },
        ],
        directive: APP_TABLE_BLOCK_DIRECTIVE,
        id: "tblInf",
        modified: "2026-12-27T00:00:00Z",
    };

    const parsed = parseTableBlock(headerlessBlock);
    assert.equal(parsed.hasHeader, false);
    assert.deepEqual(parsed.header, []);
    assert.deepEqual(parsed.align, ["left", "right"]);
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.unknownMembers.length, 1);

    const serialized = serializeTableBlock(headerlessBlock, parsed);
    assert.equal(
        serialized.children.some((member) => member.kind === "field" && member.name === "header"),
        false,
        "header-less table must omit header field"
    );
    assert.equal(
        serialized.children.some((member) => member.kind === "field" && member.name === "future_ext"),
        true,
        "unknown fields must round-trip losslessly"
    );

    // Toggling header ON promotes first body row when >= 2 rows exist; toggling OFF restores it.
    const withHeader = toggleHeaderRow(parsed);
    assert.equal(withHeader.hasHeader, true);
    assert.deepEqual(withHeader.header, ["Planet", "[[4aLkArA001|Alkara Prime]]"]);
    assert.equal(withHeader.rows.length, 1);

    const toggledBack = toggleHeaderRow(withHeader);
    assert.equal(toggledBack.hasHeader, false);
    assert.equal(toggledBack.rows.length, 2);
    assert.deepEqual(toggledBack.rows[0], ["Planet", "[[4aLkArA001|Alkara Prime]]"]);
});

test("table_model grid mutations, natural-numeric sorting, and control/BiDi sanitization work cleanly", () => {
    let model = createStarterTableModel();
    model = setCaption(model, "Sector\u0000 planets\u202E");
    assert.equal(model.caption, "Sector planets");

    model = setCellValue(model, "header", 0, 0, "Name");
    model = setCellValue(model, "header", 0, 1, "Orbit");
    model = setColumnAlignment(model, 1, "right");
    model = setCellValue(model, "body", 0, 0, "Beta");
    model = setCellValue(model, "body", 0, 1, "10");

    model = insertRow(model, 1);
    model = setCellValue(model, "body", 1, 0, "Alpha");
    model = setCellValue(model, "body", 1, 1, "2");

    model = insertRow(model, 2);
    model = setCellValue(model, "body", 2, 0, "Empty");
    model = setCellValue(model, "body", 2, 1, "");

    const sortedAsc = sortRowsByColumn(model, 1, "asc");
    assert.deepEqual(
        sortedAsc.rows.map((row) => row[1]),
        ["2", "10", ""],
        "natural numeric sort orders 2 before 10 with empty cells last"
    );

    const sortedDesc = sortRowsByColumn(model, 1, "desc");
    assert.deepEqual(
        sortedDesc.rows.map((row) => row[1]),
        ["10", "2", ""],
        "descending sort keeps empty cells last"
    );

    let expanded = insertColumn(model, 1, "center");
    assert.equal(expanded.header.length, 3);
    assert.equal(expanded.align[1], "center");

    expanded = moveColumn(expanded, 1, 2);
    assert.equal(expanded.align[2], "center");

    const copiedCol = extractColumnData(expanded, 0);
    assert.ok(copiedCol);
    expanded = insertColumnWithData(expanded, 1, copiedCol);
    assert.equal(expanded.header[0], "Name");
    assert.equal(expanded.header[1], "Name");

    expanded = deleteColumn(expanded, 1);
    assert.equal(expanded.header.length, 3);

    const copiedRow = extractRowData(expanded, 0);
    assert.ok(copiedRow);
    expanded = insertRowWithData(expanded, 1, copiedRow);
    assert.equal(expanded.rows.length, 4);

    expanded = moveRow(expanded, 0, 1);
    expanded = deleteRow(expanded, 1);
    assert.equal(expanded.rows.length, 3);

    // Enforces column ceiling cleanly.
    let wide = createStarterTableModel({ columns: MAX_TABLE_COLUMNS, rows: 1 });
    assert.equal(insertColumn(wide, 0).header.length, MAX_TABLE_COLUMNS);
});

test("table_markdown handles alignment, escaped pipes, inline code pipes, interlinks with pipes, <br>, and header-less export", () => {
    const markdown = [
        "| Planet | Link & Code | Mass |",
        "| :--- | :---: | ---: |",
        "| Alkara \\| Prime | [[4pLnAlK001|Alkara Prime]] and `a | b` | 1.2<br>Earth |",
        "| Vela IV | **Gas** *giant* | 45.0 |",
    ].join("\n");

    assert.equal(isMarkdownTableText(markdown), true);
    assert.equal(isMarkdownTableText("plain paragraph text"), false);

    const parsed = parseMarkdownTable(markdown);
    assert.ok(parsed);
    assert.equal(parsed.hasHeader, true);
    assert.deepEqual(parsed.align, ["left", "center", "right"]);
    assert.deepEqual(parsed.header, ["Planet", "Link & Code", "Mass"]);
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.rows[0][0], "Alkara | Prime");
    assert.equal(parsed.rows[0][1], "[[4pLnAlK001|Alkara Prime]] and `a | b`");
    assert.equal(parsed.rows[0][2], "1.2\nEarth");

    const exported = serializeMarkdownTable(parsed);
    const exportedLines = exported.split("\n");
    assert.ok(exportedLines[1].includes(":---"));
    assert.match(exportedLines[1], /:-{3,}:/);
    assert.match(exportedLines[1], /\s-{3,}:\s*\|/);
    assert.ok(exported.includes("Alkara \\| Prime"));
    assert.ok(exported.includes("[[4pLnAlK001|Alkara Prime]]"));
    assert.ok(exported.includes("1.2<br>Earth"));

    // Round-trip exported Markdown back into identical cell contents.
    const roundTripped = parseMarkdownTable(exported);
    assert.ok(roundTripped);
    assert.deepEqual(roundTripped.align, parsed.align);
    assert.deepEqual(roundTripped.header, parsed.header);
    assert.deepEqual(roundTripped.rows, parsed.rows);

    // Header-less table exports valid GFM with empty header row.
    const headerless = {
        align: ["left", "right"],
        caption: "",
        hasHeader: false,
        header: [],
        rows: [["Key", "123"]],
        unknownMembers: [],
    };
    const headerlessMd = serializeMarkdownTable(headerless);
    const mdLines = headerlessMd.split("\n");
    assert.equal(mdLines.length, 3);
    assert.equal(isMarkdownTableText(headerlessMd), true);

    // Direct splitter keeps [[id|label]] unsplit.
    assert.deepEqual(splitMarkdownTableRow("| A | [[4aBcDeFg01|Label]] | C |"), [
        "A",
        "[[4aBcDeFg01|Label]]",
        "C",
    ]);
});

test("query_table_model compiles properties.* block projections, self links, view_ref merging, and Markdown export", () => {
    assert.deepEqual(parseFieldReference("properties.sektor"), {
        blockDirective: "properties",
        field: "sektor",
        fieldRef: "properties.sektor",
    });
    assert.deepEqual(parseFieldReference("acme::meta.rank"), {
        blockDirective: "acme::meta",
        field: "rank",
        fieldRef: "acme::meta.rank",
    });

    const queryBlock = {
        children: [
            { arguments: [{ kind: "quoted", value: "Alkara Planets" }], kind: "field", name: "caption" },
            { arguments: [{ kind: "bare", value: "entities" }], kind: "field", name: "target" },
            { arguments: [{ kind: "bare", value: "document" }], kind: "field", name: "entity_type" },
            { arguments: [{ kind: "quoted", value: "Galaxie/Planeten" }], kind: "field", name: "path_prefix" },
            { arguments: [{ kind: "bare", value: "self" }], kind: "field", name: "links_to" },
            {
                arguments: [
                    { kind: "bare", value: "properties.typ" },
                    { kind: "bare", value: "in" },
                    { kind: "quoted", value: "Planet" },
                    { kind: "quoted", value: "Mond" },
                ],
                kind: "field",
                name: "where",
            },
            {
                arguments: [
                    { kind: "bare", value: "properties.population" },
                    { kind: "bare", value: "gte" },
                    { kind: "bare", value: "1000" },
                ],
                kind: "field",
                name: "where",
            },
            {
                arguments: [
                    { kind: "bare", value: "title" },
                    { kind: "quoted", value: "World" },
                    { kind: "bare", value: "left" },
                    { kind: "bare", value: "link" },
                ],
                kind: "field",
                name: "column",
            },
            {
                arguments: [
                    { kind: "bare", value: "properties.typ" },
                    { kind: "quoted", value: "Type" },
                    { kind: "bare", value: "center" },
                    { kind: "bare", value: "badge" },
                ],
                kind: "field",
                name: "column",
            },
            {
                arguments: [
                    { kind: "bare", value: "properties.population" },
                    { kind: "quoted", value: "Population" },
                    { kind: "bare", value: "right" },
                    { kind: "bare", value: "number" },
                ],
                kind: "field",
                name: "column",
            },
            {
                arguments: [
                    { kind: "bare", value: "properties.population" },
                    { kind: "bare", value: "desc" },
                ],
                kind: "field",
                name: "sort",
            },
            { arguments: [{ kind: "bare", value: "25" }], kind: "field", name: "limit" },
        ],
        directive: APP_TABLE_QUERY_BLOCK_DIRECTIVE,
        id: "qry001",
        modified: "2026-12-27T00:00:00Z",
    };

    const parsed = parseQueryTableBlock(queryBlock);
    const compiled = compileQueryTableSpec(parsed, { selfEntityId: "4sEkAlK001" });
    assert.equal(compiled.warnings.length, 0);
    assert.equal(compiled.title, "Alkara Planets");
    assert.deepEqual(compiled.query.selectBlockFields, [
        { blockDirective: "properties", fields: ["typ", "population"] },
    ]);
    assert.deepEqual(compiled.query.sort, [
        { blockDirective: "properties", by: "field", direction: "desc", field: "population" },
    ]);
    assert.equal(compiled.query.pagination?.limit, 25);
    assert.equal(compiled.query.filter?.kind, "and");
    const filterList = compiled.query.filter?.kind === "and" ? compiled.query.filter.filters : [];
    assert.ok(
        filterList.some((entry) => entry.kind === "links_to" && entry.targetEntityId === "4sEkAlK001")
    );
    assert.ok(
        filterList.some(
            (entry) =>
                entry.kind === "field" &&
                entry.blockDirective === "properties" &&
                entry.field === "population" &&
                entry.value === 1000
        )
    );

    // Round-trip serialization preserves fields cleanly.
    const roundTripped = parseQueryTableBlock(serializeQueryTableBlock(queryBlock, parsed));
    assert.equal(roundTripped.caption, "Alkara Planets");
    assert.equal(roundTripped.linksTo, "self");
    assert.equal(roundTripped.columns.length, 3);
    assert.equal(roundTripped.filters.length, 2);

    // Hit value extraction + Markdown serialization.
    const hit = {
        blockCount: 2,
        blockFields: [
            {
                blockDirective: "properties",
                blockId: "prop01",
                fields: [
                    { arguments: [{ kind: "quoted", value: "Planet" }], name: "typ" },
                    { arguments: [{ kind: "bare", value: "4200000" }], name: "population" },
                ],
            },
        ],
        directive: "document",
        fields: [],
        hasMissingRequiredFields: false,
        hasValidationErrors: false,
        id: "4pLnAlK001",
        incomingLinkCount: 2,
        kind: "entity",
        modified: "2026-12-27T00:00:00Z",
        outgoingLinkCount: 1,
        relativePath: "Galaxie/Planeten/Alkara Prime.nom",
        revision: "sha256:aa",
        titlePlain: "Alkara Prime",
        validationErrorCount: 0,
        validationStatus: "matched",
        validationWarningCount: 0,
    };
    assert.equal(extractQueryCellValue(hit, compiled.columns[1]).text, "Planet");
    assert.equal(extractQueryCellValue(hit, compiled.columns[2]).text, "4200000");

    const md = serializeQueryResultsToMarkdown(compiled.columns, [hit]);
    assert.ok(md.includes("| World"));
    assert.ok(md.includes("Alkara Prime"));
    assert.ok(md.includes("4200000"));

    // DeclarativeView `view_ref` resolution & column inheritance.
    const resolvedView = resolveViewRefFromPlugins(
        [
            {
                active: true,
                declarativeViews: [
                    {
                        actions: [],
                        columns: [
                            { field: "title", label: "Task", renderer: "text", sortable: true },
                            {
                                blockDirective: "properties",
                                field: "status",
                                label: "Status",
                                renderer: "badge",
                                sortable: true,
                            },
                        ],
                        description: "",
                        entityId: "7vIwTsk001",
                        groupBy: null,
                        groupOrder: [],
                        icon: "grid",
                        id: "open-tasks",
                        order: 10,
                        pageSize: 30,
                        source: {
                            blockType: null,
                            entityType: "document",
                            filters: [],
                            pathPrefix: "Tasks",
                            sorts: [],
                            target: "entities",
                        },
                        title: "Open tasks",
                        viewSpec: "0.1.0",
                        viewType: "table",
                    },
                ],
                id: "task-tracker",
            },
        ],
        "task-tracker:open-tasks"
    );
    assert.ok(resolvedView);
    const refSpec = {
        ...createStarterQueryTableSpec(),
        columns: [],
        entityType: "",
        linksTo: "self",
        sorts: [],
        viewRef: "task-tracker:open-tasks",
    };
    const merged = compileQueryTableSpec(refSpec, {
        baseViewSpec: resolvedView,
        selfEntityId: "4pRj000001",
    });
    assert.equal(merged.title, "Open tasks");
    assert.equal(merged.columns.length, 2);
    assert.deepEqual(merged.query.selectBlockFields, [
        { blockDirective: "properties", fields: ["status"] },
    ]);
});

test("query_table_model preserves quoted scalar provenance and keeps mixed in-lists uniformly typed as string", () => {
    const queryBlock = {
        children: [
            { arguments: [{ kind: "bare", value: "entities" }], kind: "field", name: "target" },
            {
                arguments: [
                    { kind: "bare", value: "properties.tier" },
                    { kind: "bare", value: "in" },
                    { kind: "quoted", value: "1" },
                    { kind: "quoted", value: "2" },
                    { kind: "quoted", value: "A" },
                ],
                kind: "field",
                name: "where",
            },
            {
                arguments: [
                    { kind: "bare", value: "properties.bare_mixed" },
                    { kind: "bare", value: "in" },
                    { kind: "bare", value: "1" },
                    { kind: "bare", value: "2" },
                    { kind: "bare", value: "A" },
                ],
                kind: "field",
                name: "where",
            },
            {
                arguments: [
                    { kind: "bare", value: "properties.mixed_prov" },
                    { kind: "bare", value: "in" },
                    { kind: "quoted", value: "1" },
                    { kind: "bare", value: "2" },
                ],
                kind: "field",
                name: "where",
            },
            {
                arguments: [
                    { kind: "bare", value: "properties.rank" },
                    { kind: "bare", value: "in" },
                    { kind: "bare", value: "1" },
                    { kind: "bare", value: "2" },
                    { kind: "bare", value: "3" },
                ],
                kind: "field",
                name: "where",
            },
            {
                arguments: [
                    { kind: "bare", value: "properties.flag_quoted" },
                    { kind: "bare", value: "eq" },
                    { kind: "quoted", value: "true" },
                ],
                kind: "field",
                name: "where",
            },
            {
                arguments: [
                    { kind: "bare", value: "properties.year_quoted" },
                    { kind: "bare", value: "eq" },
                    { kind: "quoted", value: "2026" },
                ],
                kind: "field",
                name: "where",
            },
            {
                arguments: [
                    { kind: "bare", value: "properties.code_quoted" },
                    { kind: "bare", value: "eq" },
                    { kind: "quoted", value: "1" },
                ],
                kind: "field",
                name: "where",
            },
            {
                arguments: [
                    { kind: "bare", value: "properties.flag_bare" },
                    { kind: "bare", value: "eq" },
                    { kind: "bare", value: "true" },
                ],
                kind: "field",
                name: "where",
            },
        ],
        directive: APP_TABLE_QUERY_BLOCK_DIRECTIVE,
        id: "qryProv",
        modified: "2026-12-27T00:00:00Z",
    };

    const parsed = parseQueryTableBlock(queryBlock);
    const compiled = compileQueryTableSpec(parsed);
    assert.equal(compiled.warnings.length, 0);
    assert.equal(compiled.query.filter?.kind, "and");
    const filters = compiled.query.filter?.kind === "and" ? compiled.query.filter.filters : [];
    const byField = (fieldName) =>
        filters.find((clause) => clause.kind === "field" && clause.field === fieldName);

    const quotedIn = byField("tier");
    assert.deepEqual(quotedIn?.values, ["1", "2", "A"]);
    assert.ok(quotedIn?.values?.every((item) => typeof item === "string"));

    const bareMixedIn = byField("bare_mixed");
    assert.deepEqual(bareMixedIn?.values, ["1", "2", "A"]);
    assert.ok(bareMixedIn?.values?.every((item) => typeof item === "string"));

    const mixedProvIn = byField("mixed_prov");
    assert.deepEqual(mixedProvIn?.values, ["1", "2"]);
    assert.ok(mixedProvIn?.values?.every((item) => typeof item === "string"));

    const uniformBareNumbers = byField("rank");
    assert.deepEqual(uniformBareNumbers?.values, [1, 2, 3]);
    assert.ok(uniformBareNumbers?.values?.every((item) => typeof item === "number"));

    const flagQuoted = byField("flag_quoted");
    assert.equal(flagQuoted?.value, "true");
    assert.equal(typeof flagQuoted?.value, "string");

    const yearQuoted = byField("year_quoted");
    assert.equal(yearQuoted?.value, "2026");
    assert.equal(typeof yearQuoted?.value, "string");

    const codeQuoted = byField("code_quoted");
    assert.equal(codeQuoted?.value, "1");
    assert.equal(typeof codeQuoted?.value, "string");

    const flagBare = byField("flag_bare");
    assert.equal(flagBare?.value, true);
    assert.equal(typeof flagBare?.value, "boolean");

    // Round-trip serialization preserves quoted token provenance cleanly.
    const serialized = serializeQueryTableBlock(queryBlock, parsed);
    const recompiled = compileQueryTableSpec(parseQueryTableBlock(serialized));
    const reFilters =
        recompiled.query.filter?.kind === "and" ? recompiled.query.filter.filters : [];
    const reFlagQuoted = reFilters.find(
        (clause) => clause.kind === "field" && clause.field === "flag_quoted"
    );
    const reYearQuoted = reFilters.find(
        (clause) => clause.kind === "field" && clause.field === "year_quoted"
    );
    assert.equal(reFlagQuoted?.value, "true");
    assert.equal(typeof reFlagQuoted?.value, "string");
    assert.equal(reYearQuoted?.value, "2026");
    assert.equal(typeof reYearQuoted?.value, "string");
});

test("table_markdown preserves consecutive backslash escape parity and backtick code spans across GFM round-trips", () => {
    assert.deepEqual(
        splitMarkdownTableRow("| C:\\dir\\\\ | next |"),
        ["C:\\dir\\\\", "next"],
        "even trailing backslashes with spaces must not merge adjacent columns"
    );
    assert.deepEqual(
        splitMarkdownTableRow("|C:\\dir\\\\|next|"),
        ["C:\\dir\\\\", "next"],
        "even consecutive backslashes directly before pipe must split columns"
    );
    assert.deepEqual(
        splitMarkdownTableRow("| C:\\dir\\|next |"),
        ["C:\\dir\\|next"],
        "odd backslash immediately before pipe keeps the escaped pipe inside the cell"
    );

    const sourceModel = {
        align: ["left", "left", "left"],
        caption: "",
        hasHeader: true,
        header: ["Code", "Path", "Escaped"],
        rows: [
            ["`a | b`", "C:\\dir\\", "a \\| b"],
            ["a | b", "C:\\dir\\\\", "a \\\\| b"],
        ],
        unknownMembers: [],
    };

    const exported = serializeMarkdownTable(sourceModel);
    assert.ok(
        exported.includes("`a | b`"),
        "escapeMarkdownCell must keep pipes inside backtick code spans unescaped"
    );
    assert.equal(
        exported.includes("`a \\| b`"),
        false,
        "escapeMarkdownCell must not corrupt backtick code spans with backslash-escaped pipes"
    );

    const roundTripped = parseMarkdownTable(exported);
    assert.ok(roundTripped, "exported GFM table must parse back cleanly");
    assert.equal(roundTripped.rows.length, 2);
    assert.equal(roundTripped.rows[0][0], "`a | b`");
    assert.equal(roundTripped.rows[0][1], "C:\\dir\\");
    assert.equal(roundTripped.rows[0][2], "a \\| b");
    assert.equal(roundTripped.rows[1][0], "a | b");
    assert.equal(roundTripped.rows[1][1], "C:\\dir\\\\");
    assert.equal(roundTripped.rows[1][2], "a \\\\| b");
});
