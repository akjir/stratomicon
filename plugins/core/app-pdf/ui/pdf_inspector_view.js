// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM PDF Inspector panel shared by the `app-pdf:viewer` Right `Inspector` drawer
 * and the embedded `<stratomicon-pdf-viewer>` fallback view.
 */

import { formatByteSize, formatPageDimensions } from "./pdf_model.js";

const MAX_DISPLAYED_PAGE_ROWS = 200;

/**
 * @typedef {{
 *   error: string | null,
 *   file: {
 *     displayPath?: string,
 *     fileName: string,
 *     relativePath: string,
 *     sizeBytes: number,
 *     sourceKind?: "vault" | "system",
 *   } | null,
 *   loading: boolean,
 *   report: import("./pdf_model.js").PdfInspectionReport | null,
 *   wasmEnabled: boolean,
 * }} PdfInspectorViewState
 */

/**
 * Creates a safe-DOM PDF Inspector controller mounted into `container`.
 * @param {{
 *   container: HTMLElement,
 *   documentObject: Document,
 *   onCopySummary?: (summaryText: string) => void,
 *   onRefresh?: () => void,
 * }} options Inspector dependencies.
 */
export function createPdfInspectorController(options) {
    const { container, documentObject, onCopySummary, onRefresh } = options;
    let disposed = false;
    /** @type {PdfInspectorViewState | null} */
    let currentState = null;

    const root = documentObject.createElement("section");
    root.className = "app-pdf-drawer-panel app-pdf-inspector";
    root.setAttribute("aria-label", "PDF inspector");

    const actionsBar = documentObject.createElement("div");
    actionsBar.className = "app-pdf-drawer-actions";

    const refreshButton = documentObject.createElement("button");
    refreshButton.type = "button";
    refreshButton.className = "btn btn-subtle btn-xs";
    refreshButton.setAttribute("data-action", "refresh-inspection");
    refreshButton.textContent = "Refresh";
    const handleRefresh = () => {
        if (!disposed) {
            onRefresh?.();
        }
    };
    refreshButton.addEventListener("click", handleRefresh);

    const copyButton = documentObject.createElement("button");
    copyButton.type = "button";
    copyButton.className = "btn btn-subtle btn-xs";
    copyButton.setAttribute("data-action", "copy-inspection");
    copyButton.textContent = "Copy summary";
    const handleCopy = () => {
        if (!disposed && currentState !== null) {
            onCopySummary?.(formatInspectionSummaryText(currentState));
        }
    };
    copyButton.addEventListener("click", handleCopy);

    actionsBar.append(refreshButton, copyButton);

    const body = documentObject.createElement("div");
    body.className = "app-pdf-drawer-body";

    root.append(actionsBar, body);
    container.replaceChildren(root);

    /**
     * Re-renders the inspector content from the latest inspection state snapshot.
     * @param {PdfInspectorViewState} nextState Current inspection state.
     */
    const update = (nextState) => {
        if (disposed) {
            return;
        }
        currentState = nextState;
        const isSystemFile = nextState.file?.sourceKind === "system";
        const activePath = nextState.file?.displayPath || nextState.file?.relativePath || "";
        const hasFile = nextState.file !== null && activePath.length > 0;
        refreshButton.disabled = !hasFile || isSystemFile || !nextState.wasmEnabled || nextState.loading;
        copyButton.disabled = !hasFile || (!isSystemFile && nextState.report === null);

        const fragment = documentObject.createDocumentFragment();
        if (!hasFile) {
            fragment.appendChild(
                buildNoteBox(documentObject, "Open a PDF file to inspect its structure and metadata.")
            );
            body.replaceChildren(fragment);
            return;
        }

        const activeFile = nextState.file;
        if (isSystemFile) {
            fragment.appendChild(
                buildNoteBox(
                    documentObject,
                    "Out-of-vault system PDF opened in read-only mode. Structural WASM inspection is available for vault PDF files."
                )
            );
            fragment.appendChild(buildBasicFileSection(documentObject, activeFile));
            body.replaceChildren(fragment);
            return;
        }

        if (!nextState.wasmEnabled) {
            fragment.appendChild(
                buildNoteBox(
                    documentObject,
                    "WebAssembly is disabled in Settings -> Plugins. Enable WebAssembly to inspect PDF metadata and structure."
                )
            );
            fragment.appendChild(buildBasicFileSection(documentObject, activeFile));
            body.replaceChildren(fragment);
            return;
        }

        if (nextState.loading) {
            fragment.appendChild(buildNoteBox(documentObject, "Inspecting PDF structure via WASM..."));
            body.replaceChildren(fragment);
            return;
        }

        if (nextState.error !== null) {
            fragment.appendChild(buildNoteBox(documentObject, nextState.error, "danger"));
            fragment.appendChild(buildBasicFileSection(documentObject, activeFile));
            body.replaceChildren(fragment);
            return;
        }

        const report = nextState.report;
        if (report === null) {
            fragment.appendChild(buildNoteBox(documentObject, "No inspection report available."));
            body.replaceChildren(fragment);
            return;
        }

        fragment.appendChild(buildBadgeRow(documentObject, report));
        fragment.appendChild(buildStructureSection(documentObject, activeFile, report));
        fragment.appendChild(buildMetadataSection(documentObject, report));
        fragment.appendChild(buildPagesSection(documentObject, report));
        body.replaceChildren(fragment);
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        refreshButton.removeEventListener("click", handleRefresh);
        copyButton.removeEventListener("click", handleCopy);
        container.replaceChildren();
    };

    return {
        dispose,
        update,
    };
}

