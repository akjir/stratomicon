// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure AST codec, immutable grid operations, natural-numeric sorting, and Layer 1/2 bounds
 * helpers for `app-table::table` `.nom` building blocks.
 */

export const APP_TABLE_BLOCK_DIRECTIVE = "app-table::table";
export const APP_TABLE_PLUGIN_ID = "app-table";
export const APP_TABLE_QUERY_BLOCK_DIRECTIVE = "app-table::query";
export const DEFAULT_STARTER_COLUMNS = 2;
export const DEFAULT_STARTER_ROWS = 1;
export const MAX_CAPTION_SCALARS = 512;
export const MAX_CELL_SCALARS = 16384;
export const MAX_HEADER_CELL_SCALARS = 4096;
export const MAX_TABLE_COLUMNS = 64;
export const MAX_TABLE_ROWS = 512;
export const VALID_ALIGNMENTS = Object.freeze(["left", "center", "right"]);

const FORBIDDEN_NOM_SCALAR_PATTERN =
    /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
const KNOWN_TABLE_FIELD_NAMES = new Set(["align", "caption", "header", "row"]);
const NATURAL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const VALID_ALIGNMENT_SET = new Set(VALID_ALIGNMENTS);

/**
 * @typedef {"center" | "left" | "right"} TableAlignment
 * @typedef {{
 *   align: Array<TableAlignment>,
 *   caption: string,
 *   hasHeader: boolean,
 *   header: Array<string>,
 *   rows: Array<Array<string>>,
 *   unknownMembers: Array<NomBlockMember>,
 * }} TableModel
 */

/**
 * Creates a fresh Obsidian-style starter table (`2` columns, `1` header row, `1` body row).
 * @param {{ columns?: number, hasHeader?: boolean, rows?: number }} [options] Optional dimensions.
 * @returns {TableModel}
 */
export function createStarterTableModel(options = {}) {
    const columnCount = clampInteger(options.columns ?? DEFAULT_STARTER_COLUMNS, 1, MAX_TABLE_COLUMNS);
    const rowCount = clampInteger(options.rows ?? DEFAULT_STARTER_ROWS, 0, MAX_TABLE_ROWS);
    const hasHeader = options.hasHeader !== false;
    return {
        align: fillArray(columnCount, "left"),
        caption: "",
        hasHeader,
        header: hasHeader ? fillArray(columnCount, "") : [],
        rows: Array.from({ length: rowCount }, () => fillArray(columnCount, "")),
        unknownMembers: [],
    };
}

/**
 * Deletes the column at `colIndex`, keeping at least `1` column so the table remains structurally valid.
 * @param {TableModel} model Source table model.
 * @param {number} colIndex Zero-based column index.
 * @returns {TableModel}
 */
export function deleteColumn(model, colIndex) {
    const columnCount = getColumnCount(model);
    if (columnCount <= 1 || colIndex < 0 || colIndex >= columnCount) {
        return model;
    }
    const normalized = normalizeTableGrid(model, columnCount);
    const nextAlign = normalized.align.filter((_, idx) => idx !== colIndex);
    const nextHeader = normalized.hasHeader
        ? normalized.header.filter((_, idx) => idx !== colIndex)
        : [];
    const nextRows = normalized.rows.map((row) => row.filter((_, idx) => idx !== colIndex));
    return {
        ...normalized,
        align: nextAlign,
        header: nextHeader,
        rows: nextRows,
    };
}

/**
 * Deletes the body row at `rowIndex` (keeping at least `1` row when the table is header-less).
 * @param {TableModel} model Source table model.
 * @param {number} rowIndex Zero-based body row index.
 * @returns {TableModel}
 */
export function deleteRow(model, rowIndex) {
    if (rowIndex < 0 || rowIndex >= model.rows.length) {
        return model;
    }
    if (!model.hasHeader && model.rows.length <= 1) {
        const columnCount = getColumnCount(model);
        return {
            ...model,
            rows: [fillArray(columnCount, "")],
        };
    }
    return {
        ...model,
        rows: model.rows.filter((_, idx) => idx !== rowIndex),
    };
}

/**
 * Extracts a column snapshot for clipboard copy/cut (`plugin:app-table/column`).
 * @param {TableModel} model Source table model.
 * @param {number} colIndex Zero-based column index.
 * @returns {{ align: TableAlignment, cells: Array<string>, header: string | null } | null}
 */
