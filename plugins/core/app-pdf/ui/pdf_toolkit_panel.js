// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM single-PDF toolkit panel shared by the `app-pdf:viewer` Right `Tools` drawer
 * and the embedded `<stratomicon-pdf-viewer>` fallback view.
 *
 * All transforms are strictly non-destructive: WASM plans structural slices (`plan_pdf_transform`),
 * JS splices binary streams (`assemblePdfFromPlan`), and the result is written to a new
 * collision-free sibling `.pdf` vault file via `context.files.createBinaryVaultFile`.
 */

import { assemblePdfFromPlan } from "./pdf_assembler.js";
import {
    APP_PDF_PLUGIN_ID,
    MAX_INTERACTIVE_PAGE_CHIPS,
    MAX_SPLIT_OUTPUT_FILES,
    MAX_VAULT_BINARY_BYTES,
    buildUniqueSiblingPdfPath,
    computeRemoveComplement,
    encodeBytesToBase64,
    extractFileName,
    extractSafePdfErrorCode,
    formatByteSize,
    formatPageRangeSummary,
    measurePdfDurationMs,
    normalizeRotationDegrees,
    parsePageRanges,
    parseSplitSpec,
    readPdfPerfNow,
} from "./pdf_model.js";
import { readVaultPdfBytes } from "./pdf_source_loader.js";

/**
 * @typedef {"extract" | "metadata" | "reorder" | "split"} ToolkitTabId
 * @typedef {{
 *   pageCount: number,
 *   relativePath: string,
 *   sizeBytes: number,
 * }} CreatedPdfRecord
 * @typedef {{
 *   error: string | null,
 *   file: {
 *     displayPath?: string,
 *     fileName: string,
 *     grantToken?: string | null,
 *     relativePath: string,
 *     sizeBytes: number,
 *     sourceKind?: "vault" | "system",
 *   } | null,
 *   loading: boolean,
 *   report: import("./pdf_model.js").PdfInspectionReport | null,
 *   wasmEnabled: boolean,
 * }} PdfToolkitInputState
 */

/**
 * Creates a safe-DOM PDF toolkit controller mounted into `container`.
 * @param {{
 *   container: HTMLElement,
 *   documentObject: Document,
 *   files?: Readonly<PluginFilesApi> | null,
 *   getKnownVaultPaths?: () => ReadonlyArray<string>,
 *   getVaultEpoch?: () => number | null,
 *   globalObject?: StratomiconGlobalObject,
 *   log?: Readonly<PluginLogApi> | null,
 *   notify?: ((message: string, tone?: string) => void) | null,
 *   onFileCreated?: ((record: CreatedPdfRecord) => void) | null,
 *   onOpenCreatedFile?: ((relativePath: string) => void) | null,
 *   onOpenExternally?: ((relativePath: string) => void) | null,
 *   onRevealFile?: ((relativePath: string) => void) | null,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Toolkit dependencies.
 */