/**
 * Formats a concise plain-text inspection summary suitable for clipboard export.
 * @param {PdfInspectorViewState} state Active inspector state.
 * @returns {string}
 */
export function formatInspectionSummaryText(state) {
    const lines = [];
    if (state.file) {
        lines.push(`File: ${state.file.displayPath || state.file.relativePath}`);
        lines.push(`Size: ${formatByteSize(state.file.sizeBytes)}`);
    }
    const report = state.report;
    if (report) {
        lines.push(`Valid PDF: ${report.isValidPdf ? "Yes" : "No"}`);
        if (report.pdfVersion) {
            lines.push(`Version: PDF ${report.pdfVersion}`);
        }
        lines.push(
            `Pages: ${report.pageCount}${report.pageCountExact ? "" : " (estimated)"}`
        );
        lines.push(`Encrypted: ${report.isEncrypted ? "Yes" : "No"}`);
        lines.push(`Linearized: ${report.isLinearized ? "Yes" : "No"}`);
        lines.push(`Cross-reference: ${report.hasXrefStream ? "Compressed stream" : "Classic table"}`);
        if (report.info.title) {
            lines.push(`Title: ${report.info.title}`);
        }
        if (report.info.author) {
            lines.push(`Author: ${report.info.author}`);
        }
        if (report.info.subject) {
            lines.push(`Subject: ${report.info.subject}`);
        }
        if (report.info.keywords) {
            lines.push(`Keywords: ${report.info.keywords}`);
        }
        if (report.info.creator) {
            lines.push(`Creator: ${report.info.creator}`);
        }
        if (report.info.producer) {
            lines.push(`Producer: ${report.info.producer}`);
        }
    }
    return lines.join("\n");
}

/**
 * Appends one label-value pair to a `<dl>` metadata list.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} listElement Target `<dl>`.
 * @param {string} label Row label.
 * @param {string} value Row value.
 */
function appendDefinitionRow(documentObject, listElement, label, value) {
    const row = documentObject.createElement("div");
    row.className = "app-pdf-dl-row";
    const term = documentObject.createElement("dt");
    term.textContent = label;
    const detail = documentObject.createElement("dd");
    detail.textContent = value;
    row.append(term, detail);
    listElement.appendChild(row);
}