export function extractColumnData(model, colIndex) {
    const columnCount = getColumnCount(model);
    if (colIndex < 0 || colIndex >= columnCount) {
        return null;
    }
    const normalized = normalizeTableGrid(model, columnCount);
    return {
        align: normalized.align[colIndex] ?? "left",
        cells: normalized.rows.map((row) => String(row[colIndex] ?? "")),
        header: normalized.hasHeader ? String(normalized.header[colIndex] ?? "") : null,
    };
}

/**
 * Extracts a body row snapshot for clipboard copy/cut (`plugin:app-table/row`).
 * @param {TableModel} model Source table model.
 * @param {number} rowIndex Zero-based body row index.
 * @returns {{ cells: Array<string> } | null}
 */
export function extractRowData(model, rowIndex) {
    if (rowIndex < 0 || rowIndex >= model.rows.length) {
        return null;
    }
    const columnCount = getColumnCount(model);
    const normalized = normalizeTableGrid(model, columnCount);
    return {
        cells: [...normalized.rows[rowIndex]],
    };
}

/**
 * Inserts a populated column snapshot at `insertIndex` when below `MAX_TABLE_COLUMNS`.
 * @param {TableModel} model Source table model.
 * @param {number} insertIndex Zero-based insertion index.
 * @param {{ align?: TableAlignment, cells?: ReadonlyArray<string>, header?: string | null }} columnData Copied column data.
 * @returns {TableModel}
 */
export function insertColumnWithData(model, insertIndex, columnData) {
    const columnCount = getColumnCount(model);
    if (columnCount >= MAX_TABLE_COLUMNS || !columnData || typeof columnData !== "object") {
        return model;
    }
    const normalized = normalizeTableGrid(model, columnCount);
    const boundedIndex = clampInteger(insertIndex, 0, columnCount);
    const nextAlign = [...normalized.align];
    nextAlign.splice(boundedIndex, 0, normalizeAlignment(columnData.align ?? "left"));
    const nextHeader = normalized.hasHeader ? [...normalized.header] : [];
    if (normalized.hasHeader) {
        nextHeader.splice(
            boundedIndex,
            0,
            typeof columnData.header === "string" ? columnData.header : ""
        );
    }
    const sourceCells = Array.isArray(columnData.cells) ? columnData.cells : [];
    const nextRows = normalized.rows.map((row, rowIndex) => {
        const copy = [...row];
        copy.splice(
            boundedIndex,
            0,
            typeof sourceCells[rowIndex] === "string" ? sourceCells[rowIndex] : ""
        );
        return copy;
    });
    return {
        ...normalized,
        align: nextAlign,
        header: nextHeader,
        rows: nextRows,
    };
}

/**
 * Inserts a populated body row snapshot at `insertIndex` when below `MAX_TABLE_ROWS`.
 * @param {TableModel} model Source table model.
 * @param {number} insertIndex Zero-based insertion index.
 * @param {{ cells?: ReadonlyArray<string> }} rowData Copied row data.
 * @returns {TableModel}
 */
export function insertRowWithData(model, insertIndex, rowData) {
    if (model.rows.length >= MAX_TABLE_ROWS || !rowData || typeof rowData !== "object") {
        return model;
    }
    const columnCount = getColumnCount(model);
    const normalized = normalizeTableGrid(model, columnCount);
    const boundedIndex = clampInteger(insertIndex, 0, normalized.rows.length);
    const sourceCells = Array.isArray(rowData.cells) ? rowData.cells : [];
    const newRow = Array.from({ length: columnCount }, (_, colIdx) =>
        typeof sourceCells[colIdx] === "string" ? sourceCells[colIdx] : ""
    );
    const nextRows = normalized.rows.map((row) => [...row]);
    nextRows.splice(boundedIndex, 0, newRow);
    return {
        ...normalized,
        rows: nextRows,
    };
}

/**
 * Returns the effective rectangular column count (`>= 1`) for `model`.
 * @param {TableModel} model Table model.
 * @returns {number}
 */
export function getColumnCount(model) {
    let maxColumns = model.hasHeader ? model.header.length : 0;
    if (model.align.length > maxColumns) {
        maxColumns = model.align.length;
    }
    for (const row of model.rows) {
        if (row.length > maxColumns) {
            maxColumns = row.length;
        }
    }
    return clampInteger(Math.max(1, maxColumns), 1, MAX_TABLE_COLUMNS);
}