export function createPdfToolkitController(options) {
    const { container, documentObject, ui = null } = options;
    const globalObject = options.globalObject ?? globalThis;

    let activeTab = /** @type {ToolkitTabId} */ ("extract");
    let busy = false;
    let disposed = false;
    let hasRendered = false;
    let operationGeneration = 0;
    let activeSourceKey = "";
    let lastReportPageCount = -1;
    /** @type {PdfToolkitInputState} */
    let inputState = {
        error: null,
        file: null,
        loading: false,
        report: null,
        wasmEnabled: false,
    };

    // Per-file editable form state preserved across harmless redraws.
    let extractRangeText = "";
    let extractSuffixText = "";
    let splitMode = /** @type {"every" | "ranges"} */ ("every");
    let splitEveryValue = "1";
    let splitRangesText = "";
    /** @type {Array<{ page: number, rotateDelta: 0 | 90 | 180 | 270 }>} */
    let reorderEntries = [];
    let reorderExpressionText = "";
    let metadataFields = {
        author: "",
        creator: "",
        keywords: "",
        subject: "",
        title: "",
    };
    let statusMessage = "";
    /** @type {Array<CreatedPdfRecord>} */
    let createdFiles = [];

    /** @type {Array<() => void>} */
    let tabDisposers = [];

    const root = documentObject.createElement("section");
    root.className = "app-pdf-drawer-panel app-pdf-toolkit";
    root.setAttribute("aria-label", "PDF tools");

    /** @type {Array<{ id: ToolkitTabId, label: string }>} */
    const tabSpecs = [
        { id: "extract", label: "Extract & remove" },
        { id: "split", label: "Split" },
        { id: "reorder", label: "Rotate & reorder" },
        { id: "metadata", label: "Metadata" },
    ];
    /** @type {Set<string>} */
    const validTabIds = new Set(tabSpecs.map((spec) => spec.id));
    /** @type {Array<() => void>} */
    const staticDisposers = [];

    const tabsControl = buildToolkitTabs(documentObject, ui, {
        activeId: activeTab,
        onChange: (nextTabId) => {
            if (disposed || !validTabIds.has(nextTabId)) {
                return;
            }
            if (busy) {
                tabsControl.setActiveId(activeTab);
                return;
            }
            if (activeTab !== nextTabId) {
                activeTab = /** @type {ToolkitTabId} */ (nextTabId);
                renderPanel();
            }
        },
        signal: options.signal ?? undefined,
        tabs: tabSpecs,
    });
    staticDisposers.push(() => tabsControl.dispose());

    const statusBox = documentObject.createElement("div");
    statusBox.className = "app-pdf-status-host";
    statusBox.hidden = true;

    const panelBody = documentObject.createElement("div");
    panelBody.className = "app-pdf-drawer-body";

    const resultsSection = documentObject.createElement("div");
    resultsSection.className = "app-pdf-results";
    resultsSection.hidden = true;

    root.append(tabsControl.root, statusBox, panelBody, resultsSection);
    container.replaceChildren(root);

    const isStale = (capturedGeneration, capturedEpoch, capturedSourceKey) => {
        if (disposed || options.signal?.aborted || capturedGeneration !== operationGeneration) {
            return true;
        }
        if (activeSourceKey !== capturedSourceKey) {
            return true;
        }
        if (capturedEpoch !== null && typeof options.getVaultEpoch === "function") {
            return (options.getVaultEpoch() ?? null) !== capturedEpoch;
        }
        return false;
    };

    const clearTabDisposers = () => {
        for (const disposeListener of tabDisposers) {
            disposeListener();
        }
        tabDisposers = [];
    };

    const bindListener = (element, eventName, handler) => {
        element.addEventListener(eventName, handler);
        tabDisposers.push(() => element.removeEventListener(eventName, handler));
    };

    const setStatus = (message, tone = "info") => {
        statusMessage = message;
        if (message.length === 0) {
            statusBox.replaceChildren();
            statusBox.hidden = true;
            return;
        }
        statusBox.replaceChildren(buildToolkitBanner(documentObject, ui, message, tone));
        statusBox.hidden = false;
    };

    const resetFormStateForFile = (report) => {
        const pageCount = report?.pageCount ?? 0;
        extractRangeText = pageCount > 0 ? (pageCount === 1 ? "1" : `1-${pageCount}`) : "";
        extractSuffixText = "";
        splitMode = "every";
        splitEveryValue = pageCount >= 2 ? String(Math.ceil(pageCount / 2)) : "1";
        splitRangesText = pageCount >= 2 ? `1-${Math.ceil(pageCount / 2)}; ${Math.ceil(pageCount / 2) + 1}-${pageCount}` : "1";
        reorderEntries = buildInitialReorderEntries(pageCount);
        reorderExpressionText = pageCount > 0 ? `1-${pageCount}` : "";
        metadataFields = {
            author: report?.info?.author ?? "",
            creator: report?.info?.creator ?? "",
            keywords: report?.info?.keywords ?? "",
            subject: report?.info?.subject ?? "",
            title: report?.info?.title ?? "",
        };
    };

    const renderResults = () => {
        if (createdFiles.length === 0) {
            resultsSection.hidden = true;
            resultsSection.replaceChildren();
            return;
        }
        resultsSection.hidden = false;
        const fragment = documentObject.createDocumentFragment();
        const heading = documentObject.createElement("h3");
        heading.className = "app-pdf-section-title";
        heading.textContent = `Created files (${createdFiles.length})`;
        fragment.appendChild(heading);

        const list = documentObject.createElement("ul");
        list.className = "app-pdf-result-list";
        for (const item of createdFiles) {
            const row = documentObject.createElement("li");
            row.className = "app-pdf-result-row";

            const infoCol = documentObject.createElement("div");
            infoCol.className = "app-pdf-result-info";
            const nameNode = documentObject.createElement("span");
            nameNode.className = "app-pdf-result-name";
            nameNode.textContent = extractFileName(item.relativePath);
            nameNode.title = item.relativePath;

            const metaNode = documentObject.createElement("span");
            metaNode.className = "app-pdf-result-meta";
            const pageLabel = item.pageCount === 1 ? "1 page" : `${item.pageCount} pages`;
            metaNode.textContent = `${pageLabel} · ${formatByteSize(item.sizeBytes)}`;
            infoCol.append(nameNode, metaNode);

            const actions = documentObject.createElement("div");
            actions.className = "app-pdf-result-actions";

            if (typeof options.onOpenCreatedFile === "function") {
                const openButton = documentObject.createElement("button");
                openButton.type = "button";
                openButton.className = "btn btn-primary btn-xs";
                openButton.setAttribute("data-action", "open-created-pdf");
                openButton.textContent = "Open";
                bindListener(openButton, "click", () => {
                    options.onOpenCreatedFile?.(item.relativePath);
                });
                actions.appendChild(openButton);
            }

            if (typeof options.onRevealFile === "function") {
                const revealButton = documentObject.createElement("button");
                revealButton.type = "button";
                revealButton.className = "btn btn-xs";
                revealButton.setAttribute("data-action", "reveal-created-pdf");
                revealButton.textContent = "Reveal";
                bindListener(revealButton, "click", () => {
                    options.onRevealFile?.(item.relativePath);
                });
                actions.appendChild(revealButton);
            }

            if (typeof options.onOpenExternally === "function") {
                const externalButton = documentObject.createElement("button");
                externalButton.type = "button";
                externalButton.className = "btn btn-xs";
                externalButton.setAttribute("data-action", "external-created-pdf");
                externalButton.textContent = "External";
                bindListener(externalButton, "click", () => {
                    options.onOpenExternally?.(item.relativePath);
                });
                actions.appendChild(externalButton);
            }

            row.append(infoCol, actions);
            list.appendChild(row);
        }
        fragment.appendChild(list);
        resultsSection.replaceChildren(fragment);
    };

    const runTransformBatch = async (jobs, operation) => {
        if (
            busy ||
            disposed ||
            inputState.file === null ||
            inputState.file.sourceKind === "system" ||
            inputState.report === null
        ) {
            return;
        }
        const sourcePath = inputState.file.relativePath;
        const sourceKey = buildToolkitSourceKey(inputState.file);
        if (!inputState.wasmEnabled || !inputState.report.canTransform) {
            setStatus("PDF transform tools are currently unavailable for this file.", "danger");
            return;
        }
        if ((inputState.report.fileSizeBytes || inputState.file.sizeBytes) > MAX_VAULT_BINARY_BYTES) {
            setStatus("PDF exceeds the 32 MiB binary file limit for in-app transforms.", "danger");
            return;
        }

        busy = true;
        operationGeneration += 1;
        const capturedGeneration = operationGeneration;
        const capturedEpoch = options.getVaultEpoch?.() ?? null;
        const startedAtMs = readPdfPerfNow(globalObject);
        setStatus(
            jobs.length === 1 ? "Preparing PDF transform..." : `Preparing ${jobs.length} output files...`,
            "info"
        );
        renderPanel();

        /** @type {Uint8Array<ArrayBuffer> | null} */
        let sourceBytes = null;
        try {
            sourceBytes = await readVaultPdfBytes(options.transport, sourcePath, globalObject);
            if (isStale(capturedGeneration, capturedEpoch, sourceKey)) {
                return;
            }
            if (sourceBytes === null || sourceBytes.byteLength === 0) {
                throw new Error("Could not read source PDF binary data from the vault.");
            }

            /** @type {Set<string>} */
            const occupiedPaths = new Set();
            const knownPaths = options.getKnownVaultPaths?.() ?? [];
            for (const path of knownPaths) {
                occupiedPaths.add(path);
            }
            for (const previous of createdFiles) {
                occupiedPaths.add(previous.relativePath);
            }

            /** @type {Array<CreatedPdfRecord>} */
            const newlyCreated = [];
            for (let jobIndex = 0; jobIndex < jobs.length; jobIndex += 1) {
                const job = jobs[jobIndex];
                if (jobs.length > 1) {
                    setStatus(`Writing file ${jobIndex + 1} of ${jobs.length}...`, "info");
                }
                const targetPath = buildUniqueSiblingPdfPath(sourcePath, job.suffix, occupiedPaths);
                occupiedPaths.add(targetPath);

                const plan = await invokePlanPdfTransform(options.transport, {
                    metadata: job.metadata,
                    pages: job.pages,
                    relativePath: sourcePath,
                });
                if (isStale(capturedGeneration, capturedEpoch, sourceKey)) {
                    return;
                }
                /** @type {Uint8Array | null} */
                let assembledBytes = assemblePdfFromPlan(
                    /** @type {Uint8Array<ArrayBuffer>} */ (sourceBytes),
                    plan
                );
                const outputByteLength = assembledBytes.byteLength;
                /** @type {string | null} */
                let bytesBase64 = encodeBytesToBase64(assembledBytes, globalObject);
                assembledBytes = null;
                if (jobIndex === jobs.length - 1) {
                    sourceBytes = null;
                }
                const writePromise = writeBinaryVaultPdf(
                    options.files,
                    options.transport,
                    targetPath,
                    bytesBase64
                );
                bytesBase64 = null;
                await writePromise;
                if (isStale(capturedGeneration, capturedEpoch, sourceKey)) {
                    return;
                }

                const createdRecord = {
                    pageCount: Number(plan.pageCount ?? job.pages.length),
                    relativePath: targetPath,
                    sizeBytes: outputByteLength,
                };
                newlyCreated.push(createdRecord);
                createdFiles = [createdRecord, ...createdFiles].slice(0, MAX_SPLIT_OUTPUT_FILES);
                options.onFileCreated?.(createdRecord);
            }

            const totalPageCount = newlyCreated.reduce((sum, item) => sum + item.pageCount, 0);
            const totalBytes = newlyCreated.reduce((sum, item) => sum + item.sizeBytes, 0);
            emitPdfToolkitLog(
                options.log,
                "trace",
                "pdf.transform",
                {
                    duration_ms: measurePdfDurationMs(startedAtMs, globalObject),
                    fileCount: newlyCreated.length,
                    operation,
                    pageCount: totalPageCount,
                    totalBytes,
                },
                null
            );
            emitPdfToolkitLog(
                options.log,
                "info",
                "pdf.transform_completed",
                {
                    operation,
                    pageCount: totalPageCount,
                },
                "PDF transform completed."
            );
            const summaryMessage =
                newlyCreated.length === 1
                    ? `Created ${extractFileName(newlyCreated[0].relativePath)} (${formatByteSize(newlyCreated[0].sizeBytes)}).`
                    : `Created ${newlyCreated.length} PDF files in the vault.`;
            setStatus(summaryMessage, "success");
            options.notify?.(summaryMessage, "success");
        } catch (error) {
            if (!isStale(capturedGeneration, capturedEpoch, sourceKey)) {
                const detail = formatToolkitError(error);
                emitPdfToolkitLog(
                    options.log,
                    "warn",
                    "pdf.transform_failed",
                    {
                        code: extractSafePdfErrorCode(error, "transform_failed"),
                        operation,
                    },
                    "PDF transform failed."
                );
                setStatus(detail, "danger");
                options.notify?.(detail, "error");
            }
        } finally {
            sourceBytes = null;
            if (!disposed && capturedGeneration === operationGeneration) {
                busy = false;
                renderPanel();
            }
        }
    };

    const renderExtractTab = (fragment, totalPages) => {
        const rangeGroup = buildFieldGroup(documentObject, "Pages (for example 1, 3-5, last)");
        const rangeInput = documentObject.createElement("input");
        rangeInput.type = "text";
        rangeInput.className = "text-input app-pdf-input";
        rangeInput.setAttribute("data-field", "extract-ranges");
        rangeInput.value = extractRangeText;
        rangeInput.disabled = busy;
        rangeInput.placeholder = `1-${totalPages}`;
        rangeGroup.appendChild(rangeInput);
        fragment.appendChild(rangeGroup);

        const quickRow = documentObject.createElement("div");
        quickRow.className = "app-pdf-inline-actions";
        const presets = [
            { label: "All", value: totalPages === 1 ? "1" : `1-${totalPages}` },
            { label: "Odd", value: "odd" },
            { label: "Even", value: "even" },
            { label: "Clear", value: "" },
        ];
        for (const preset of presets) {
            const btn = documentObject.createElement("button");
            btn.type = "button";
            btn.className = "btn btn-xs";
            btn.disabled = busy;
            btn.textContent = preset.label;
            bindListener(btn, "click", () => {
                extractRangeText = preset.value;
                renderPanel();
            });
            quickRow.appendChild(btn);
        }
        fragment.appendChild(quickRow);

        const parsed = parsePageRanges(extractRangeText, totalPages, { allowDuplicates: false });
        const initialSelectedSet = new Set(parsed.ok ? parsed.pages : []);
        /** @type {Array<{ button: HTMLButtonElement, page: number }>} */
        const pageChips = [];

        if (totalPages <= MAX_INTERACTIVE_PAGE_CHIPS) {
            const chipGrid = documentObject.createElement("div");
            chipGrid.className = "app-pdf-page-chip-grid";
            chipGrid.setAttribute("aria-label", "Select pages");
            for (let page = 1; page <= totalPages; page += 1) {
                const chip = documentObject.createElement("button");
                chip.type = "button";
                chip.className = initialSelectedSet.has(page)
                    ? "app-pdf-page-chip is-selected"
                    : "app-pdf-page-chip";
                chip.setAttribute("aria-pressed", initialSelectedSet.has(page) ? "true" : "false");
                chip.setAttribute("data-page", String(page));
                chip.disabled = busy;
                chip.textContent = String(page);
                bindListener(chip, "click", () => {
                    const current = parsePageRanges(extractRangeText, totalPages, {
                        allowDuplicates: false,
                    });
                    const nextSet = new Set(current.ok ? current.pages : []);
                    if (nextSet.has(page)) {
                        nextSet.delete(page);
                    } else {
                        nextSet.add(page);
                    }
                    extractRangeText = formatPageRangeSummary([...nextSet]);
                    renderPanel();
                });
                pageChips.push({ button: chip, page });
                chipGrid.appendChild(chip);
            }
            fragment.appendChild(chipGrid);
        }

        const syncChipSelection = () => {
            if (pageChips.length === 0) {
                return;
            }
            const current = parsePageRanges(extractRangeText, totalPages, {
                allowDuplicates: false,
            });
            const activeSet = new Set(current.ok ? current.pages : []);
            for (const entry of pageChips) {
                const isSelected = activeSet.has(entry.page);
                entry.button.className = isSelected
                    ? "app-pdf-page-chip is-selected"
                    : "app-pdf-page-chip";
                entry.button.setAttribute("aria-pressed", isSelected ? "true" : "false");
            }
        };

        const previewNote = documentObject.createElement("p");
        previewNote.className = "app-pdf-muted";
        const updatePreviewText = () => {
            const current = parsePageRanges(extractRangeText, totalPages, {
                allowDuplicates: false,
            });
            if (!current.ok) {
                previewNote.textContent = current.error;
                return;
            }
            const remaining = totalPages - current.pages.length;
            previewNote.textContent =
                `Selected ${current.pages.length} of ${totalPages} pages · ` +
                `Removing leaves ${remaining} ${remaining === 1 ? "page" : "pages"}.`;
        };
        updatePreviewText();
        fragment.appendChild(previewNote);

        const suffixGroup = buildFieldGroup(documentObject, "Optional filename suffix");
        const suffixInput = documentObject.createElement("input");
        suffixInput.type = "text";
        suffixInput.className = "text-input app-pdf-input";
        suffixInput.setAttribute("data-field", "extract-suffix");
        suffixInput.value = extractSuffixText;
        suffixInput.disabled = busy;
        suffixInput.placeholder = "extract / trimmed";
        bindListener(suffixInput, "input", () => {
            extractSuffixText = suffixInput.value;
        });
        suffixGroup.appendChild(suffixInput);
        fragment.appendChild(suffixGroup);

        const actionRow = documentObject.createElement("div");
        actionRow.className = "app-pdf-action-stack";

        const extractButton = documentObject.createElement("button");
        extractButton.type = "button";
        extractButton.className = "btn btn-primary btn-xs";
        extractButton.setAttribute("data-action", "extract-pages");
        extractButton.disabled = busy;
        extractButton.textContent = "Extract selected pages";

        const removeButton = documentObject.createElement("button");
        removeButton.type = "button";
        removeButton.className = "btn btn-xs";
        removeButton.setAttribute("data-action", "remove-pages");
        removeButton.disabled = busy;
        removeButton.textContent = "Remove selected pages";

        bindListener(rangeInput, "input", () => {
            extractRangeText = rangeInput.value;
            updatePreviewText();
            syncChipSelection();
        });

        bindListener(extractButton, "click", () => {
            const selection = parsePageRanges(extractRangeText, totalPages, {
                allowDuplicates: false,
            });
            if (!selection.ok) {
                setStatus(selection.error, "danger");
                return;
            }
            const suffix = extractSuffixText.trim() || "extract";
            void runTransformBatch(
                [
                    {
                        metadata: { mode: "keep" },
                        pages: selection.pages.map((page) => ({ page, rotateDelta: 0 })),
                        suffix,
                    },
                ],
                "extract"
            );
        });

        bindListener(removeButton, "click", () => {
            const selection = parsePageRanges(extractRangeText, totalPages, {
                allowDuplicates: false,
            });
            if (!selection.ok) {
                setStatus(selection.error, "danger");
                return;
            }
            const complement = computeRemoveComplement(selection.pages, totalPages);
            if (!complement.ok) {
                setStatus(complement.error, "danger");
                return;
            }
            const suffix = extractSuffixText.trim() || "trimmed";
            void runTransformBatch(
                [
                    {
                        metadata: { mode: "keep" },
                        pages: complement.pages.map((page) => ({ page, rotateDelta: 0 })),
                        suffix,
                    },
                ],
                "remove"
            );
        });

        actionRow.append(extractButton, removeButton);
        fragment.appendChild(actionRow);
    };

    const renderSplitTab = (fragment, totalPages) => {
        const modeRow = documentObject.createElement("div");
        modeRow.className = "app-pdf-inline-actions";
        for (const modeSpec of [
            { id: /** @type {"every"} */ ("every"), label: "Every N pages" },
            { id: /** @type {"ranges"} */ ("ranges"), label: "Custom ranges" },
        ]) {
            const btn = documentObject.createElement("button");
            btn.type = "button";
            btn.className =
                splitMode === modeSpec.id ? "btn btn-primary btn-xs" : "btn btn-xs";
            btn.setAttribute("data-split-mode", modeSpec.id);
            btn.disabled = busy;
            btn.textContent = modeSpec.label;
            bindListener(btn, "click", () => {
                splitMode = modeSpec.id;
                renderPanel();
            });
            modeRow.appendChild(btn);
        }
        fragment.appendChild(modeRow);

        const summaryNote = documentObject.createElement("p");
        summaryNote.className = "app-pdf-muted";
        const updateSplitSummary = () => {
            const specValue = splitMode === "every" ? splitEveryValue : splitRangesText;
            const plan = parseSplitSpec(splitMode, specValue, totalPages);
            summaryNote.textContent = plan.ok
                ? `Will create ${plan.chunks.length} PDF ${plan.chunks.length === 1 ? "file" : "files"} (limit ${MAX_SPLIT_OUTPUT_FILES}).`
                : plan.error;
        };

        if (splitMode === "every") {
            const group = buildFieldGroup(documentObject, "Pages per output file");
            const input = documentObject.createElement("input");
            input.type = "number";
            input.min = "1";
            input.max = String(Math.max(1, totalPages));
            input.className = "text-input app-pdf-input";
            input.setAttribute("data-field", "split-every");
            input.value = splitEveryValue;
            input.disabled = busy;
            bindListener(input, "input", () => {
                splitEveryValue = input.value;
                updateSplitSummary();
            });
            group.appendChild(input);
            fragment.appendChild(group);
        } else {
            const group = buildFieldGroup(
                documentObject,
                "Range groups (separate with semicolons or new lines)"
            );
            const textarea = documentObject.createElement("textarea");
            textarea.className = "text-input app-pdf-textarea";
            textarea.rows = 3;
            textarea.setAttribute("data-field", "split-ranges");
            textarea.value = splitRangesText;
            textarea.disabled = busy;
            textarea.placeholder = "1-3; 4-6; 7-last";
            bindListener(textarea, "input", () => {
                splitRangesText = textarea.value;
                updateSplitSummary();
            });
            group.appendChild(textarea);
            fragment.appendChild(group);
        }

        updateSplitSummary();
        fragment.appendChild(summaryNote);

        const runButton = documentObject.createElement("button");
        runButton.type = "button";
        runButton.className = "btn btn-primary btn-xs";
        runButton.setAttribute("data-action", "split-pdf");
        runButton.disabled = busy;
        runButton.textContent = "Split into vault files";
        bindListener(runButton, "click", () => {
            const specValue = splitMode === "every" ? splitEveryValue : splitRangesText;
            const parsed = parseSplitSpec(splitMode, specValue, totalPages);
            if (!parsed.ok) {
                setStatus(parsed.error, "danger");
                return;
            }
            void runTransformBatch(
                parsed.chunks.map((chunk) => ({
                    metadata: { mode: "keep" },
                    pages: chunk.pages.map((page) => ({ page, rotateDelta: 0 })),
                    suffix: chunk.suffix,
                })),
                "split"
            );
        });
        fragment.appendChild(runButton);
    };

    const renderReorderTab = (fragment, totalPages) => {
        if (totalPages > MAX_INTERACTIVE_PAGE_CHIPS) {
            const group = buildFieldGroup(
                documentObject,
                "Page order expression (for example last-1 or 1, 3, 2)"
            );
            const input = documentObject.createElement("input");
            input.type = "text";
            input.className = "text-input app-pdf-input";
            input.setAttribute("data-field", "reorder-expression");
            input.value = reorderExpressionText;
            input.disabled = busy;
            bindListener(input, "input", () => {
                reorderExpressionText = input.value;
            });
            group.appendChild(input);
            fragment.appendChild(group);

            const saveButton = documentObject.createElement("button");
            saveButton.type = "button";
            saveButton.className = "btn btn-primary btn-xs";
            saveButton.setAttribute("data-action", "save-reordered-pdf");
            saveButton.disabled = busy;
            saveButton.textContent = "Save reordered copy";
            bindListener(saveButton, "click", () => {
                const parsed = parsePageRanges(reorderExpressionText, totalPages, {
                    allowDuplicates: true,
                });
                if (!parsed.ok) {
                    setStatus(parsed.error, "danger");
                    return;
                }
                void runTransformBatch(
                    [
                        {
                            metadata: { mode: "keep" },
                            pages: parsed.pages.map((page) => ({ page, rotateDelta: 0 })),
                            suffix: "edited",
                        },
                    ],
                    "reorder"
                );
            });
            fragment.appendChild(saveButton);
            return;
        }

        const bulkRow = documentObject.createElement("div");
        bulkRow.className = "app-pdf-inline-actions";
        const rotateAll = (delta) => {
            reorderEntries = reorderEntries.map((entry) => ({
                page: entry.page,
                rotateDelta: normalizeRotationDegrees(entry.rotateDelta + delta),
            }));
            renderPanel();
        };
        const bulkActions = [
            { label: "All +90°", run: () => rotateAll(90) },
            { label: "All -90°", run: () => rotateAll(270) },
            { label: "All 180°", run: () => rotateAll(180) },
            {
                label: "Reverse",
                run: () => {
                    reorderEntries = [...reorderEntries].reverse();
                    renderPanel();
                },
            },
            {
                label: "Reset",
                run: () => {
                    reorderEntries = buildInitialReorderEntries(totalPages);
                    renderPanel();
                },
            },
        ];
        for (const action of bulkActions) {
            const btn = documentObject.createElement("button");
            btn.type = "button";
            btn.className = "btn btn-xs";
            btn.disabled = busy;
            btn.textContent = action.label;
            bindListener(btn, "click", action.run);
            bulkRow.appendChild(btn);
        }
        fragment.appendChild(bulkRow);

        const list = documentObject.createElement("ol");
        list.className = "app-pdf-reorder-list";
        for (let rowIndex = 0; rowIndex < reorderEntries.length; rowIndex += 1) {
            const entry = reorderEntries[rowIndex];
            const row = documentObject.createElement("li");
            row.className = "app-pdf-reorder-row";

            const label = documentObject.createElement("span");
            label.className = "app-pdf-reorder-label";
            label.textContent =
                entry.rotateDelta === 0
                    ? `Page ${entry.page}`
                    : `Page ${entry.page} (+${entry.rotateDelta}°)`;

            const controls = documentObject.createElement("div");
            controls.className = "app-pdf-reorder-controls";

            const upBtn = buildTinyButton(documentObject, "Up", busy || rowIndex === 0);
            bindListener(upBtn, "click", () => {
                if (rowIndex > 0) {
                    const next = [...reorderEntries];
                    const swapped = next[rowIndex - 1];
                    next[rowIndex - 1] = next[rowIndex];
                    next[rowIndex] = swapped;
                    reorderEntries = next;
                    renderPanel();
                }
            });

            const downBtn = buildTinyButton(
                documentObject,
                "Down",
                busy || rowIndex === reorderEntries.length - 1
            );
            bindListener(downBtn, "click", () => {
                if (rowIndex + 1 < reorderEntries.length) {
                    const next = [...reorderEntries];
                    const swapped = next[rowIndex + 1];
                    next[rowIndex + 1] = next[rowIndex];
                    next[rowIndex] = swapped;
                    reorderEntries = next;
                    renderPanel();
                }
            });

            const rotBtn = buildTinyButton(documentObject, "+90°", busy);
            rotBtn.setAttribute("data-action", "rotate-page-90");
            bindListener(rotBtn, "click", () => {
                const next = [...reorderEntries];
                next[rowIndex] = {
                    page: entry.page,
                    rotateDelta: normalizeRotationDegrees(entry.rotateDelta + 90),
                };
                reorderEntries = next;
                renderPanel();
            });

            const removeBtn = buildTinyButton(
                documentObject,
                "Remove",
                busy || reorderEntries.length <= 1
            );
            bindListener(removeBtn, "click", () => {
                if (reorderEntries.length > 1) {
                    reorderEntries = reorderEntries.filter((_, idx) => idx !== rowIndex);
                    renderPanel();
                }
            });

            controls.append(upBtn, downBtn, rotBtn, removeBtn);
            row.append(label, controls);
            list.appendChild(row);
        }
        fragment.appendChild(list);

        const saveButton = documentObject.createElement("button");
        saveButton.type = "button";
        saveButton.className = "btn btn-primary btn-xs";
        saveButton.setAttribute("data-action", "save-reordered-pdf");
        saveButton.disabled = busy || reorderEntries.length === 0;
        saveButton.textContent = "Save reordered copy";
        bindListener(saveButton, "click", () => {
            if (reorderEntries.length === 0) {
                setStatus("Keep at least one page before saving.", "danger");
                return;
            }
            void runTransformBatch(
                [
                    {
                        metadata: { mode: "keep" },
                        pages: reorderEntries.map((entry) => ({
                            page: entry.page,
                            rotateDelta: entry.rotateDelta,
                        })),
                        suffix: "edited",
                    },
                ],
                "reorder"
            );
        });
        fragment.appendChild(saveButton);
    };

    const renderMetadataTab = (fragment, totalPages) => {
        /** @type {Array<{ key: keyof typeof metadataFields, label: string }>} */
        const fieldSpecs = [
            { key: "title", label: "Title" },
            { key: "author", label: "Author" },
            { key: "subject", label: "Subject" },
            { key: "keywords", label: "Keywords" },
            { key: "creator", label: "Creator" },
        ];
        for (const spec of fieldSpecs) {
            const group = buildFieldGroup(documentObject, spec.label);
            const input = documentObject.createElement("input");
            input.type = "text";
            input.className = "text-input app-pdf-input";
            input.setAttribute("data-metadata-field", spec.key);
            input.value = metadataFields[spec.key];
            input.disabled = busy;
            bindListener(input, "input", () => {
                metadataFields[spec.key] = input.value;
            });
            group.appendChild(input);
            fragment.appendChild(group);
        }

        const allPages = Array.from({ length: totalPages }, (_, index) => ({
            page: index + 1,
            rotateDelta: /** @type {0} */ (0),
        }));

        const actions = documentObject.createElement("div");
        actions.className = "app-pdf-action-stack";

        const saveButton = documentObject.createElement("button");
        saveButton.type = "button";
        saveButton.className = "btn btn-primary btn-xs";
        saveButton.setAttribute("data-action", "save-metadata-pdf");
        saveButton.disabled = busy;
        saveButton.textContent = "Save copy with metadata";
        bindListener(saveButton, "click", () => {
            void runTransformBatch(
                [
                    {
                        metadata: {
                            author: metadataFields.author.trim() || null,
                            creator: metadataFields.creator.trim() || null,
                            keywords: metadataFields.keywords.trim() || null,
                            mode: "set",
                            subject: metadataFields.subject.trim() || null,
                            title: metadataFields.title.trim() || null,
                        },
                        pages: allPages,
                        suffix: "metadata",
                    },
                ],
                "metadata_set"
            );
        });

        const stripButton = documentObject.createElement("button");
        stripButton.type = "button";
        stripButton.className = "btn btn-xs";
        stripButton.setAttribute("data-action", "strip-metadata-pdf");
        stripButton.disabled = busy;
        stripButton.textContent = "Save copy without metadata";
        bindListener(stripButton, "click", () => {
            void runTransformBatch(
                [
                    {
                        metadata: { mode: "strip" },
                        pages: allPages,
                        suffix: "clean",
                    },
                ],
                "metadata_strip"
            );
        });

        actions.append(saveButton, stripButton);
        fragment.appendChild(actions);
    };

    const renderPanel = () => {
        if (disposed) {
            return;
        }
        clearTabDisposers();
        tabsControl.setActiveId(activeTab);
        tabsControl.setDisabled(busy);

        const fragment = documentObject.createDocumentFragment();
        const file = inputState.file;
        const report = inputState.report;
        const activePath = file?.displayPath || file?.relativePath || "";

        if (file === null || activePath.length === 0) {
            fragment.appendChild(
                buildToolkitEmptyState(
                    documentObject,
                    ui,
                    "No PDF selected",
                    "Open a PDF file to run PDF tools."
                )
            );
            panelBody.replaceChildren(fragment);
            renderResults();
            return;
        }
        if (file.sourceKind === "system") {
            fragment.appendChild(
                buildToolkitBanner(
                    documentObject,
                    ui,
                    "PDF tools are available for vault PDF files. Copy this PDF into the vault to extract, split, rotate, or edit metadata.",
                    "info"
                )
            );
            panelBody.replaceChildren(fragment);
            renderResults();
            return;
        }
        if (!inputState.wasmEnabled) {
            fragment.appendChild(
                buildToolkitBanner(
                    documentObject,
                    ui,
                    "WebAssembly is disabled in Settings -> Plugins. Enable WebAssembly to use the PDF toolkit.",
                    "warn"
                )
            );
            panelBody.replaceChildren(fragment);
            renderResults();
            return;
        }
        if (inputState.loading) {
            fragment.appendChild(
                buildToolkitBanner(documentObject, ui, "Loading PDF structure for tools...", "info")
            );
            panelBody.replaceChildren(fragment);
            renderResults();
            return;
        }
        if (inputState.error !== null) {
            fragment.appendChild(buildToolkitBanner(documentObject, ui, inputState.error, "danger"));
            panelBody.replaceChildren(fragment);
            renderResults();
            return;
        }
        if (report === null || !report.canTransform || report.pageCount <= 0) {
            const reason =
                report?.transformBlockReason ??
                "This PDF cannot be transformed cleanly by the in-app toolkit.";
            fragment.appendChild(buildToolkitBanner(documentObject, ui, reason, "warn"));
            panelBody.replaceChildren(fragment);
            renderResults();
            return;
        }
        if ((report.fileSizeBytes || file.sizeBytes) > MAX_VAULT_BINARY_BYTES) {
            fragment.appendChild(
                buildToolkitBanner(
                    documentObject,
                    ui,
                    "Files larger than 32 MiB exceed the vault binary write limit.",
                    "warn"
                )
            );
            panelBody.replaceChildren(fragment);
            renderResults();
            return;
        }

        const note = documentObject.createElement("p");
        note.className = "app-pdf-muted";
        note.textContent = "All tools are non-destructive and save new sibling .pdf files.";
        fragment.appendChild(note);

        if (activeTab === "extract") {
            renderExtractTab(fragment, report.pageCount);
        } else if (activeTab === "split") {
            renderSplitTab(fragment, report.pageCount);
        } else if (activeTab === "reorder") {
            renderReorderTab(fragment, report.pageCount);
        } else {
            renderMetadataTab(fragment, report.pageCount);
        }

        panelBody.replaceChildren(fragment);
        renderResults();
    };

    const update = (nextState) => {
        if (disposed) {
            return;
        }
        const nextSourceKey = buildToolkitSourceKey(nextState.file);
        const nextPageCount = nextState.report?.pageCount ?? -1;
        const sourceChanged = nextSourceKey !== activeSourceKey;
        const stateUnchanged =
            hasRendered &&
            !sourceChanged &&
            Boolean(nextState.loading) === Boolean(inputState.loading) &&
            (nextState.error ?? null) === (inputState.error ?? null) &&
            Boolean(nextState.wasmEnabled) === Boolean(inputState.wasmEnabled) &&
            nextState.report === inputState.report;
        if (stateUnchanged) {
            inputState = nextState;
            return;
        }
        const reportBecameAvailable =
            nextState.report !== null &&
            (inputState.report === null || nextPageCount !== lastReportPageCount);

        inputState = nextState;

        if (sourceChanged) {
            activeSourceKey = nextSourceKey;
            operationGeneration += 1;
            busy = false;
            createdFiles = [];
            setStatus("", "info");
            lastReportPageCount = nextPageCount;
            resetFormStateForFile(nextState.report);
        } else if (reportBecameAvailable) {
            lastReportPageCount = nextPageCount;
            resetFormStateForFile(nextState.report);
        }

        hasRendered = true;
        renderPanel();
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        operationGeneration += 1;
        clearTabDisposers();
        for (const disposeStatic of staticDisposers) {
            disposeStatic();
        }
        staticDisposers.length = 0;
        container.replaceChildren();
    };

    return {
        dispose,
        getActiveTab: () => activeTab,
        getCreatedFiles: () => [...createdFiles],
        getStatusMessage: () => statusMessage,
        setActiveTab(nextTab) {
            if (!disposed && !busy && validTabIds.has(nextTab)) {
                activeTab = nextTab;
                tabsControl.setActiveId(nextTab);
                renderPanel();
            }
        },
        update,
    };
}

