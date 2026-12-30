// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Linear-time `O(N)` GitHub Flavored Markdown (GFM) pipe-table parser and serializer supporting
 * column alignment (`:---`, `:---:`, `---:`), escaped pipes (`\|`), `<br>` multiline cells,
 * header-less export fallback, and Stratomicon `[[entityId|label]]` interlinks.
 */

import {
    MAX_CELL_SCALARS,
    MAX_HEADER_CELL_SCALARS,
    MAX_TABLE_COLUMNS,
    MAX_TABLE_ROWS,
    getColumnCount,
    normalizeAlignment,
    sanitizeTableText,
} from "./table_model.js";

const BR_TAG_PATTERN = /<br\s*\/?>/gi;
const MAX_MARKDOWN_PASTE_CHARS = 524288;
const SEPARATOR_CELL_PATTERN = /^:?-{1,}:?$/;

/**
 * @typedef {import("./table_model.js").TableAlignment} TableAlignment
 * @typedef {import("./table_model.js").TableModel} TableModel
 */

/**
 * Fast heuristic detecting whether clipboard text represents a GFM pipe table (`>= 2` lines with
 * valid alignment separator row).
 * @param {unknown} rawText Candidate clipboard text.
 * @returns {boolean}
 */
export function isMarkdownTableText(rawText) {
    if (typeof rawText !== "string" || rawText.length === 0 || rawText.length > MAX_MARKDOWN_PASTE_CHARS) {
        return false;
    }
    const lines = collectNonEmptyLines(rawText);
    if (lines.length < 2) {
        return false;
    }
    if (!lines[0].includes("|") || !lines[1].includes("|")) {
        return false;
    }
    return parseSeparatorRow(lines[1]) !== null;
}

/**
 * Parses a GitHub Flavored Markdown pipe table into a normalized `TableModel` in linear `O(N)` time.
 * Returns `null` when `rawText` is not a valid Markdown pipe table.
 * @param {unknown} rawText Raw Markdown text.
 * @returns {TableModel | null}
 */
export function parseMarkdownTable(rawText) {
    if (typeof rawText !== "string" || rawText.length === 0 || rawText.length > MAX_MARKDOWN_PASTE_CHARS) {
        return null;
    }
    const lines = collectNonEmptyLines(rawText);
    if (lines.length < 2) {
        return null;
    }
    const alignments = parseSeparatorRow(lines[1]);
    if (alignments === null) {
        return null;
    }
    const rawHeader = splitMarkdownTableRow(lines[0]).map((cell) =>
        unescapeMarkdownCell(cell, MAX_HEADER_CELL_SCALARS)
    );
    if (rawHeader.length === 0) {
        return null;
    }
    /** @type {Array<Array<string>>} */
    const rawRows = [];
    const maxLineIndex = Math.min(lines.length, MAX_TABLE_ROWS + 2);
    for (let lineIndex = 2; lineIndex < maxLineIndex; lineIndex += 1) {
        if (!lines[lineIndex].includes("|")) {
            break;
        }
        rawRows.push(
            splitMarkdownTableRow(lines[lineIndex]).map((cell) =>
                unescapeMarkdownCell(cell, MAX_CELL_SCALARS)
            )
        );
    }

    let columnCount = Math.max(rawHeader.length, alignments.length);
    for (const row of rawRows) {
        if (row.length > columnCount) {
            columnCount = row.length;
        }
    }
    columnCount = Math.min(MAX_TABLE_COLUMNS, Math.max(1, columnCount));

    const hasHeaderContent = rawHeader.some((cell) => cell.length > 0);
    const header = padStrings(rawHeader, columnCount);
    const align = Array.from({ length: columnCount }, (_, idx) =>
        normalizeAlignment(alignments[idx])
    );
    const rows = rawRows.map((row) => padStrings(row, columnCount));

    return {
        align,
        caption: "",
        hasHeader: hasHeaderContent || rows.length === 0,
        header: hasHeaderContent || rows.length === 0 ? header : [],
        rows,
        unknownMembers: [],
    };
}