/**
 * Inserts a new empty column at `insertIndex` when below `MAX_TABLE_COLUMNS`.
 * @param {TableModel} model Source table model.
 * @param {number} insertIndex Target zero-based column insertion position.
 * @param {TableAlignment} [alignment] Alignment for the new column.
 * @returns {TableModel}
 */
export function insertColumn(model, insertIndex, alignment = "left") {
    const columnCount = getColumnCount(model);
    if (columnCount >= MAX_TABLE_COLUMNS) {
        return model;
    }
    const normalized = normalizeTableGrid(model, columnCount);
    const boundedIndex = clampInteger(insertIndex, 0, columnCount);
    const safeAlign = normalizeAlignment(alignment);
    const nextAlign = [...normalized.align];
    nextAlign.splice(boundedIndex, 0, safeAlign);
    const nextHeader = normalized.hasHeader ? [...normalized.header] : [];
    if (normalized.hasHeader) {
        nextHeader.splice(boundedIndex, 0, "");
    }
    const nextRows = normalized.rows.map((row) => {
        const copy = [...row];
        copy.splice(boundedIndex, 0, "");
        return copy;
    });
    return {
        ...normalized,
        align: nextAlign,
        header: nextHeader,
        rows: nextRows,
    };
}

/**
 * Inserts a new empty body row at `insertIndex` when below `MAX_TABLE_ROWS`.
 * @param {TableModel} model Source table model.
 * @param {number} insertIndex Target zero-based row insertion position.
 * @returns {TableModel}
 */
export function insertRow(model, insertIndex) {
    if (model.rows.length >= MAX_TABLE_ROWS) {
        return model;
    }
    const columnCount = getColumnCount(model);
    const boundedIndex = clampInteger(insertIndex, 0, model.rows.length);
    const nextRows = model.rows.map((row) => padRowToLength(row, columnCount));
    nextRows.splice(boundedIndex, 0, fillArray(columnCount, ""));
    return {
        ...model,
        rows: nextRows,
    };
}

/**
 * Moves column `fromIndex` to `toIndex`, preserving header, body cells, and column alignment.
 * @param {TableModel} model Source table model.
 * @param {number} fromIndex Source column index.
 * @param {number} toIndex Target column index.
 * @returns {TableModel}
 */
export function moveColumn(model, fromIndex, toIndex) {
    const columnCount = getColumnCount(model);
    if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        fromIndex >= columnCount ||
        toIndex < 0 ||
        toIndex >= columnCount
    ) {
        return model;
    }
    const normalized = normalizeTableGrid(model, columnCount);
    const moveInList = (list) => {
        const copy = [...list];
        const [moved] = copy.splice(fromIndex, 1);
        copy.splice(toIndex, 0, moved);
        return copy;
    };
    return {
        ...normalized,
        align: moveInList(normalized.align),
        header: normalized.hasHeader ? moveInList(normalized.header) : [],
        rows: normalized.rows.map(moveInList),
    };
}

/**
 * Moves body row `fromIndex` to `toIndex`.
 * @param {TableModel} model Source table model.
 * @param {number} fromIndex Source row index.
 * @param {number} toIndex Target row index.
 * @returns {TableModel}
 */
export function moveRow(model, fromIndex, toIndex) {
    if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        fromIndex >= model.rows.length ||
        toIndex < 0 ||
        toIndex >= model.rows.length
    ) {
        return model;
    }
    const nextRows = model.rows.map((row) => [...row]);
    const [moved] = nextRows.splice(fromIndex, 1);
    nextRows.splice(toIndex, 0, moved);
    return {
        ...model,
        rows: nextRows,
    };
}

/**
 * Normalizes one alignment token into `"left" | "center" | "right"`.
 * @param {unknown} raw Raw alignment token.
 * @returns {TableAlignment}
 */
export function normalizeAlignment(raw) {
    const candidate = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    return VALID_ALIGNMENT_SET.has(/** @type {TableAlignment} */ (candidate))
        ? /** @type {TableAlignment} */ (candidate)
        : "left";
}

/**
 * Decodes an `app-table::table` `NomBlock` into a normalized `TableModel` while preserving
 * unknown fields/sub-blocks (`NOM-EXT-001`) and optional header-less structure.
 * @param {NomBlock | null | undefined} block Source block AST.
 * @param {{ expandFreshDefault?: boolean }} [options] Decode options.
 * @returns {TableModel}
 */