/**
 * Renders structural status badges summarizing the inspected PDF.
 * @param {Document} documentObject DOM document factory.
 * @param {import("./pdf_model.js").PdfInspectionReport} report Parsed inspection report.
 * @returns {HTMLElement}
 */
function buildBadgeRow(documentObject, report) {
    const row = documentObject.createElement("div");
    row.className = "app-pdf-chip-row";

    /** @type {Array<{ label: string, tone: "accent" | "danger" | "neutral" | "success" | "warn" }>} */
    const chips = [
        {
            label: report.isValidPdf ? "Valid PDF" : "Invalid PDF",
            tone: report.isValidPdf ? "success" : "danger",
        },
    ];
    if (report.pdfVersion) {
        chips.push({ label: `PDF ${report.pdfVersion}`, tone: "accent" });
    }
    const pageUnit = report.pageCount === 1 ? "page" : "pages";
    chips.push({
        label: report.pageCountExact
            ? `${report.pageCount} ${pageUnit}`
            : `${report.pageCount} ${pageUnit} (est.)`,
        tone: "neutral",
    });
    if (report.isEncrypted) {
        chips.push({ label: "Encrypted", tone: "warn" });
    }
    if (report.isLinearized) {
        chips.push({ label: "Linearized", tone: "neutral" });
    }
    if (report.hasXrefStream) {
        chips.push({ label: "XRef stream", tone: "neutral" });
    }
    chips.push({
        label: report.hasEofMarker ? "EOF marker OK" : "Missing EOF",
        tone: report.hasEofMarker ? "neutral" : "warn",
    });

    for (const chipSpec of chips) {
        const chip = documentObject.createElement("span");
        chip.className = `app-pdf-chip app-pdf-chip-${chipSpec.tone}`;
        chip.textContent = chipSpec.label;
        row.appendChild(chip);
    }
    return row;
}

/**
 * Renders basic file facts when WASM inspection is disabled or failed.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   displayPath?: string,
 *   fileName: string,
 *   relativePath: string,
 *   sizeBytes: number,
 *   sourceKind?: "vault" | "system",
 * }} activeFile Active file descriptor.
 * @returns {HTMLElement}
 */
function buildBasicFileSection(documentObject, activeFile) {
    const section = documentObject.createElement("div");
    section.className = "app-pdf-section";
    const heading = documentObject.createElement("h3");
    heading.className = "app-pdf-section-title";
    heading.textContent = "File";
    const list = documentObject.createElement("dl");
    list.className = "app-pdf-dl";
    const resolvedPath = activeFile.displayPath || activeFile.relativePath;
    appendDefinitionRow(documentObject, list, "Name", activeFile.fileName || resolvedPath);
    appendDefinitionRow(documentObject, list, "Path", resolvedPath);
    appendDefinitionRow(documentObject, list, "Size", formatByteSize(activeFile.sizeBytes));
    section.append(heading, list);
    return section;
}

/**
 * Renders the `/Info` document metadata dictionary section.
 * @param {Document} documentObject DOM document factory.
 * @param {import("./pdf_model.js").PdfInspectionReport} report Parsed inspection report.
 * @returns {HTMLElement}
 */
function buildMetadataSection(documentObject, report) {
    const section = documentObject.createElement("div");
    section.className = "app-pdf-section";
    const heading = documentObject.createElement("h3");
    heading.className = "app-pdf-section-title";
    heading.textContent = "Document metadata";

    const list = documentObject.createElement("dl");
    list.className = "app-pdf-dl";
    /** @type {Array<[string, string | null]>} */
    const fields = [
        ["Title", report.info.title],
        ["Author", report.info.author],
        ["Subject", report.info.subject],
        ["Keywords", report.info.keywords],
        ["Creator", report.info.creator],
        ["Producer", report.info.producer],
        ["Created", report.info.creationDate],
        ["Modified", report.info.modDate],
    ];
    let presentCount = 0;
    for (const [label, value] of fields) {
        if (value !== null) {
            appendDefinitionRow(documentObject, list, label, value);
            presentCount += 1;
        }
    }
    if (presentCount === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "app-pdf-muted";
        empty.textContent = "No document /Info metadata entries present.";
        section.append(heading, empty);
        return section;
    }

    section.append(heading, list);
    return section;
}

