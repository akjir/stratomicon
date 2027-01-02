// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure domain helpers for the optional Core `app-pdf` plugin:
 * page-range parsing, removal complement, split specification planning, paper-size formatting,
 * collision-free sibling output path synthesis, Base64 codecs, and inspection normalization.
 */

export const APP_PDF_PLUGIN_ID = "app-pdf";
export const APP_PDF_VIEWER_WINDOW_TYPE_ID = "app-pdf:viewer";
export const MAX_INTERACTIVE_PAGE_CHIPS = 120;
export const MAX_SPLIT_OUTPUT_FILES = 32;
export const MAX_VAULT_BINARY_BYTES = 32 * 1024 * 1024;
export const PDF_MIME_TYPE = "application/pdf";

const BASE64_ENCODE_CHUNK_BYTES = 12288;
const PAPER_SIZE_TOLERANCE_PT = 3.5;
const POINTS_PER_MILLIMETER = 72 / 25.4;

/** @type {ReadonlyArray<{ heightPt: number, label: string, widthPt: number }>} */
const STANDARD_PAPER_SIZES = Object.freeze([
    { heightPt: 841.89, label: "A4", widthPt: 595.28 },
    { heightPt: 792, label: "Letter", widthPt: 612 },
    { heightPt: 1008, label: "Legal", widthPt: 612 },
    { heightPt: 1190.55, label: "A3", widthPt: 841.89 },
    { heightPt: 595.28, label: "A5", widthPt: 419.53 },
    { heightPt: 1224, label: "Tabloid", widthPt: 792 },
]);

/**
 * @typedef {{
 *   author: string | null,
 *   creationDate: string | null,
 *   creator: string | null,
 *   keywords: string | null,
 *   modDate: string | null,
 *   producer: string | null,
 *   subject: string | null,
 *   title: string | null,
 * }} PdfDocumentInfo
 *
 * @typedef {{
 *   heightPt: number | null,
 *   index: number,
 *   rotation: number,
 *   widthPt: number | null,
 * }} PdfPageSummary
 *
 * @typedef {{
 *   canTransform: boolean,
 *   fileSizeBytes: number,
 *   hasEofMarker: boolean,
 *   hasTrailer: boolean,
 *   hasXrefStream: boolean,
 *   info: PdfDocumentInfo,
 *   isEncrypted: boolean,
 *   isLinearized: boolean,
 *   isValidPdf: boolean,
 *   pageCount: number,
 *   pageCountExact: boolean,
 *   pages: Array<PdfPageSummary>,
 *   pdfVersion: string | null,
 *   transformBlockReason: string | null,
 * }} PdfInspectionReport
 *
 * @typedef {{
 *   page: number,
 *   rotateDelta: 0 | 90 | 180 | 270,
 * }} PdfTransformPageSpec
 */

/**
 * Generates a collision-free sibling `.pdf` vault path next to `sourceRelativePath`.
 * @param {string} sourceRelativePath Source vault-relative PDF path.
 * @param {string} rawSuffix Descriptive suffix (for example `"extract"`, `"part-01"`).
 * @param {ReadonlySet<string> | Iterable<string> | null} [existingPaths] Known vault paths to avoid.
 * @returns {string}
 */
export function buildUniqueSiblingPdfPath(sourceRelativePath, rawSuffix, existingPaths = null) {
    const normalizedSource = normalizeVaultPath(sourceRelativePath);
    const parentFolder = extractParentFolder(normalizedSource);
    const baseStem = extractFileStem(normalizedSource) || "document";
    const safeSuffix = sanitizePathSuffix(rawSuffix) || "copy";

    /** @type {Set<string>} */
    const occupiedLower = new Set();
    if (normalizedSource.length > 0) {
        occupiedLower.add(normalizedSource.toLowerCase());
    }
    if (existingPaths !== null && existingPaths !== undefined) {
        for (const existing of existingPaths) {
            if (typeof existing === "string" && existing.trim().length > 0) {
                occupiedLower.add(normalizeVaultPath(existing).toLowerCase());
            }
        }
    }

    const prefix = parentFolder.length > 0 ? `${parentFolder}/` : "";
    const firstCandidate = `${prefix}${baseStem}-${safeSuffix}.pdf`;
    if (!occupiedLower.has(firstCandidate.toLowerCase())) {
        return firstCandidate;
    }

    for (let counter = 2; counter <= 999; counter += 1) {
        const candidate = `${prefix}${baseStem}-${safeSuffix}-${counter}.pdf`;
        if (!occupiedLower.has(candidate.toLowerCase())) {
            return candidate;
        }
    }
    return `${prefix}${baseStem}-${safeSuffix}-${Date.now()}.pdf`;
}