export function parseTableBlock(block, options = {}) {
    const children = Array.isArray(block?.children) ? block.children : [];
    const isUnsavedEmptyScaffold =
        Boolean(options.expandFreshDefault) &&
        (block?.modified === null || block?.modified === undefined) &&
        children.length === 0;
    if (isUnsavedEmptyScaffold) {
        return createStarterTableModel();
    }

    let caption = "";
    let hasHeader = false;
    /** @type {Array<string>} */
    let header = [];
    /** @type {Array<TableAlignment>} */
    let align = [];
    /** @type {Array<Array<string>>} */
    const rows = [];
    /** @type {Array<NomBlockMember>} */
    const unknownMembers = [];

    for (const member of children) {
        if (!member || member.kind !== "field") {
            if (member) {
                unknownMembers.push(cloneBlockMember(member));
            }
            continue;
        }
        const args = Array.isArray(member.arguments) ? member.arguments : [];
        if (member.name === "caption" && caption.length === 0) {
            caption = typeof args[0]?.value === "string" ? args[0].value : "";
        } else if (member.name === "header" && !hasHeader) {
            hasHeader = true;
            header = args
                .slice(0, MAX_TABLE_COLUMNS)
                .map((arg) => (typeof arg?.value === "string" ? arg.value : ""));
        } else if (member.name === "align" && align.length === 0) {
            align = args
                .slice(0, MAX_TABLE_COLUMNS)
                .map((arg) => normalizeAlignment(arg?.value));
        } else if (member.name === "row" && rows.length < MAX_TABLE_ROWS) {
            rows.push(
                args
                    .slice(0, MAX_TABLE_COLUMNS)
                    .map((arg) => (typeof arg?.value === "string" ? arg.value : ""))
            );
        } else if (!KNOWN_TABLE_FIELD_NAMES.has(member.name)) {
            unknownMembers.push(cloneBlockMember(member));
        }
    }

    const columnCount = computeRawColumnCount(hasHeader ? header : [], align, rows);
    return {
        align: padAlignToLength(align, columnCount),
        caption,
        hasHeader,
        header: hasHeader ? padRowToLength(header, columnCount) : [],
        rows: rows.map((row) => padRowToLength(row, columnCount)),
        unknownMembers,
    };
}

/**
 * Strips Layer 1 forbidden control/BiDi scalars and clamps Unicode scalar length cleanly.
 * @param {unknown} raw Candidate cell or caption text.
 * @param {number} maxScalars Maximum allowed Unicode scalar count.
 * @returns {string}
 */
export function sanitizeTableText(raw, maxScalars) {
    const normalized = String(raw ?? "")
        .replace(/\r\n?/g, "\n")
        .replace(FORBIDDEN_NOM_SCALAR_PATTERN, "");
    return clampUnicodeScalars(normalized, maxScalars);
}

/**
 * Serializes `model` back into a valid `app-table::table` `NomBlock`, preserving `id`,
 * `directive`, `modified`, and unknown members (`NOM-EXT-001`).
 * @param {NomBlock} originalBlock Original block AST node.
 * @param {TableModel} model Updated table model.
 * @returns {NomBlock}
 */
export function serializeTableBlock(originalBlock, model) {
    const columnCount = getColumnCount(model);
    const normalized = normalizeTableGrid(model, columnCount);
    /** @type {Array<NomBlockMember>} */
    const nextChildren = [];

    const safeCaption = sanitizeTableText(normalized.caption, MAX_CAPTION_SCALARS).trim();
    if (safeCaption.length > 0) {
        nextChildren.push({
            arguments: [{ kind: "quoted", value: safeCaption }],
            kind: "field",
            name: "caption",
        });
    }

    if (normalized.hasHeader) {
        nextChildren.push({
            arguments: normalized.header.map((cell) => ({
                kind: "quoted",
                value: sanitizeTableText(cell, MAX_HEADER_CELL_SCALARS),
            })),
            kind: "field",
            name: "header",
        });
    }

    if (normalized.align.some((item) => item !== "left")) {
        nextChildren.push({
            arguments: normalized.align.map((item) => ({
                kind: "bare",
                value: normalizeAlignment(item),
            })),
            kind: "field",
            name: "align",
        });
    }

    const rowLimit = Math.min(normalized.rows.length, MAX_TABLE_ROWS);
    for (let rowIndex = 0; rowIndex < rowLimit; rowIndex += 1) {
        const row = normalized.rows[rowIndex];
        nextChildren.push({
            arguments: row.map((cell) => ({
                kind: "quoted",
                value: sanitizeTableText(cell, MAX_CELL_SCALARS),
            })),
            kind: "field",
            name: "row",
        });
    }

    for (const preserved of normalized.unknownMembers) {
        nextChildren.push(cloneBlockMember(preserved));
    }

    return {
        ...originalBlock,
        children: nextChildren,
    };
}