/**
 * Invokes `plan_pdf_transform` via the plugin-scoped WASM transport method.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined} transport Transport adapter.
 * @param {{ metadata: Record<string, unknown>, pages: Array<import("./pdf_model.js").PdfTransformPageSpec>, relativePath: string }} payload Command payload.
 * @returns {Promise<import("./pdf_assembler.js").PdfTransformPlan>}
 */
async function invokePlanPdfTransform(transport, payload) {
    if (typeof transport?.invokePluginCommand === "function") {
        return /** @type {any} */ (
            await transport.invokePluginCommand(APP_PDF_PLUGIN_ID, "plan_pdf_transform", payload)
        );
    }
    if (typeof transport?.call === "function") {
        return /** @type {any} */ (
            await transport.call("invoke_plugin_command", {
                command: "plan_pdf_transform",
                payload,
                pluginId: APP_PDF_PLUGIN_ID,
            })
        );
    }
    throw new Error("WASM command execution is unavailable in this environment.");
}

/**
 * Writes an assembled PDF Base64 buffer into the vault via `files.createBinaryVaultFile` or transport.
 * @param {Readonly<PluginFilesApi> | null | undefined} files Scoped plugin files API.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined} transport Scoped transport fallback.
 * @param {string} relativePath Target sibling relative path.
 * @param {string} bytesBase64 Base64-encoded PDF binary payload.
 */
