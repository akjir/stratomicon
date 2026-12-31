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
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Inspector dependencies.
 */
export function createPdfInspectorController(options) {
    const { container, documentObject, onCopySummary, onRefresh, ui = null } = options;
    let disposed = false;
    /** @type {PdfInspectorViewState | null} */
    let currentState = null;

    const root = documentObject.createElement("section");
    root.className = "app-pdf-drawer-panel app-pdf-inspector";
    root.setAttribute("aria-label", "PDF inspector");

    const handleRefresh = () => {
        if (!disposed) {
            onRefresh?.();
        }
    };
    const refreshButton = buildInspectorButton(documentObject, ui, {
        action: "refresh-inspection",
        label: "Refresh",
        onClick: handleRefresh,
    });

    const handleCopy = () => {
        if (!disposed && currentState !== null) {
            onCopySummary?.(formatInspectionSummaryText(currentState));
        }
    };
    const copyButton = buildInspectorButton(documentObject, ui, {
        action: "copy-inspection",
        label: "Copy summary",
        onClick: handleCopy,
    });

    const actionsBar =
        typeof ui?.components?.createToolbar === "function"
            ? ui.components.createToolbar(documentObject, {
                  className: "app-pdf-drawer-actions",
                  compact: true,
                  left: [refreshButton, copyButton],
              })
            : buildFallbackActionsBar(documentObject, refreshButton, copyButton);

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
                buildInspectorEmptyState(
                    documentObject,
                    ui,
                    "No PDF selected",
                    "Open a PDF file to inspect its structure and metadata."
                )
            );
            body.replaceChildren(fragment);
            return;
        }

        const activeFile = nextState.file;
        if (isSystemFile) {
            fragment.appendChild(
                buildNoticeBanner(
                    documentObject,
                    ui,
                    "Out-of-vault system PDF opened in read-only mode. Structural WASM inspection is available for vault PDF files.",
                    "info"
                )
            );
            fragment.appendChild(buildBasicFileSection(documentObject, ui, activeFile));
            body.replaceChildren(fragment);
            return;
        }

        if (!nextState.wasmEnabled) {
            fragment.appendChild(
                buildNoticeBanner(
                    documentObject,
                    ui,
                    "WebAssembly is disabled in Settings -> Plugins. Enable WebAssembly to inspect PDF metadata and structure.",
                    "warn"
                )
            );
            fragment.appendChild(buildBasicFileSection(documentObject, ui, activeFile));
            body.replaceChildren(fragment);
            return;
        }

        if (nextState.loading) {
            fragment.appendChild(
                buildNoticeBanner(documentObject, ui, "Inspecting PDF structure via WASM...", "info")
            );
            body.replaceChildren(fragment);
            return;
        }

        if (nextState.error !== null) {
            fragment.appendChild(buildNoticeBanner(documentObject, ui, nextState.error, "danger"));
            fragment.appendChild(buildBasicFileSection(documentObject, ui, activeFile));
            body.replaceChildren(fragment);
            return;
        }

        const report = nextState.report;
        if (report === null) {
            fragment.appendChild(
                buildInspectorEmptyState(
                    documentObject,
                    ui,
                    "No inspection report",
                    "No inspection report available."
                )
            );
            body.replaceChildren(fragment);
            return;
        }

        fragment.appendChild(buildBadgeRow(documentObject, ui, report));
        fragment.appendChild(buildStructureSection(documentObject, ui, activeFile, report));
        fragment.appendChild(buildMetadataSection(documentObject, ui, report));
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