/**
 * Filters a vault file list down to `.pdf` files sorted deterministically by `relativePath`.
 * @param {ReadonlyArray<VaultFileEntry> | null | undefined} vaultFiles Vault file inventory.
 * @returns {Array<VaultFileEntry>}
 */
export function collectVaultPdfFiles(vaultFiles) {
    if (!Array.isArray(vaultFiles)) {
        return [];
    }
    /** @type {Array<VaultFileEntry>} */
    const result = [];
    for (const entry of vaultFiles) {
        if (entry && typeof entry.relativePath === "string" && isPdfRelativePath(entry.relativePath)) {
            result.push(entry);
        }
    }
    result.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    return result;
}

/**
 * Computes the remaining 1-based pages after removing `pagesToRemove` from `1..=totalPages`.
 * Rejects empty results (removing every page in the document).
 * @param {ReadonlyArray<number>} pagesToRemove 1-based page numbers to remove.
 * @param {number} totalPages Total page count in the PDF.
 * @returns {{ error?: string, ok: boolean, pages?: Array<number> }}
 */
export function computeRemoveComplement(pagesToRemove, totalPages) {
    if (!Number.isSafeInteger(totalPages) || totalPages < 1) {
        return { error: "PDF page count is unavailable.", ok: false };
    }
    /** @type {Set<number>} */
    const removedSet = new Set();
    for (const page of pagesToRemove) {
        if (Number.isSafeInteger(page) && page >= 1 && page <= totalPages) {
            removedSet.add(page);
        }
    }
    if (removedSet.size === 0) {
        return { error: "Select at least one page to remove.", ok: false };
    }
    /** @type {Array<number>} */
    const keptPages = [];
    for (let page = 1; page <= totalPages; page += 1) {
        if (!removedSet.has(page)) {
            keptPages.push(page);
        }
    }
    if (keptPages.length === 0) {
        return { error: "Cannot remove every page from a PDF.", ok: false };
    }
    return { ok: true, pages: keptPages };
}

/**
 * Decodes a Base64 string into a `Uint8Array` without throwing on malformed input.
 * @param {string} base64Content Base64-encoded binary content.
 * @param {StratomiconGlobalObject} [globalObject] Optional realm providing `atob`.
 * @returns {Uint8Array<ArrayBuffer> | null}
 */
export function decodeBase64ToBytes(base64Content, globalObject = globalThis) {
    if (typeof base64Content !== "string") {
        return null;
    }
    const atobFn =
        typeof globalObject?.atob === "function"
            ? globalObject.atob.bind(globalObject)
            : typeof globalThis.atob === "function"
              ? globalThis.atob.bind(globalThis)
              : null;
    if (atobFn === null) {
        return null;
    }
    try {
        const binaryString = atobFn(base64Content);
        const bytes = new Uint8Array(binaryString.length);
        for (let byteIndex = 0; byteIndex < binaryString.length; byteIndex += 1) {
            bytes[byteIndex] = binaryString.charCodeAt(byteIndex);
        }
        return bytes;
    } catch {
        return null;
    }
}

/**
 * Encodes a `Uint8Array` into standard Base64 using bounded chunks safe for large binary PDFs.
 * @param {Uint8Array} bytes Binary bytes to encode.
 * @param {StratomiconGlobalObject} [globalObject] Optional realm providing `btoa`.
 * @returns {string}
 */