/**
 * Serializes a `TableModel` into a clean, column-padded GFM pipe table string.
 * Header-less tables emit an empty GFM header row so exported Markdown remains valid GFM.
 * @param {TableModel} model Table model to serialize.
 * @param {{ resolveCellText?: ((rawCell: string) => string) | null }} [options] Optional cell text transform.
 * @returns {string}
 */
export function serializeMarkdownTable(model, options = {}) {
    const columnCount = getColumnCount(model);
    const resolveText =
        typeof options.resolveCellText === "function" ? options.resolveCellText : null;
    const encodeCell = (raw) =>
        escapeMarkdownCell(resolveText !== null ? resolveText(raw) : raw);

    const headerCells = Array.from({ length: columnCount }, (_, idx) =>
        encodeCell(model.hasHeader ? (model.header[idx] ?? "") : "")
    );
    const alignments = Array.from({ length: columnCount }, (_, idx) =>
        normalizeAlignment(model.align[idx])
    );
    const bodyRows = model.rows.map((row) =>
        Array.from({ length: columnCount }, (_, idx) => encodeCell(row[idx] ?? ""))
    );

    const widths = headerCells.map((cell, idx) => {
        const minSepWidth = alignments[idx] === "center" ? 5 : alignments[idx] === "right" ? 4 : 3;
        return Math.max(minSepWidth, cell.length);
    });
    for (const row of bodyRows) {
        for (let col = 0; col < columnCount; col += 1) {
            if (row[col].length > widths[col]) {
                widths[col] = row[col].length;
            }
        }
    }

    const lines = [
        formatMarkdownRow(headerCells, widths, alignments),
        formatSeparatorRow(widths, alignments),
    ];
    for (const row of bodyRows) {
        lines.push(formatMarkdownRow(row, widths, alignments));
    }
    return lines.join("\n");
}

/**
 * Splits a single Markdown table row on unescaped `|` delimiters while keeping `\|`,
 * consecutive backslash (`\\`) escape parity, backtick `` `code` `` spans, and Stratomicon
 * `[[id|label]]` interlinks intact.
 * @param {string} line Trimmed Markdown table line.
 * @returns {Array<string>}
 */
export function splitMarkdownTableRow(line) {
    let trimmed = line.trim();
    if (trimmed.startsWith("|")) {
        trimmed = trimmed.slice(1);
    }
    if (trimmed.endsWith("|") && !isTrailingPipeEscaped(trimmed)) {
        trimmed = trimmed.slice(0, -1);
    }

    /** @type {Array<string>} */
    const cells = [];
    let current = "";
    let inBackticks = false;
    let inWikiLink = false;
    let backslashCount = 0;
    const lastBacktickIndex = trimmed.lastIndexOf("`");
    const lastWikiCloseIndex = trimmed.lastIndexOf("]]");

    for (let index = 0; index < trimmed.length; index += 1) {
        const ch = trimmed[index];
        const next = index + 1 < trimmed.length ? trimmed[index + 1] : "";

        if (!inBackticks && ch === "\\") {
            backslashCount += 1;
            current += ch;
            continue;
        }
        if (ch === "`") {
            if (inBackticks) {
                inBackticks = false;
            } else if (backslashCount % 2 === 0 && index < lastBacktickIndex) {
                inBackticks = true;
            }
            backslashCount = 0;
            current += ch;
            continue;
        }
        if (
            !inBackticks &&
            !inWikiLink &&
            backslashCount % 2 === 0 &&
            ch === "[" &&
            next === "[" &&
            index + 1 < lastWikiCloseIndex
        ) {
            inWikiLink = true;
            backslashCount = 0;
            current += "[[";
            index += 1;
            continue;
        }
        if (!inBackticks && inWikiLink && ch === "]" && next === "]") {
            inWikiLink = false;
            backslashCount = 0;
            current += "]]";
            index += 1;
            continue;
        }
        if (!inBackticks && !inWikiLink && ch === "|") {
            if (backslashCount % 2 === 1) {
                backslashCount = 0;
                current += "|";
                continue;
            }
            backslashCount = 0;
            cells.push(current.trim());
            current = "";
            if (cells.length >= MAX_TABLE_COLUMNS) {
                return cells;
            }
            continue;
        }
        backslashCount = 0;
        current += ch;
    }
    cells.push(current.trim());
    return cells;
}