/**
 * Builds a concise status or empty-state notice box.
 * @param {Document} documentObject DOM document factory.
 * @param {string} message Notice text.
 * @param {"danger" | "neutral"} [tone] Visual tone.
 * @returns {HTMLElement}
 */
function buildNoteBox(documentObject, message, tone = "neutral") {
    const box = documentObject.createElement("div");
    box.className = tone === "danger" ? "app-pdf-banner app-pdf-banner-danger" : "app-pdf-note";
    box.textContent = message;
    return box;
}

/**
 * Renders the per-page size and rotation inventory list (bounded to `MAX_DISPLAYED_PAGE_ROWS`).
 * @param {Document} documentObject DOM document factory.
 * @param {import("./pdf_model.js").PdfInspectionReport} report Parsed inspection report.
 * @returns {HTMLElement}
 */
function buildPagesSection(documentObject, report) {
    const section = documentObject.createElement("div");
    section.className = "app-pdf-section";
    const heading = documentObject.createElement("h3");
    heading.className = "app-pdf-section-title";
    heading.textContent = "Pages";
    section.appendChild(heading);

    if (report.pages.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "app-pdf-muted";
        empty.textContent = report.pageCount > 0
            ? "Per-page geometry unavailable (estimated page count only)."
            : "No pages detected.";
        section.appendChild(empty);
        return section;
    }

    const list = documentObject.createElement("ol");
    list.className = "app-pdf-page-list";
    const limit = Math.min(report.pages.length, MAX_DISPLAYED_PAGE_ROWS);
    for (let index = 0; index < limit; index += 1) {
        const page = report.pages[index];
        const row = documentObject.createElement("li");
        row.className = "app-pdf-page-row";

        const numberSpan = documentObject.createElement("span");
        numberSpan.className = "app-pdf-page-num";
        numberSpan.textContent = `Page ${page.index}`;

        const sizeSpan = documentObject.createElement("span");
        sizeSpan.className = "app-pdf-page-dims";
        sizeSpan.textContent = formatPageDimensions(page.widthPt, page.heightPt, page.rotation);

        row.append(numberSpan, sizeSpan);
        list.appendChild(row);
    }
    section.appendChild(list);

    if (report.pages.length > limit) {
        const overflow = documentObject.createElement("p");
        overflow.className = "app-pdf-muted";
        overflow.textContent = `Showing first ${limit} of ${report.pages.length} pages.`;
        section.appendChild(overflow);
    }
    return section;
}

/**
 * Renders technical file and PDF structural properties.
 * @param {Document} documentObject DOM document factory.
 * @param {{ fileName: string, relativePath: string, sizeBytes: number }} activeFile Active file descriptor.
 * @param {import("./pdf_model.js").PdfInspectionReport} report Parsed inspection report.
 * @returns {HTMLElement}
 */
function buildStructureSection(documentObject, activeFile, report) {
    const section = documentObject.createElement("div");
    section.className = "app-pdf-section";
    const heading = documentObject.createElement("h3");
    heading.className = "app-pdf-section-title";
    heading.textContent = "Structure";

    const list = documentObject.createElement("dl");
    list.className = "app-pdf-dl";
    appendDefinitionRow(documentObject, list, "Path", activeFile.relativePath);
    appendDefinitionRow(
        documentObject,
        list,
        "Size",
        formatByteSize(report.fileSizeBytes || activeFile.sizeBytes)
    );
    appendDefinitionRow(
        documentObject,
        list,
        "Cross-reference",
        report.hasXrefStream ? "Compressed XRef stream" : "Classic xref table"
    );
    appendDefinitionRow(
        documentObject,
        list,
        "Toolkit ready",
        report.canTransform ? "Yes" : report.transformBlockReason ?? "Unavailable"
    );

    section.append(heading, list);
    return section;
}