async function writeBinaryVaultPdf(files, transport, relativePath, bytesBase64) {
    if (typeof files?.createBinaryVaultFile === "function") {
        await files.createBinaryVaultFile(relativePath, bytesBase64);
        return;
    }
    if (typeof transport?.createBinaryVaultFile === "function") {
        await transport.createBinaryVaultFile(relativePath, bytesBase64);
        return;
    }
    if (typeof transport?.call === "function") {
        await transport.call("plugin_create_binary_vault_file", {
            bytesBase64,
            pluginId: APP_PDF_PLUGIN_ID,
            relativePath,
        });
        return;
    }
    throw new Error("Writing binary vault files is unavailable in this environment.");
}

/**
 * Builds default identity-order entries for `1..=pageCount`.
 * @param {number} pageCount Total PDF page count.
 * @returns {Array<{ page: number, rotateDelta: 0 | 90 | 180 | 270 }>}
 */
function buildInitialReorderEntries(pageCount) {
    const count = Math.min(Math.max(0, pageCount), MAX_INTERACTIVE_PAGE_CHIPS);
    /** @type {Array<{ page: number, rotateDelta: 0 | 90 | 180 | 270 }>} */
    const entries = [];
    for (let page = 1; page <= count; page += 1) {
        entries.push({ page, rotateDelta: 0 });
    }
    return entries;
}