/**
 * Collects trimmed non-empty lines from raw Markdown input.
 * @param {string} rawText Input Markdown text.
 * @returns {Array<string>}
 */
function collectNonEmptyLines(rawText) {
    const rawLines = rawText.replace(/\r\n?/g, "\n").split("\n");
    /** @type {Array<string>} */
    const lines = [];
    for (const rawLine of rawLines) {
        const trimmed = rawLine.trim();
        if (trimmed.length > 0) {
            lines.push(trimmed);
        }
    }
    return lines;
}

/**
 * Escapes unescaped pipes (preserving backslash parity) and newlines for GFM pipe-table
 * serialization while leaving pipes inside backtick code spans and `[[id|label]]` links intact.
 * @param {string} rawCell Raw cell string.
 * @returns {string}
 */
function escapeMarkdownCell(rawCell) {
    const normalized = String(rawCell ?? "").replace(/\r\n?/g, "\n");
    let escaped = "";
    let inBackticks = false;
    let inWikiLink = false;
    let pendingBackslashes = 0;
    const lastBacktickIndex = normalized.lastIndexOf("`");
    const lastWikiCloseIndex = normalized.lastIndexOf("]]");

    const flushPendingBackslashes = () => {
        if (pendingBackslashes > 0) {
            escaped += "\\".repeat(pendingBackslashes);
            pendingBackslashes = 0;
        }
    };

    for (let index = 0; index < normalized.length; index += 1) {
        const ch = normalized[index];
        const next = index + 1 < normalized.length ? normalized[index + 1] : "";

        if (!inBackticks && !inWikiLink && ch === "\\") {
            pendingBackslashes += 1;
            continue;
        }
        if (ch === "`") {
            const isEscapedBacktick = !inBackticks && pendingBackslashes % 2 === 1;
            flushPendingBackslashes();
            if (inBackticks) {
                inBackticks = false;
            } else if (!isEscapedBacktick && !inWikiLink && index < lastBacktickIndex) {
                inBackticks = true;
            }
            escaped += ch;
            continue;
        }
        if (
            !inBackticks &&
            !inWikiLink &&
            pendingBackslashes % 2 === 0 &&
            ch === "[" &&
            next === "[" &&
            index + 1 < lastWikiCloseIndex
        ) {
            flushPendingBackslashes();
            inWikiLink = true;
            escaped += "[[";
            index += 1;
            continue;
        }
        if (!inBackticks && inWikiLink && ch === "]" && next === "]") {
            inWikiLink = false;
            escaped += "]]";
            index += 1;
            continue;
        }
        if (ch === "\n") {
            flushPendingBackslashes();
            escaped += "<br>";
            continue;
        }
        if (ch === "|" && !inBackticks && !inWikiLink) {
            escaped += "\\".repeat(pendingBackslashes * 2 + 1);
            pendingBackslashes = 0;
            escaped += "|";
            continue;
        }
        flushPendingBackslashes();
        escaped += ch;
    }
    flushPendingBackslashes();
    return escaped;
}

/**
 * Formats one padded GFM table row honoring column alignment padding.
 * @param {Array<string>} cells Encoded cell strings.
 * @param {Array<number>} widths Column widths.
 * @param {Array<TableAlignment>} alignments Column alignments.
 * @returns {string}
 */
function formatMarkdownRow(cells, widths, alignments) {
    const padded = cells.map((cell, idx) => {
        const width = widths[idx];
        const pad = Math.max(0, width - cell.length);
        if (alignments[idx] === "right") {
            return `${" ".repeat(pad)}${cell}`;
        }
        if (alignments[idx] === "center") {
            const leftPad = Math.floor(pad / 2);
            const rightPad = pad - leftPad;
            return `${" ".repeat(leftPad)}${cell}${" ".repeat(rightPad)}`;
        }
        return `${cell}${" ".repeat(pad)}`;
    });
    return `| ${padded.join(" | ")} |`;
}