/**
 * Returns a new model with updated caption text.
 * @param {TableModel} model Source table model.
 * @param {string} caption New caption text.
 * @returns {TableModel}
 */
export function setCaption(model, caption) {
    return {
        ...model,
        caption: sanitizeTableText(caption, MAX_CAPTION_SCALARS),
    };
}

/**
 * Returns a new model with one header or body cell updated cleanly.
 * @param {TableModel} model Source table model.
 * @param {"body" | "header"} section Target section.
 * @param {number} rowIndex Zero-based row index (ignored for `"header"`).
 * @param {number} colIndex Zero-based column index.
 * @param {string} value Raw inline cell text.
 * @returns {TableModel}
 */
export function setCellValue(model, section, rowIndex, colIndex, value) {
    const columnCount = getColumnCount(model);
    if (colIndex < 0 || colIndex >= columnCount) {
        return model;
    }
    if (section === "header") {
        if (!model.hasHeader) {
            return model;
        }
        const nextHeader = padRowToLength(model.header, columnCount);
        nextHeader[colIndex] = sanitizeTableText(value, MAX_HEADER_CELL_SCALARS);
        return {
            ...model,
            header: nextHeader,
        };
    }
    if (rowIndex < 0 || rowIndex >= model.rows.length) {
        return model;
    }
    const nextRows = model.rows.map((row, idx) => {
        if (idx !== rowIndex) {
            return row;
        }
        const copy = padRowToLength(row, columnCount);
        copy[colIndex] = sanitizeTableText(value, MAX_CELL_SCALARS);
        return copy;
    });
    return {
        ...model,
        rows: nextRows,
    };
}

/**
 * Sets horizontal alignment for column `colIndex`.
 * @param {TableModel} model Source table model.
 * @param {number} colIndex Zero-based column index.
 * @param {TableAlignment} alignment Target alignment.
 * @returns {TableModel}
 */
export function setColumnAlignment(model, colIndex, alignment) {
    const columnCount = getColumnCount(model);
    if (colIndex < 0 || colIndex >= columnCount) {
        return model;
    }
    const nextAlign = padAlignToLength(model.align, columnCount);
    nextAlign[colIndex] = normalizeAlignment(alignment);
    return {
        ...model,
        align: nextAlign,
    };
}

/**
 * Sorts body rows stably by column `colIndex` using natural numeric collation with empty cells last.
 * @param {TableModel} model Source table model.
 * @param {number} colIndex Zero-based column index.
 * @param {"asc" | "desc"} direction Sort direction.
 * @param {(rawCell: string) => string} [toDisplayText] Optional inline display-text resolver.
 * @returns {TableModel}
 */
export function sortRowsByColumn(model, colIndex, direction = "asc", toDisplayText = null) {
    const columnCount = getColumnCount(model);
    if (model.rows.length <= 1 || colIndex < 0 || colIndex >= columnCount) {
        return model;
    }
    const multiplier = direction === "desc" ? -1 : 1;
    const decorated = model.rows.map((row, index) => {
        const raw = row[colIndex] ?? "";
        const display = (typeof toDisplayText === "function" ? toDisplayText(raw) : raw).trim();
        return {
            display,
            empty: display.length === 0,
            index,
            row: [...row],
        };
    });
    decorated.sort((left, right) => {
        if (left.empty !== right.empty) {
            return left.empty ? 1 : -1;
        }
        if (left.empty && right.empty) {
            return left.index - right.index;
        }
        const cmp = NATURAL_COLLATOR.compare(left.display, right.display);
        return cmp !== 0 ? cmp * multiplier : left.index - right.index;
    });
    return {
        ...model,
        rows: decorated.map((entry) => entry.row),
    };
}

/**
 * Toggles the optional header row on or off cleanly without discarding non-empty data.
 * @param {TableModel} model Source table model.
 * @returns {TableModel}
 */