export function encodeBytesToBase64(bytes, globalObject = globalThis) {
    const btoaFn =
        typeof globalObject?.btoa === "function"
            ? globalObject.btoa.bind(globalObject)
            : typeof globalThis.btoa === "function"
              ? globalThis.btoa.bind(globalThis)
              : null;
    if (btoaFn === null) {
        throw new Error("Base64 encoding is unavailable in this environment.");
    }
    /** @type {Array<string>} */
    const chunks = [];
    for (let offset = 0; offset < bytes.byteLength; offset += BASE64_ENCODE_CHUNK_BYTES) {
        const slice = bytes.subarray(
            offset,
            Math.min(offset + BASE64_ENCODE_CHUNK_BYTES, bytes.byteLength)
        );
        chunks.push(btoaFn(String.fromCharCode.apply(null, /** @type {any} */ (slice))));
    }
    return chunks.join("");
}

/**
 * Extracts the basename segment from a normalized vault-relative path.
 * @param {unknown} relativePath Vault-relative file path.
 * @returns {string}
 */
export function extractFileName(relativePath) {
    const normalized = normalizeVaultPath(relativePath);
    if (normalized.length === 0) {
        return "";
    }
    const slashIndex = normalized.lastIndexOf("/");
    return slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized;
}

/**
 * Extracts the filename stem (without `.pdf` extension) from a vault-relative path.
 * @param {unknown} relativePath Vault-relative PDF path.
 * @returns {string}
 */
export function extractFileStem(relativePath) {
    const fileName = extractFileName(relativePath);
    if (fileName.toLowerCase().endsWith(".pdf")) {
        return fileName.slice(0, -4);
    }
    return fileName;
}

/**
 * Extracts the parent folder relative path (`""` at vault root).
 * @param {unknown} relativePath Vault-relative path.
 * @returns {string}
 */
export function extractParentFolder(relativePath) {
    const normalized = normalizeVaultPath(relativePath);
    const slashIndex = normalized.lastIndexOf("/");
    return slashIndex > 0 ? normalized.slice(0, slashIndex) : "";
}

/**
 * Formats a byte size into a concise Sentence-case readout (`B`, `KiB`, `MiB`).
 * @param {number} rawBytes Byte count.
 * @returns {string}
 */
export function formatByteSize(rawBytes) {
    if (!Number.isFinite(rawBytes) || rawBytes < 0) {
        return "0 B";
    }
    if (rawBytes >= 1024 * 1024) {
        return `${(rawBytes / (1024 * 1024)).toFixed(2)} MiB`;
    }
    if (rawBytes >= 1024) {
        return `${(rawBytes / 1024).toFixed(1)} KiB`;
    }
    return `${Math.floor(rawBytes)} B`;
}

/**
 * Formats a sorted list of 1-based page numbers into compact range notation (e.g. `"1-3, 5"`).
 * @param {ReadonlyArray<number>} pages 1-based page numbers.
 * @returns {string}
 */
export function formatPageRangeSummary(pages) {
    if (!Array.isArray(pages) || pages.length === 0) {
        return "";
    }
    const sorted = [...new Set(pages.filter((value) => Number.isSafeInteger(value) && value >= 1))].sort(
        (left, right) => left - right
    );
    if (sorted.length === 0) {
        return "";
    }
    /** @type {Array<string>} */
    const ranges = [];
    let start = sorted[0];
    let previous = sorted[0];
    for (let index = 1; index < sorted.length; index += 1) {
        const current = sorted[index];
        if (current === previous + 1) {
            previous = current;
            continue;
        }
        ranges.push(start === previous ? String(start) : `${start}-${previous}`);
        start = current;
        previous = current;
    }
    ranges.push(start === previous ? String(start) : `${start}-${previous}`);
    return ranges.join(", ");
}