/**
 * Builds a labeled field container `<label>` wrapper.
 * @param {Document} documentObject DOM document factory.
 * @param {string} labelText Field label text.
 * @returns {HTMLLabelElement}
 */
function buildFieldGroup(documentObject, labelText) {
    const label = documentObject.createElement("label");
    label.className = "app-pdf-field-group";
    const title = documentObject.createElement("span");
    title.className = "app-pdf-field-label";
    title.textContent = labelText;
    label.appendChild(title);
    return label;
}

function buildToolkitBanner(documentObject, ui, message, tone = "info") {
    if (typeof ui?.components?.createBanner === "function") {
        return ui.components.createBanner(documentObject, {
            className: `app-pdf-banner app-pdf-banner-${tone}`,
            message,
            tone,
        });
    }
    const box = documentObject.createElement("div");
    box.className = `app-pdf-banner app-pdf-banner-${tone}`;
    box.setAttribute("role", tone === "danger" ? "alert" : "status");
    box.textContent = message;
    return box;
}

function buildToolkitEmptyState(documentObject, ui, title, description) {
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

function buildToolkitTabs(documentObject, ui, options) {
    if (typeof ui?.components?.createTabs === "function") {
        const handle = ui.components.createTabs(documentObject, {
            activeId: options.activeId,
            ariaLabel: "PDF tools",
            className: "app-pdf-tabs",
            onChange: options.onChange,
            signal: options.signal,
            tabs: options.tabs,
            variant: "segmented",
        });
        for (const button of Array.from(handle.root.querySelectorAll('[role="tab"]'))) {
            const tabId = button.getAttribute("data-tab-id");
            if (tabId) {
                button.setAttribute("data-tab", tabId);
            }
        }
        return {
            dispose: handle.dispose,
            root: handle.root,
            setActiveId: handle.setActiveId,
            setDisabled(disabled) {
                for (const button of Array.from(handle.root.querySelectorAll('[role="tab"]'))) {
                    /** @type {HTMLButtonElement} */ (button).disabled = Boolean(disabled);
                }
            },
        };
    }

    const tabList = documentObject.createElement("div");
    tabList.className = "app-pdf-tabs";
    tabList.setAttribute("role", "tablist");
    /** @type {Map<string, HTMLButtonElement>} */
    const buttons = new Map();
    /** @type {Array<() => void>} */
    const cleanups = [];
    for (const spec of options.tabs) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "app-pdf-tab-btn";
        button.setAttribute("role", "tab");
        button.setAttribute("data-tab", spec.id);
        button.setAttribute("data-tab-id", spec.id);
        button.textContent = spec.label;
        const onClick = () => options.onChange(spec.id);
        button.addEventListener("click", onClick);
        cleanups.push(() => button.removeEventListener("click", onClick));
        buttons.set(spec.id, button);
        tabList.appendChild(button);
    }
    return {
        dispose() {
            for (const fn of cleanups) {
                fn();
            }
            cleanups.length = 0;
        },
        root: tabList,
        setActiveId(nextId) {
            for (const [id, button] of buttons.entries()) {
                const selected = id === nextId;
                button.setAttribute("aria-selected", selected ? "true" : "false");
                button.className = selected ? "app-pdf-tab-btn is-active" : "app-pdf-tab-btn";
            }
        },
        setDisabled(disabled) {
            for (const button of buttons.values()) {
                button.disabled = Boolean(disabled);
            }
        },
    };
}