export function toggleHeaderRow(model) {
    const columnCount = getColumnCount(model);
    const normalized = normalizeTableGrid(model, columnCount);
    if (normalized.hasHeader) {
        const headerHasContent = normalized.header.some((cell) => cell.trim().length > 0);
        const nextRows =
            headerHasContent && normalized.rows.length < MAX_TABLE_ROWS
                ? [normalized.header, ...normalized.rows]
                : normalized.rows.length > 0
                  ? normalized.rows
                  : [fillArray(columnCount, "")];
        return {
            ...normalized,
            hasHeader: false,
            header: [],
            rows: nextRows,
        };
    }
    if (normalized.rows.length > 1) {
        return {
            ...normalized,
            hasHeader: true,
            header: [...normalized.rows[0]],
            rows: normalized.rows.slice(1),
        };
    }
    return {
        ...normalized,
        hasHeader: true,
        header: fillArray(columnCount, ""),
    };
}

/**
 * Clamps an integer safely into `[min, max]`.
 * @param {number} value Candidate integer.
 * @param {number} min Minimum inclusive.
 * @param {number} max Maximum inclusive.
 * @returns {number}
 */
function clampInteger(value, min, max) {
    if (!Number.isFinite(value)) {
        return min;
    }
    return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * Truncates `text` cleanly at a Unicode scalar boundary without splitting surrogate pairs.
 * @param {string} text Input string.
 * @param {number} maxScalars Maximum scalar count.
 * @returns {string}
 */
function clampUnicodeScalars(text, maxScalars) {
    if (text.length <= maxScalars) {
        return text;
    }
    let count = 0;
    let index = 0;
    while (index < text.length && count < maxScalars) {
        const codePoint = text.codePointAt(index);
        index += codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
        count += 1;
    }
    return text.slice(0, index);
}

/**
 * Deep-clones an unknown `NomBlockMember` to keep models immutable and lossless (`NOM-EXT-001`).
 * @param {NomBlockMember} member Original member.
 * @returns {NomBlockMember}
 */
function cloneBlockMember(member) {
    if (member.kind === "field") {
        return {
            arguments: Array.isArray(member.arguments)
                ? member.arguments.map((arg) => ({ kind: arg.kind, value: arg.value }))
                : [],
            kind: "field",
            name: member.name,
        };
    }
    return {
        ...member,
        children: Array.isArray(member.children) ? member.children.map(cloneBlockMember) : [],
        kind: "sub_block",
    };
}

/**
 * Computes raw rectangular width across decoded header, align, and body rows.
 * @param {Array<string>} header Decoded header cells.
 * @param {Array<TableAlignment>} align Decoded alignments.
 * @param {Array<Array<string>>} rows Decoded body rows.
 * @returns {number}
 */
function computeRawColumnCount(header, align, rows) {
    let maxColumns = Math.max(header.length, align.length);
    for (const row of rows) {
        if (row.length > maxColumns) {
            maxColumns = row.length;
        }
    }
    return clampInteger(Math.max(1, maxColumns), 1, MAX_TABLE_COLUMNS);
}

/**
 * Allocates a fresh array of length `length` filled with `value`.
 * @template T
 * @param {number} length Target length.
 * @param {T} value Fill element.
 * @returns {Array<T>}
 */
function fillArray(length, value) {
    return Array.from({ length }, () => value);
}

/**
 * Returns a copy of `model` where `align`, `header` (if enabled), and every row match `columnCount`.
 * @param {TableModel} model Source model.
 * @param {number} columnCount Exact column width.
 * @returns {TableModel}
 */
function normalizeTableGrid(model, columnCount) {
    return {
        ...model,
        align: padAlignToLength(model.align, columnCount),
        header: model.hasHeader ? padRowToLength(model.header, columnCount) : [],
        rows: model.rows.map((row) => padRowToLength(row, columnCount)),
    };
}

/**
 * Pads or truncates an alignment array to `columnCount`.
 * @param {Array<TableAlignment>} align Source alignments.
 * @param {number} columnCount Target width.
 * @returns {Array<TableAlignment>}
 */
function padAlignToLength(align, columnCount) {
    /** @type {Array<TableAlignment>} */
    const result = [];
    for (let idx = 0; idx < columnCount; idx += 1) {
        result.push(normalizeAlignment(align[idx]));
    }
    return result;
}

/**
 * Pads or truncates a cell row array to `columnCount`.
 * @param {Array<string>} row Source row.
 * @param {number} columnCount Target width.
 * @returns {Array<string>}
 */
function padRowToLength(row, columnCount) {
    /** @type {Array<string>} */
    const result = [];
    for (let idx = 0; idx < columnCount; idx += 1) {
        result.push(typeof row[idx] === "string" ? row[idx] : "");
    }
    return result;
}