/**
 * Formats PDF page dimensions in millimeters, matching standard paper labels (`A4`, `Letter`, etc.).
 * @param {number | null | undefined} widthPt Raw MediaBox width in PDF points.
 * @param {number | null | undefined} heightPt Raw MediaBox height in PDF points.
 * @param {number | null | undefined} [rotation] Page rotation in degrees (`0`, `90`, `180`, `270`).
 * @returns {string}
 */
export function formatPageDimensions(widthPt, heightPt, rotation = 0) {
    if (
        typeof widthPt !== "number" ||
        typeof heightPt !== "number" ||
        !Number.isFinite(widthPt) ||
        !Number.isFinite(heightPt) ||
        widthPt <= 0 ||
        heightPt <= 0
    ) {
        return "Unknown size";
    }
    const normalizedRotation = normalizeRotationDegrees(rotation);
    const swapped = normalizedRotation === 90 || normalizedRotation === 270;
    const displayWidthPt = swapped ? heightPt : widthPt;
    const displayHeightPt = swapped ? widthPt : heightPt;
    const widthMm = Math.round(displayWidthPt / POINTS_PER_MILLIMETER);
    const heightMm = Math.round(displayHeightPt / POINTS_PER_MILLIMETER);
    const orientation = displayWidthPt > displayHeightPt ? "landscape" : "portrait";
    const paperLabel = detectStandardPaperLabel(displayWidthPt, displayHeightPt);
    const baseLabel = paperLabel
        ? `${paperLabel} ${orientation} (${widthMm} × ${heightMm} mm)`
        : `${widthMm} × ${heightMm} mm`;
    return normalizedRotation !== 0 ? `${baseLabel} · ${normalizedRotation}°` : baseLabel;
}

/**
 * Extracts a bounded, privacy-safe diagnostic error code without leaking paths, URLs, or messages.
 * @param {unknown} error Caught error object or value.
 * @param {string} [fallbackCode] Semantic fallback token.
 * @returns {string}
 */
export function extractSafePdfErrorCode(error, fallbackCode = "pdf_error") {
    if (error && typeof error === "object") {
        const record = /** @type {Record<string, unknown>} */ (error);
        if (typeof record.code === "string") {
            const cleaned = record.code.trim().replace(/[^A-Za-z0-9_.:-]/g, "_");
            if (cleaned.length > 0) {
                return cleaned.slice(0, 64);
            }
        }
        if (typeof record.status === "number" && Number.isSafeInteger(record.status)) {
            return `http_${record.status}`;
        }
        if (typeof record.name === "string") {
            const cleanedName = record.name.trim().replace(/[^A-Za-z0-9_.:-]/g, "_");
            if (cleanedName.length > 0 && cleanedName !== "Error") {
                return cleanedName.slice(0, 64);
            }
        }
    }
    return fallbackCode;
}

/**
 * Verifies leading `%PDF-` magic header bytes (`0x25 0x50 0x44 0x46 0x2D`) before creating a
 * same-origin `blob:` URL for PDF rendering.
 * @param {Uint8Array | null | undefined} bytes Decoded binary bytes.
 * @returns {boolean}
 */
export function hasPdfMagicHeader(bytes) {
    return (
        bytes instanceof Uint8Array &&
        bytes.byteLength >= 5 &&
        bytes[0] === 0x25 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x44 &&
        bytes[3] === 0x46 &&
        bytes[4] === 0x2d
    );
}

/**
 * Returns false when the host WebView explicitly disables built-in PDF iframe rendering
 * (for example Linux WebKitGTK or Android WebView).
 * @param {StratomiconGlobalObject} [globalObject] Optional window/global scope.
 * @returns {boolean}
 */
export function isEmbeddedPdfPreviewSupported(globalObject = globalThis) {
    const navigatorObject = /** @type {{ pdfViewerEnabled?: unknown } | undefined} */ (
        globalObject?.navigator
    );
    if (navigatorObject && navigatorObject.pdfViewerEnabled === false) {
        return false;
    }
    return true;
}

/**
 * Returns true when `relativePath` ends with `.pdf` (case-insensitive).
 * @param {unknown} relativePath Candidate vault-relative path.
 * @returns {boolean}
 */