function buildBadgeRow(documentObject, ui, report) {
    const row = documentObject.createElement("div");
    row.className = "app-pdf-chip-row";

    /** @type {Array<{ label: string, tabular?: boolean, tone: "accent" | "danger" | "neutral" | "success" | "warn" }>} */
    const chips = [
        {
            label: report.isValidPdf ? "Valid PDF" : "Invalid PDF",
            tone: report.isValidPdf ? "success" : "danger",
        },
    ];
    if (report.pdfVersion) {
        chips.push({ label: `PDF ${report.pdfVersion}`, tabular: true, tone: "accent" });
    }
    const pageUnit = report.pageCount === 1 ? "page" : "pages";
    chips.push({
        label: report.pageCountExact
            ? `${report.pageCount} ${pageUnit}`
            : `${report.pageCount} ${pageUnit} (est.)`,
        tabular: true,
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
        if (typeof ui?.components?.createBadge === "function") {
            row.appendChild(
                ui.components.createBadge(documentObject, {
                    className: "app-pdf-chip",
                    label: chipSpec.label,
                    tabular: Boolean(chipSpec.tabular),
                    tone: chipSpec.tone,
                })
            );
        } else {
            const chip = documentObject.createElement("span");
            chip.className = `app-pdf-chip app-pdf-chip-${chipSpec.tone}`;
            chip.textContent = chipSpec.label;
            row.appendChild(chip);
        }
    }
    return row;
}

function buildBasicFileSection(documentObject, ui, activeFile) {
    const section = documentObject.createElement("div");
    section.className = "app-pdf-section";
    const heading = documentObject.createElement("h3");
    heading.className = "app-pdf-section-title";
    heading.textContent = "File";
    const resolvedPath = activeFile.displayPath || activeFile.relativePath;
    const list = buildInspectorKeyValueList(documentObject, ui, [
        { label: "Name", value: activeFile.fileName || resolvedPath },
        { label: "Path", mono: true, value: resolvedPath },
        { label: "Size", tabular: true, value: formatByteSize(activeFile.sizeBytes) },
    ]);
    section.append(heading, list);
    return section;
}

function buildFallbackActionsBar(documentObject, refreshButton, copyButton) {
    const actionsBar = documentObject.createElement("div");
    actionsBar.className = "app-pdf-drawer-actions";
    actionsBar.append(refreshButton, copyButton);
    return actionsBar;
}

function buildInspectorButton(documentObject, ui, spec) {
    if (typeof ui?.components?.createButton === "function") {
        return ui.components.createButton(documentObject, {
            attrs: { "data-action": spec.action },
            label: spec.label,
            onClick: spec.onClick,
            size: "xs",
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs";
    button.setAttribute("data-action", spec.action);
    button.textContent = spec.label;
    button.addEventListener("click", spec.onClick);
    return button;
}

function buildInspectorEmptyState(documentObject, ui, title, description) {
    if (typeof ui?.components?.createEmptyState === "function") {
        return ui.components.createEmptyState(documentObject, {
            compact: true,
            description,
            title,
        });
    }
    const box = documentObject.createElement("div");
    box.className = "app-pdf-note";
    box.textContent = description;
    return box;
}

function buildInspectorKeyValueList(documentObject, ui, items) {
    if (typeof ui?.components?.createKeyValueList === "function") {
        return ui.components.createKeyValueList(documentObject, {
            className: "app-pdf-dl",
            compact: true,
            items,
        }).root;
    }
    const list = documentObject.createElement("dl");
    list.className = "app-pdf-dl";
    for (const item of items) {
        const row = documentObject.createElement("div");
        row.className = "app-pdf-dl-row";
        const term = documentObject.createElement("dt");
        term.textContent = item.label;
        const detail = documentObject.createElement("dd");
        detail.textContent = String(item.value ?? "");
        row.append(term, detail);
        list.appendChild(row);
    }
    return list;
}

function buildMetadataSection(documentObject, ui, report) {
    const section = documentObject.createElement("div");
    section.className = "app-pdf-section";
    const heading = documentObject.createElement("h3");
    heading.className = "app-pdf-section-title";
    heading.textContent = "Document metadata";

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
    /** @type {Array<UiKeyValueItem>} */
    const items = [];
    for (const [label, value] of fields) {
        if (value !== null) {
            items.push({ label, value });
        }
    }
    if (items.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "app-pdf-muted";
        empty.textContent = "No document /Info metadata entries present.";
        section.append(heading, empty);
        return section;
    }

    section.append(heading, buildInspectorKeyValueList(documentObject, ui, items));
    return section;
}

function buildNoticeBanner(documentObject, ui, message, tone) {
    if (typeof ui?.components?.createBanner === "function") {
        return ui.components.createBanner(documentObject, {
            className: `app-pdf-banner app-pdf-banner-${tone}`,
            message,
            tone,
        });
    }
    const box = documentObject.createElement("div");
    box.className = tone === "danger" ? "app-pdf-banner app-pdf-banner-danger" : "app-pdf-note";
    box.textContent = message;
    return box;
}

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

function buildStructureSection(documentObject, ui, activeFile, report) {
    const section = documentObject.createElement("div");
    section.className = "app-pdf-section";
    const heading = documentObject.createElement("h3");
    heading.className = "app-pdf-section-title";
    heading.textContent = "Structure";

    const list = buildInspectorKeyValueList(documentObject, ui, [
        { label: "Path", mono: true, value: activeFile.relativePath },
        {
            label: "Size",
            tabular: true,
            value: formatByteSize(report.fileSizeBytes || activeFile.sizeBytes),
        },
        {
            label: "Cross-reference",
            value: report.hasXrefStream ? "Compressed XRef stream" : "Classic xref table",
        },
        {
            label: "Toolkit ready",
            tone: report.canTransform ? "success" : "warn",
            value: report.canTransform ? "Yes" : report.transformBlockReason ?? "Unavailable",
        },
    ]);

    section.append(heading, list);
    return section;
}