/**
 * Emits a structured PDF toolkit diagnostic log safely without interrupting transforms.
 * @param {Readonly<PluginLogApi> | null | undefined} log Scoped plugin log API.
 * @param {"error" | "info" | "trace" | "warn"} level Severity level.
 * @param {string} event Event name.
 * @param {Record<string, unknown>} fields Sanitized scalar metadata.
 * @param {string | null} message Optional summary.
 */
function emitPdfToolkitLog(log, level, event, fields, message) {
    const emitter = log?.[level];
    if (typeof emitter !== "function") {
        return;
    }
    try {
        void Promise.resolve(emitter.call(log, event, fields, message)).catch(() => {});
    } catch {
        // Never allow diagnostic logging errors to fail PDF toolkit saves.
    }
}

/**
 * Builds one compact control button for reorder rows.
 * @param {Document} documentObject DOM document factory.
 * @param {string} label Button label.
 * @param {boolean} disabled Disabled flag.
 * @returns {HTMLButtonElement}
 */
function buildTinyButton(documentObject, label, disabled) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs";
    button.textContent = label;
    button.disabled = disabled;
    return button;
}

/**
 * Builds a unique source identity key distinguishing vault paths and ephemeral system-file grants.
 * @param {PdfToolkitInputState["file"]} file Active file descriptor.
 * @returns {string}
 */
function buildToolkitSourceKey(file) {
    if (file === null || file === undefined) {
        return "";
    }
    if (file.sourceKind === "system") {
        return `system:${file.grantToken ?? file.displayPath ?? file.relativePath ?? ""}`;
    }
    return `vault:${file.relativePath ?? ""}`;
}

/**
 * Extracts a concise Sentence-case error message from a thrown value.
 * @param {unknown} error Caught error object.
 * @returns {string}
 */
function formatToolkitError(error) {
    if (error && typeof error === "object") {
        const message = /** @type {{ message?: unknown }} */ (error).message;
        if (typeof message === "string" && message.trim().length > 0) {
            return message.trim();
        }
    }
    return "PDF transform failed.";
}