export function isPdfRelativePath(relativePath) {
    if (typeof relativePath !== "string") {
        return false;
    }
    return relativePath.trim().toLowerCase().endsWith(".pdf");
}

/**
 * Checks whether a Base64 string fits within `maxBytes` BEFORE decoding, preventing oversized
 * IPC or system-grant payloads from spiking memory.
 * @param {unknown} rawBase64 Candidate Base64 payload.
 * @param {number} [maxBytes] Maximum decoded binary byte ceiling.
 * @returns {boolean}
 */
export function isWithinPdfBase64Cap(rawBase64, maxBytes = MAX_VAULT_BINARY_BYTES) {
    if (typeof rawBase64 !== "string" || !Number.isFinite(maxBytes) || maxBytes < 0) {
        return false;
    }
    const maxBase64Chars = Math.ceil((maxBytes * 4) / 3) + 4;
    return rawBase64.length <= maxBase64Chars;
}

/**
 * Computes a non-negative elapsed duration in milliseconds rounded to two decimal places.
 * @param {number} startedAtMs Start timestamp from `readPdfPerfNow`.
 * @param {StratomiconGlobalObject | null | undefined} [globalObject] Optional realm providing `performance`.
 * @returns {number}
 */
export function measurePdfDurationMs(startedAtMs, globalObject = globalThis) {
    const elapsed = readPdfPerfNow(globalObject) - startedAtMs;
    if (!Number.isFinite(elapsed) || elapsed <= 0) {
        return 0;
    }
    return Math.round(elapsed * 100) / 100;
}

/**
 * Reads a monotonic high-resolution timestamp in milliseconds for `trace` performance metrics.
 * @param {StratomiconGlobalObject | null | undefined} [globalObject] Optional realm providing `performance`.
 * @returns {number}
 */
export function readPdfPerfNow(globalObject = globalThis) {
    const perf = /** @type {{ now?: () => number } | null | undefined} */ (
        globalObject?.performance ?? globalThis.performance
    );
    if (typeof perf?.now === "function") {
        return perf.now();
    }
    return Date.now();
}

/**
 * Normalizes a raw `inspect_pdf` WASM response into a strongly shaped report object.
 * @param {unknown} raw Raw JSON response returned by `invokePluginCommand("inspect_pdf")`.
 * @returns {PdfInspectionReport}
 */