/**
 * Formats the GFM alignment separator row (`---`, `:---:`, `---:`).
 * @param {Array<number>} widths Column widths.
 * @param {Array<TableAlignment>} alignments Column alignments.
 * @returns {string}
 */
function formatSeparatorRow(widths, alignments) {
    const parts = widths.map((width, idx) => {
        const alignment = alignments[idx];
        if (alignment === "center") {
            return `:${"-".repeat(Math.max(3, width - 2))}:`;
        }
        if (alignment === "right") {
            return `${"-".repeat(Math.max(3, width - 1))}:`;
        }
        return "-".repeat(Math.max(3, width));
    });
    return `| ${parts.join(" | ")} |`;
}

/**
 * Returns true when the final `|` character in `text` is escaped by an odd number of backslashes.
 * @param {string} text Candidate line ending with `|`.
 * @returns {boolean}
 */
function isTrailingPipeEscaped(text) {
    let slashCount = 0;
    for (let index = text.length - 2; index >= 0 && text[index] === "\\"; index -= 1) {
        slashCount += 1;
    }
    return slashCount % 2 === 1;
}

/**
 * Pads or truncates a string array to exact length `targetLength`.
 * @param {Array<string>} list Source strings.
 * @param {number} targetLength Target width.
 * @returns {Array<string>}
 */
function padStrings(list, targetLength) {
    return Array.from({ length: targetLength }, (_, idx) => list[idx] ?? "");
}

/**
 * Parses a GFM separator line (`| :--- | :---: | ---: |`) into alignments, or returns `null`.
 * @param {string} line Candidate separator line.
 * @returns {Array<TableAlignment> | null}
 */
function parseSeparatorRow(line) {
    const cells = splitMarkdownTableRow(line);
    if (cells.length === 0) {
        return null;
    }
    /** @type {Array<TableAlignment>} */
    const alignments = [];
    for (const rawCell of cells) {
        const compact = rawCell.trim();
        if (!SEPARATOR_CELL_PATTERN.test(compact)) {
            return null;
        }
        const leftColon = compact.startsWith(":");
        const rightColon = compact.endsWith(":");
        if (leftColon && rightColon) {
            alignments.push("center");
        } else if (rightColon) {
            alignments.push("right");
        } else {
            alignments.push("left");
        }
    }
    return alignments;
}

/**
 * Unescapes backslash-escaped pipes honoring consecutive backslash parity and converts `<br>` tags
 * back to newlines while clamping cell bounds.
 * @param {string} rawCell Raw split cell text.
 * @param {number} maxScalars Maximum scalar bound.
 * @returns {string}
 */
function unescapeMarkdownCell(rawCell, maxScalars) {
    const source = String(rawCell ?? "");
    let unescaped = "";
    let inBackticks = false;
    let pendingBackslashes = 0;
    const lastBacktickIndex = source.lastIndexOf("`");

    const flushPendingBackslashes = () => {
        if (pendingBackslashes > 0) {
            unescaped += "\\".repeat(pendingBackslashes);
            pendingBackslashes = 0;
        }
    };

    for (let index = 0; index < source.length; index += 1) {
        const ch = source[index];
        if (!inBackticks && ch === "\\") {
            pendingBackslashes += 1;
            continue;
        }
        if (ch === "`") {
            const isEscapedBacktick = !inBackticks && pendingBackslashes % 2 === 1;
            flushPendingBackslashes();
            if (inBackticks) {
                inBackticks = false;
            } else if (!isEscapedBacktick && index < lastBacktickIndex) {
                inBackticks = true;
            }
            unescaped += ch;
            continue;
        }
        if (!inBackticks && ch === "|" && pendingBackslashes > 0) {
            if (pendingBackslashes % 2 === 1) {
                unescaped += "\\".repeat((pendingBackslashes - 1) / 2);
            } else {
                unescaped += "\\".repeat(pendingBackslashes);
            }
            pendingBackslashes = 0;
            unescaped += "|";
            continue;
        }
        flushPendingBackslashes();
        unescaped += ch;
    }
    flushPendingBackslashes();

    return sanitizeTableText(unescaped.replace(BR_TAG_PATTERN, "\n"), maxScalars);
}