export function normalizeInspectionResult(raw) {
    const record =
        raw && typeof raw === "object" ? /** @type {Record<string, unknown>} */ (raw) : {};
    const rawInfo =
        record.info && typeof record.info === "object"
            ? /** @type {Record<string, unknown>} */ (record.info)
            : {};
    const rawPages = Array.isArray(record.pages) ? record.pages : [];
    /** @type {Array<PdfPageSummary>} */
    const pages = [];
    for (let index = 0; index < rawPages.length; index += 1) {
        const entry =
            rawPages[index] && typeof rawPages[index] === "object"
                ? /** @type {Record<string, unknown>} */ (rawPages[index])
                : null;
        if (entry === null) {
            continue;
        }
        const pageNumber =
            typeof entry.page === "number" && Number.isSafeInteger(entry.page) && entry.page >= 1
                ? entry.page
                : typeof entry.index === "number" &&
                    Number.isSafeInteger(entry.index) &&
                    entry.index >= 1
                  ? entry.index
                  : index + 1;
        pages.push({
            heightPt:
                typeof entry.heightPt === "number" && Number.isFinite(entry.heightPt)
                    ? entry.heightPt
                    : null,
            index: pageNumber,
            rotation: normalizeRotationDegrees(entry.rotation),
            widthPt:
                typeof entry.widthPt === "number" && Number.isFinite(entry.widthPt)
                    ? entry.widthPt
                    : null,
        });
    }

    const rawPageCount =
        typeof record.pageCount === "number" && Number.isFinite(record.pageCount)
            ? Math.max(0, Math.floor(record.pageCount))
            : typeof record.estimatedPageCount === "number" &&
                Number.isFinite(record.estimatedPageCount)
              ? Math.max(0, Math.floor(record.estimatedPageCount))
              : pages.length;

    const rawByteLength =
        typeof record.byteLength === "number" && Number.isFinite(record.byteLength)
            ? record.byteLength
            : typeof record.fileSizeBytes === "number" && Number.isFinite(record.fileSizeBytes)
              ? record.fileSizeBytes
              : 0;

    return {
        canTransform: Boolean(record.canTransform),
        fileSizeBytes: Math.max(0, Math.floor(rawByteLength)),
        hasEofMarker: Boolean(record.hasEofMarker),
        hasTrailer: Boolean(record.hasTrailer),
        hasXrefStream: Boolean(record.hasXrefStream),
        info: {
            author: readOptionalText(rawInfo.author),
            creationDate: readOptionalText(rawInfo.creationDate),
            creator: readOptionalText(rawInfo.creator),
            keywords: readOptionalText(rawInfo.keywords),
            modDate: readOptionalText(rawInfo.modDate),
            producer: readOptionalText(rawInfo.producer),
            subject: readOptionalText(rawInfo.subject),
            title: readOptionalText(rawInfo.title),
        },
        isEncrypted: Boolean(record.isEncrypted),
        isLinearized: Boolean(record.isLinearized),
        isValidPdf: Boolean(record.isValidPdf),
        pageCount: rawPageCount,
        pageCountExact: Boolean(record.pageCountExact),
        pages,
        pdfVersion: readOptionalText(record.pdfVersion),
        transformBlockReason:
            readOptionalText(record.transformBlockedReason) ??
            readOptionalText(record.transformBlockReason),
    };
}

/**
 * Normalizes any rotation value into `0 | 90 | 180 | 270`.
 * @param {unknown} value Candidate rotation in degrees.
 * @returns {0 | 90 | 180 | 270}
 */
export function normalizeRotationDegrees(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        return 0;
    }
    const normalized = (((Math.round(value) % 360) + 360) % 360);
    if (normalized === 90 || normalized === 180 || normalized === 270) {
        return normalized;
    }
    return 0;
}

/**
 * Parses a human-entered page-range specification (for example `"1, 3-5, 8"`, `"all"`, `"odd"`,
 * `"even"`, `"last"`, or reverse ranges like `"5-1"`).
 * @param {string} expression User page-range text.
 * @param {number} totalPages Total page count in the PDF.
 * @param {{ allowDuplicates?: boolean }} [options] Parsing options.
 * @returns {{ error?: string, ok: boolean, pages?: Array<number> }}
 */
export function parsePageRanges(expression, totalPages, options = {}) {
    if (!Number.isSafeInteger(totalPages) || totalPages < 1) {
        return { error: "PDF page count is unavailable.", ok: false };
    }
    const raw = typeof expression === "string" ? expression.trim() : "";
    if (raw.length === 0) {
        return { error: "Enter at least one page or range (for example 1, 3-5).", ok: false };
    }

    const allowDuplicates = Boolean(options.allowDuplicates);
    /** @type {Array<number>} */
    const result = [];
    /** @type {Set<number>} */
    const seen = new Set();

    const appendPage = (pageNumber) => {
        if (!allowDuplicates && seen.has(pageNumber)) {
            return;
        }
        seen.add(pageNumber);
        result.push(pageNumber);
    };

    const tokens = raw
        .split(",")
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0);
    if (tokens.length === 0) {
        return { error: "Enter at least one page or range (for example 1, 3-5).", ok: false };
    }

    for (const token of tokens) {
        const lower = token.toLowerCase();
        if (lower === "all") {
            for (let page = 1; page <= totalPages; page += 1) {
                appendPage(page);
            }
            continue;
        }
        if (lower === "odd") {
            for (let page = 1; page <= totalPages; page += 2) {
                appendPage(page);
            }
            continue;
        }
        if (lower === "even") {
            for (let page = 2; page <= totalPages; page += 2) {
                appendPage(page);
            }
            continue;
        }
        if (lower === "last") {
            appendPage(totalPages);
            continue;
        }

        const dashIndex = token.indexOf("-");
        if (dashIndex >= 0) {
            const leftText = token.slice(0, dashIndex).trim();
            const rightText = token.slice(dashIndex + 1).trim();
            const startPage = parsePageEndpoint(leftText, totalPages);
            const endPage = parsePageEndpoint(rightText, totalPages);
            if (startPage === null || endPage === null) {
                return {
                    error: `Invalid page range "${token}". Use pages between 1 and ${totalPages}.`,
                    ok: false,
                };
            }
            const step = startPage <= endPage ? 1 : -1;
            for (let page = startPage; ; page += step) {
                appendPage(page);
                if (page === endPage) {
                    break;
                }
            }
            continue;
        }

        const singlePage = parsePageEndpoint(token, totalPages);
        if (singlePage === null) {
            return {
                error: `Invalid page number "${token}". Use pages between 1 and ${totalPages}.`,
                ok: false,
            };
        }
        appendPage(singlePage);
    }

    if (result.length === 0) {
        return { error: "No matching pages found for the selected range.", ok: false };
    }
    return { ok: true, pages: result };
}

/**
 * Plans one or more split output page chunks from either fixed chunk size (`every`) or
 * semicolon/newline-separated custom ranges (`ranges`), enforcing `MAX_SPLIT_OUTPUT_FILES`.
 * @param {"every" | "ranges"} mode Split mode.
 * @param {string | number} rawSpec Chunk size `N` or semicolon/newline range list.
 * @param {number} totalPages Total page count in the PDF.
 * @returns {{ chunks?: Array<{ label: string, pages: Array<number>, suffix: string }>, error?: string, ok: boolean }}
 */
export function parseSplitSpec(mode, rawSpec, totalPages) {
    if (!Number.isSafeInteger(totalPages) || totalPages < 1) {
        return { error: "PDF page count is unavailable.", ok: false };
    }

    if (mode === "every") {
        const chunkSize = Number.parseInt(String(rawSpec ?? "").trim(), 10);
        if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
            return { error: "Pages per file must be a whole number of at least 1.", ok: false };
        }
        const totalParts = Math.ceil(totalPages / chunkSize);
        if (totalParts > MAX_SPLIT_OUTPUT_FILES) {
            return {
                error: `Splitting into ${totalParts} files exceeds the ${MAX_SPLIT_OUTPUT_FILES}-file limit. Increase pages per file or use custom ranges.`,
                ok: false,
            };
        }
        /** @type {Array<{ label: string, pages: Array<number>, suffix: string }>} */
        const chunks = [];
        for (let start = 1, partIndex = 1; start <= totalPages; start += chunkSize, partIndex += 1) {
            const end = Math.min(totalPages, start + chunkSize - 1);
            /** @type {Array<number>} */
            const pages = [];
            for (let page = start; page <= end; page += 1) {
                pages.push(page);
            }
            const padded = String(partIndex).padStart(2, "0");
            chunks.push({
                label: start === end ? `Page ${start}` : `Pages ${start}-${end}`,
                pages,
                suffix: `part-${padded}`,
            });
        }
        return { chunks, ok: true };
    }

    const rawText = String(rawSpec ?? "").trim();
    if (rawText.length === 0) {
        return {
            error: "Enter ranges separated by semicolons or lines (for example 1-3; 4-6).",
            ok: false,
        };
    }
    const groups = rawText
        .split(/[;\n]+/)
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0);
    if (groups.length === 0) {
        return { error: "Enter at least one page range group.", ok: false };
    }
    if (groups.length > MAX_SPLIT_OUTPUT_FILES) {
        return {
            error: `Split supports at most ${MAX_SPLIT_OUTPUT_FILES} output files per action.`,
            ok: false,
        };
    }

    /** @type {Array<{ label: string, pages: Array<number>, suffix: string }>} */
    const chunks = [];
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
        const parsed = parsePageRanges(groups[groupIndex], totalPages, { allowDuplicates: false });
        if (!parsed.ok) {
            return { error: `Part ${groupIndex + 1}: ${parsed.error}`, ok: false };
        }
        const padded = String(groupIndex + 1).padStart(2, "0");
        chunks.push({
            label: `Part ${groupIndex + 1} (${formatPageRangeSummary(parsed.pages)})`,
            pages: parsed.pages,
            suffix: `part-${padded}`,
        });
    }
    return { chunks, ok: true };
}

/**
 * Computes previous/next sibling PDF paths relative to `currentRelativePath`.
 * @param {ReadonlyArray<VaultFileEntry>} siblings Ordered sibling PDF entries.
 * @param {string} currentRelativePath Active PDF relative path.
 * @returns {{ currentIndex: number, nextPath: string | null, previousPath: string | null, totalCount: number }}
 */
export function resolveSiblingNavigation(siblings, currentRelativePath) {
    if (!Array.isArray(siblings) || siblings.length === 0) {
        return { currentIndex: -1, nextPath: null, previousPath: null, totalCount: 0 };
    }
    const currentIndex = siblings.findIndex((entry) => entry.relativePath === currentRelativePath);
    if (currentIndex < 0) {
        return {
            currentIndex: -1,
            nextPath: null,
            previousPath: null,
            totalCount: siblings.length,
        };
    }
    return {
        currentIndex,
        nextPath: currentIndex + 1 < siblings.length ? siblings[currentIndex + 1].relativePath : null,
        previousPath: currentIndex > 0 ? siblings[currentIndex - 1].relativePath : null,
        totalCount: siblings.length,
    };
}

/**
 * Detects a standard paper size label matching `(widthPt, heightPt)` in either orientation.
 * @param {number} widthPt Width in PDF points.
 * @param {number} heightPt Height in PDF points.
 * @returns {string | null}
 */
function detectStandardPaperLabel(widthPt, heightPt) {
    const shortSide = Math.min(widthPt, heightPt);
    const longSide = Math.max(widthPt, heightPt);
    for (const paper of STANDARD_PAPER_SIZES) {
        if (
            Math.abs(shortSide - paper.widthPt) <= PAPER_SIZE_TOLERANCE_PT &&
            Math.abs(longSide - paper.heightPt) <= PAPER_SIZE_TOLERANCE_PT
        ) {
            return paper.label;
        }
    }
    return null;
}

/**
 * Normalizes a vault-relative path with forward slashes and no leading/trailing slashes.
 * @param {unknown} relativePath Raw path string.
 * @returns {string}
 */
function normalizeVaultPath(relativePath) {
    if (typeof relativePath !== "string") {
        return "";
    }
    return relativePath.replace(/\\/g, "/").trim().replace(/^\/+|\/+$/g, "");
}

/**
 * Parses one endpoint of a page range (`"last"` or 1-based integer within `1..=totalPages`).
 * @param {string} rawToken Trimmed endpoint token.
 * @param {number} totalPages Maximum valid page index.
 * @returns {number | null}
 */
function parsePageEndpoint(rawToken, totalPages) {
    if (rawToken.toLowerCase() === "last") {
        return totalPages;
    }
    if (!/^\d+$/.test(rawToken)) {
        return null;
    }
    const parsed = Number.parseInt(rawToken, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > totalPages) {
        return null;
    }
    return parsed;
}

/**
 * Reads an optional non-empty string field from a WASM response record.
 * @param {unknown} value Candidate JSON value.
 * @returns {string | null}
 */
function readOptionalText(value) {
    if (typeof value !== "string") {
        return null;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

/**
 * Sanitizes an output filename suffix into a safe path-segment slug.
 * @param {unknown} rawSuffix User or default suffix.
 * @returns {string}
 */
function sanitizePathSuffix(rawSuffix) {
    if (typeof rawSuffix !== "string") {
        return "";
    }
    return rawSuffix
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48);
}
