// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable interactive PDF viewport shared by the multi-window `app-pdf:viewer` Tile Window
 * and the embedded `<stratomicon-pdf-viewer>` `file_handler` fallback custom element.
 *
 * Manages sibling navigation, WASM `inspect_pdf` execution, embedded `<iframe>` preview with
 * deterministic `about:blank` / Blob URL cleanup, cross-platform inspection card fallback when
 * `navigator.pdfViewerEnabled === false` (Linux WebKitGTK / Android WebView), and optional inline
 * `Inspector` / `Tools` panels in embedded mode.
 */

import { createPdfInspectorController } from "./pdf_inspector_view.js";
import {
    APP_PDF_PLUGIN_ID,
    extractFileName,
    extractSafePdfErrorCode,
    formatByteSize,
    isEmbeddedPdfPreviewSupported,
    measurePdfDurationMs,
    normalizeInspectionResult,
    readPdfPerfNow,
    resolveSiblingNavigation,
} from "./pdf_model.js";
import {
    createManagedPdfLoader,
    extractSafePdfUrlScheme,
    isSafePdfSourceUrl,
} from "./pdf_source_loader.js";
import { createPdfToolkitController } from "./pdf_toolkit_panel.js";

/**
 * @typedef {{
 *   displayPath: string,
 *   fileName: string,
 *   fileUrl: string | null,
 *   grantToken: string | null,
 *   mimeType: string,
 *   readBase64: (() => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
 *   relativePath: string,
 *   sizeBytes: number,
 *   sourceKind: "vault" | "system",
 * }} PdfViewportFileDescriptor
 *
 * @typedef {{
 *   error: string | null,
 *   file: PdfViewportFileDescriptor,
 *   loading: boolean,
 *   report: import("./pdf_model.js").PdfInspectionReport | null,
 *   wasmEnabled: boolean,
 * }} PdfViewportInspectionState
 */

/**
 * Mounts an interactive PDF viewport inside `container` and returns a live controller.
 * @param {{
 *   canRestore?: (() => boolean) | null,
 *   container: HTMLElement,
 *   documentObject?: Document,
 *   externalOpenSupported?: boolean,
 *   file: {
 *     displayPath?: string,
 *     fileName?: string,
 *     fileUrl?: string | null,
 *     grantToken?: string | null,
 *     mimeType?: string,
 *     readBase64?: (() => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
 *     relativePath: string,
 *     sizeBytes?: number,
 *     sourceKind?: "vault" | "system",
 *   },
 *   files?: Readonly<PluginFilesApi> | null,
 *   getKnownVaultPaths?: () => ReadonlyArray<string>,
 *   getVaultEpoch?: () => number | null,
 *   globalObject?: StratomiconGlobalObject,
 *   inlinePanels?: boolean,
 *   loaderScope?: "lazy" | "workspace",
 *   log?: Readonly<PluginLogApi> | null,
 *   notify?: ((message: string, tone?: string) => void) | null,
 *   onCopySummary?: ((summaryText: string) => void) | null,
 *   onFileCreated?: ((record: import("./pdf_toolkit_panel.js").CreatedPdfRecord) => void) | null,
 *   onInspectionChanged?: ((state: PdfViewportInspectionState) => void) | null,
 *   onNavigateSibling?: ((nextRelativePath: string) => void) | null,
 *   onOpenCreatedFile?: ((relativePath: string) => void) | null,
 *   onOpenFileHandlingSettings?: (() => void) | null,
 *   onOpenInWindow?: ((relativePath: string) => void) | null,
 *   onToggleDrawer?: ((viewId: "inspector" | "tools") => void) | null,
 *   revealSupported?: boolean,
 *   showDrawerToolbarButtons?: boolean,
 *   siblings?: Array<VaultFileEntry>,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 *   wasmEnabled?: boolean,
 * }} options Viewport dependencies.
 */
export function createPdfViewportController(options) {
    const documentObject = options.documentObject ?? options.container.ownerDocument;
    const globalObject = options.globalObject ?? globalThis;
    const ui = options.ui ?? null;
    const useInlinePanels = Boolean(options.inlinePanels);
    const showDrawerToolbarButtons =
        typeof options.showDrawerToolbarButtons === "boolean"
            ? options.showDrawerToolbarButtons
            : useInlinePanels;

    /** @type {Array<() => void>} */
    const disposers = [];
    let currentFile = normalizeFileDescriptor(options.file);
    let siblings = Array.isArray(options.siblings) ? options.siblings : [];
    let wasmEnabled = Boolean(options.wasmEnabled);
    let disposed = false;
    let inspectionGeneration = 0;
    let loadStartedAtMs = 0;
    let reportedSourceErrorForCurrentLoad = false;
    /** @type {HTMLIFrameElement | null} */
    let activeFrame = null;
    /** @type {"inspector" | "tools" | null} */
    let activeInlinePanel = null;
    /** @type {ReturnType<typeof createPdfInspectorController> | null} */
    let inlineInspector = null;
    /** @type {ReturnType<typeof createPdfToolkitController> | null} */
    let inlineToolkit = null;

    /** @type {PdfViewportInspectionState} */
    let inspectionState = {
        error: null,
        file: currentFile,
        loading: false,
        report: null,
        wasmEnabled,
    };

    const hasExternalOpenSupport =
        options.externalOpenSupported !== false &&
        (typeof options.transport?.openFileExternally === "function" ||
            typeof options.transport?.call === "function");
    const hasRevealSupport =
        options.revealSupported !== false &&
        typeof options.transport?.revealFileInExplorer === "function";
    const isSystemGrant = () => currentFile.sourceKind === "system";
    const dom = buildViewportDom(documentObject, ui, {
        hasDrawerToggles: showDrawerToolbarButtons,
        hasExternalOpenSupport,
        hasOpenInWindow: typeof options.onOpenInWindow === "function",
        hasRevealSupport,
    });
    options.container.replaceChildren(dom.shell);

    const syncActionVisibility = () => {
        const systemMode = isSystemGrant();
        const hideExternal = systemMode || !hasExternalOpenSupport;
        const hideReveal = systemMode || !hasRevealSupport;
        dom.openExternalButton.hidden = hideExternal;
        dom.openExternalButton.disabled = hideExternal;
        dom.revealButton.hidden = hideReveal;
        dom.revealButton.disabled = hideReveal;
    };

    const fallbackReasonForUnavailablePreview = () =>
        isSystemGrant()
            ? "Embedded PDF preview is unavailable in this WebView. System files open read-only; set .pdf to External in Settings -> File handling to open system PDFs in your default viewer."
            : "Embedded PDF preview is unavailable in this WebView. Use Open externally to view pages, or use Inspector and Tools directly in Stratomicon.";

    const setStatusError = (message) => {
        if (typeof message === "string" && message.length > 0) {
            dom.statusBanner.replaceChildren(
                buildViewportBanner(documentObject, ui, message, "danger")
            );
            dom.statusBanner.hidden = false;
        } else {
            dom.statusBanner.replaceChildren();
            dom.statusBanner.hidden = true;
        }
    };

    const blankActiveFrame = () => {
        const frame = activeFrame;
        activeFrame = null;
        if (frame !== null) {
            try {
                frame.setAttribute("src", "about:blank");
                /** @type {{ src?: string }} */ (/** @type {unknown} */ (frame)).src = "about:blank";
            } catch {
                // Ignore navigation errors on detached test elements.
            }
        }
    };

    const handleOpenExternally = (targetPath = currentFile.relativePath) => {
        if (
            disposed ||
            options.signal?.aborted ||
            isSystemGrant() ||
            !hasExternalOpenSupport ||
            targetPath.length === 0
        ) {
            return;
        }
        setStatusError("");
        const onFailure = (error) => {
            if (disposed || options.signal?.aborted) {
                return;
            }
            const detail =
                error instanceof Error && error.message.trim().length > 0
                    ? error.message.trim()
                    : "Could not open PDF externally.";
            emitPdfViewportLog(
                options.log,
                "warn",
                "pdf.open_externally_failed",
                {
                    code: extractSafePdfErrorCode(error, "open_externally_failed"),
                    sourceKind: currentFile.sourceKind,
                },
                "Failed to open PDF externally."
            );
            setStatusError(detail);
            options.notify?.(detail, "error");
        };
        try {
            const promise =
                typeof options.transport?.openFileExternally === "function"
                    ? options.transport.openFileExternally(targetPath)
                    : typeof options.transport?.call === "function"
                      ? options.transport.call("open_file_externally", { relativePath: targetPath })
                      : Promise.reject(new Error("Opening files externally is unavailable."));
            Promise.resolve(promise).catch(onFailure);
        } catch (error) {
            onFailure(error);
        }
    };

    const handleRevealFile = (targetPath = currentFile.relativePath) => {
        if (
            disposed ||
            options.signal?.aborted ||
            isSystemGrant() ||
            !hasRevealSupport ||
            targetPath.length === 0 ||
            typeof options.transport?.revealFileInExplorer !== "function"
        ) {
            return;
        }
        setStatusError("");
        Promise.resolve(options.transport.revealFileInExplorer(targetPath)).catch((error) => {
            if (disposed || options.signal?.aborted) {
                return;
            }
            const detail =
                error instanceof Error && error.message.trim().length > 0
                    ? error.message.trim()
                    : "Could not reveal PDF in system explorer.";
            emitPdfViewportLog(
                options.log,
                "warn",
                "pdf.reveal_failed",
                {
                    code: extractSafePdfErrorCode(error, "reveal_failed"),
                    sourceKind: currentFile.sourceKind,
                },
                "Failed to reveal PDF in system explorer."
            );
            setStatusError(detail);
            options.notify?.(detail, "error");
        });
    };

    const renderFallbackCard = (reasonMessage) => {
        blankActiveFrame();
        const metaParts = [
            currentFile.displayPath || currentFile.relativePath,
            formatByteSize(currentFile.sizeBytes),
        ];
        if (!isSystemGrant() && inspectionState.report) {
            const count = inspectionState.report.pageCount;
            metaParts.push(`${count} ${count === 1 ? "page" : "pages"}`);
            if (inspectionState.report.pdfVersion) {
                metaParts.push(`PDF ${inspectionState.report.pdfVersion}`);
            }
        }
        const titleText =
            currentFile.fileName || currentFile.displayPath || currentFile.relativePath;

        /** @type {Array<HTMLButtonElement>} */
        const actionButtons = [];
        if (isSystemGrant()) {
            if (typeof options.onOpenFileHandlingSettings === "function") {
                actionButtons.push(
                    buildViewportButton(documentObject, ui, {
                        action: "fallback-open-file-handling",
                        label: "File handling settings",
                        onClick: () => options.onOpenFileHandlingSettings?.(),
                    })
                );
            }
        } else {
            if (hasExternalOpenSupport) {
                actionButtons.push(
                    buildViewportButton(documentObject, ui, {
                        action: "fallback-open-externally",
                        label: "Open externally",
                        onClick: () => handleOpenExternally(),
                    })
                );
            }

            if (hasRevealSupport) {
                actionButtons.push(
                    buildViewportButton(documentObject, ui, {
                        label: "Reveal in explorer",
                        onClick: () => handleRevealFile(),
                    })
                );
            }

            if (typeof options.onToggleDrawer === "function" || useInlinePanels) {
                actionButtons.push(
                    buildViewportButton(documentObject, ui, {
                        action: "fallback-open-tools",
                        label: "Open PDF tools",
                        onClick: () => toggleSideView("tools"),
                    })
                );
            }
        }

        if (typeof ui?.components?.createEmptyState === "function") {
            const card = ui.components.createEmptyState(documentObject, {
                actions: actionButtons.length > 0 ? actionButtons : null,
                className: "app-pdf-fallback-card",
                description: `${metaParts.join(" · ")}. ${reasonMessage}`,
                title: titleText,
            });
            dom.stage.replaceChildren(card);
            return;
        }

        const card = documentObject.createElement("div");
        card.className = "app-pdf-fallback-card";

        const title = documentObject.createElement("h3");
        title.className = "app-pdf-fallback-title";
        title.textContent = titleText;

        const pathLine = documentObject.createElement("p");
        pathLine.className = "app-pdf-fallback-meta";
        pathLine.textContent = metaParts.join(" · ");

        const copy = documentObject.createElement("p");
        copy.className = "app-pdf-fallback-copy";
        copy.textContent = reasonMessage;

        if (actionButtons.length > 0) {
            const actions = documentObject.createElement("div");
            actions.className = "app-pdf-fallback-actions";
            actions.append(...actionButtons);
            card.append(title, pathLine, copy, actions);
        } else {
            card.append(title, pathLine, copy);
        }
        dom.stage.replaceChildren(card);
    };

    const loader = createManagedPdfLoader({
        canRestore: options.canRestore ?? null,
        documentObject,
        files: options.files ?? null,
        globalObject,
        log: options.log ?? null,
        onError: (message, errorCode) => {
            reportedSourceErrorForCurrentLoad = true;
            emitPdfViewportLog(
                options.log,
                "warn",
                "pdf.source_load_failed",
                {
                    code:
                        typeof errorCode === "string" && errorCode.length > 0
                            ? errorCode
                            : "source_load_failed",
                    sourceKind: currentFile.sourceKind,
                },
                "Failed to load PDF preview source."
            );
            setStatusError(message);
        },
        onSourceReady: (sourceUrl) => {
            if (disposed) {
                return;
            }
            if (!isEmbeddedPdfPreviewSupported(globalObject)) {
                renderFallbackCard(fallbackReasonForUnavailablePreview());
                emitPdfViewportLog(
                    options.log,
                    "trace",
                    "pdf.load",
                    {
                        duration_ms: measurePdfDurationMs(loadStartedAtMs, globalObject),
                        previewSupported: false,
                        sourceKind: currentFile.sourceKind,
                        viaBlob: false,
                    },
                    null
                );
                return;
            }
            if (sourceUrl === null) {
                if (!reportedSourceErrorForCurrentLoad) {
                    reportedSourceErrorForCurrentLoad = true;
                    emitPdfViewportLog(
                        options.log,
                        "warn",
                        "pdf.source_load_failed",
                        {
                            code: "source_unavailable",
                            sourceKind: currentFile.sourceKind,
                        },
                        "PDF preview source is unavailable."
                    );
                }
                renderFallbackCard(
                    isSystemGrant()
                        ? "Embedded PDF preview is unavailable for this system file."
                        : "Embedded PDF preview is unavailable in this environment. Use Open externally to view this file."
                );
                return;
            }
            if (!isSafePdfSourceUrl(sourceUrl, globalObject)) {
                reportedSourceErrorForCurrentLoad = true;
                emitPdfViewportLog(
                    options.log,
                    "warn",
                    "pdf.unsafe_source_blocked",
                    {
                        scheme: extractSafePdfUrlScheme(sourceUrl),
                        sourceKind: currentFile.sourceKind,
                    },
                    "Blocked unsafe PDF preview source URL."
                );
                setStatusError("Blocked unsafe PDF source URL.");
                renderFallbackCard("Blocked unsafe PDF source URL.");
                return;
            }
            blankActiveFrame();
            const frame = documentObject.createElement("iframe");
            frame.className = "app-pdf-frame";
            frame.setAttribute("title", currentFile.fileName || "PDF preview");
            frame.referrerPolicy = "no-referrer";
            frame.setAttribute("referrerpolicy", "no-referrer");
            frame.setAttribute(
                "allow",
                "camera 'none'; geolocation 'none'; microphone 'none'; payment 'none'; usb 'none'"
            );
            frame.setAttribute("src", sourceUrl);
            activeFrame = frame;
            dom.stage.replaceChildren(frame);
            emitPdfViewportLog(
                options.log,
                "trace",
                "pdf.load",
                {
                    duration_ms: measurePdfDurationMs(loadStartedAtMs, globalObject),
                    previewSupported: true,
                    sourceKind: currentFile.sourceKind,
                    viaBlob: sourceUrl.startsWith("blob:"),
                },
                null
            );
        },
        onTrimmed: () => {
            blankActiveFrame();
            dom.stage.replaceChildren();
        },
        scope: options.loaderScope ?? "lazy",
        signal: options.signal ?? null,
        transport: options.transport,
    });

    const syncInlinePanels = () => {
        if (!useInlinePanels) {
            return;
        }
        if (dom.inspectorButton !== null) {
            dom.inspectorButton.classList.toggle("is-active", activeInlinePanel === "inspector");
            dom.inspectorButton.setAttribute("aria-pressed", String(activeInlinePanel === "inspector"));
        }
        if (dom.toolsButton !== null) {
            dom.toolsButton.classList.toggle("is-active", activeInlinePanel === "tools");
            dom.toolsButton.setAttribute("aria-pressed", String(activeInlinePanel === "tools"));
        }

        if (activeInlinePanel === null) {
            inlineInspector?.dispose();
            inlineInspector = null;
            inlineToolkit?.dispose();
            inlineToolkit = null;
            dom.inlinePanel.hidden = true;
            dom.inlinePanel.replaceChildren();
            return;
        }

        dom.inlinePanel.hidden = false;
        if (activeInlinePanel === "inspector") {
            inlineToolkit?.dispose();
            inlineToolkit = null;
            if (inlineInspector === null) {
                inlineInspector = createPdfInspectorController({
                    container: dom.inlinePanel,
                    documentObject,
                    onCopySummary: (text) => options.onCopySummary?.(text),
                    onRefresh: () => void runWasmInspection(),
                    ui,
                });
            }
            inlineInspector.update(inspectionState);
            return;
        }

        inlineInspector?.dispose();
        inlineInspector = null;
        if (inlineToolkit === null) {
            inlineToolkit = createPdfToolkitController({
                container: dom.inlinePanel,
                documentObject,
                files: options.files,
                getKnownVaultPaths: options.getKnownVaultPaths,
                getVaultEpoch: options.getVaultEpoch,
                globalObject,
                log: options.log,
                notify: options.notify,
                onFileCreated: options.onFileCreated,
                onOpenCreatedFile: options.onOpenCreatedFile,
                onOpenExternally: hasExternalOpenSupport
                    ? (path) => handleOpenExternally(path)
                    : null,
                onRevealFile: hasRevealSupport ? (path) => handleRevealFile(path) : null,
                signal: options.signal,
                transport: options.transport,
                ui,
            });
        }
        inlineToolkit.update(inspectionState);
    };

    const toggleSideView = (viewId) => {
        if (typeof options.onToggleDrawer === "function") {
            options.onToggleDrawer(viewId);
            return;
        }
        if (useInlinePanels) {
            activeInlinePanel = activeInlinePanel === viewId ? null : viewId;
            syncInlinePanels();
        }
    };

    const updateSummaryChips = () => {
        const fragment = documentObject.createDocumentFragment();
        if (isSystemGrant()) {
            fragment.appendChild(
                buildViewportBadge(documentObject, ui, "Read-only system file", "neutral")
            );
            dom.summaryBar.replaceChildren(fragment);
            return;
        }
        if (!wasmEnabled) {
            fragment.appendChild(
                buildViewportBadge(documentObject, ui, "WASM disabled", "neutral")
            );
            dom.summaryBar.replaceChildren(fragment);
            return;
        }
        if (inspectionState.loading) {
            fragment.appendChild(
                buildViewportBadge(documentObject, ui, "Inspecting PDF...", "neutral")
            );
            dom.summaryBar.replaceChildren(fragment);
            return;
        }
        if (inspectionState.error !== null || inspectionState.report === null) {
            fragment.appendChild(
                buildViewportBadge(documentObject, ui, "Inspection unavailable", "warn")
            );
            dom.summaryBar.replaceChildren(fragment);
            return;
        }

        const report = inspectionState.report;
        /** @type {Array<{ label: string, tabular?: boolean, tone: "accent" | "danger" | "neutral" | "success" | "warn" }>} */
        const chips = [
            {
                label: report.isValidPdf ? "Valid PDF" : "Unverified PDF",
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
        for (const item of chips) {
            fragment.appendChild(
                buildViewportBadge(documentObject, ui, item.label, item.tone, Boolean(item.tabular))
            );
        }
        dom.summaryBar.replaceChildren(fragment);
    };

    const emitInspectionUpdate = () => {
        updateSummaryChips();
        if (!isEmbeddedPdfPreviewSupported(globalObject) && activeFrame === null) {
            renderFallbackCard(fallbackReasonForUnavailablePreview());
        }
        syncInlinePanels();
        options.onInspectionChanged?.(inspectionState);
    };

    const runWasmInspection = async () => {
        if (disposed || options.signal?.aborted) {
            return;
        }
        inspectionGeneration += 1;
        const capturedGeneration = inspectionGeneration;
        const capturedPath = currentFile.relativePath;
        const capturedEpoch = options.getVaultEpoch?.() ?? null;

        if (isSystemGrant() || !wasmEnabled || capturedPath.length === 0) {
            inspectionState = {
                error: null,
                file: currentFile,
                loading: false,
                report: null,
                wasmEnabled,
            };
            emitInspectionUpdate();
            return;
        }

        inspectionState = {
            error: null,
            file: currentFile,
            loading: true,
            report: null,
            wasmEnabled: true,
        };
        emitInspectionUpdate();

        try {
            const rawResult = await invokeInspectPdf(options.transport, capturedPath);
            if (
                disposed ||
                options.signal?.aborted ||
                capturedGeneration !== inspectionGeneration ||
                currentFile.relativePath !== capturedPath ||
                (capturedEpoch !== null &&
                    typeof options.getVaultEpoch === "function" &&
                    (options.getVaultEpoch() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            const report = normalizeInspectionResult(rawResult);
            inspectionState = {
                error: null,
                file: currentFile,
                loading: false,
                report,
                wasmEnabled: true,
            };
            emitInspectionUpdate();
        } catch (error) {
            if (
                disposed ||
                options.signal?.aborted ||
                capturedGeneration !== inspectionGeneration ||
                currentFile.relativePath !== capturedPath ||
                (capturedEpoch !== null &&
                    typeof options.getVaultEpoch === "function" &&
                    (options.getVaultEpoch() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            const reason =
                error instanceof Error && error.message.trim().length > 0
                    ? error.message.trim()
                    : "WASM PDF inspection failed.";
            emitPdfViewportLog(
                options.log,
                "warn",
                "pdf.wasm_inspect_failed",
                {
                    code: extractSafePdfErrorCode(error, "wasm_inspect_failed"),
                    sourceKind: currentFile.sourceKind,
                },
                "WASM PDF inspection failed."
            );
            inspectionState = {
                error: reason,
                file: currentFile,
                loading: false,
                report: null,
                wasmEnabled: true,
            };
            emitInspectionUpdate();
        }
    };

    const updateSiblingControls = () => {
        if (isSystemGrant()) {
            dom.navGroup.hidden = true;
            dom.prevButton.disabled = true;
            dom.nextButton.disabled = true;
            dom.siblingReadout.textContent = "";
            return;
        }
        const nav = resolveSiblingNavigation(siblings, currentFile.relativePath);
        const showNav =
            typeof options.onNavigateSibling === "function" &&
            nav.totalCount > 1 &&
            nav.currentIndex >= 0;
        dom.navGroup.hidden = !showNav;
        dom.prevButton.disabled = nav.previousPath === null;
        dom.nextButton.disabled = nav.nextPath === null;
        dom.siblingReadout.textContent =
            nav.currentIndex >= 0 ? `${nav.currentIndex + 1} / ${nav.totalCount}` : "";
    };

    const loadCurrentFile = (cacheBustToken = null) => {
        loadStartedAtMs = readPdfPerfNow(globalObject);
        reportedSourceErrorForCurrentLoad = false;
        setStatusError("");
        syncActionVisibility();
        updateSiblingControls();
        if (isEmbeddedPdfPreviewSupported(globalObject)) {
            if (isSystemGrant()) {
                loader.load(
                    {
                        displayPath: currentFile.displayPath,
                        fileName: currentFile.fileName,
                        fileUrl: currentFile.fileUrl,
                        kind: "system",
                        mimeType: currentFile.mimeType,
                        readBase64: currentFile.readBase64,
                    },
                    { cacheBustToken }
                );
            } else {
                loader.load(currentFile.relativePath, { cacheBustToken });
            }
        } else {
            loader.unload();
            renderFallbackCard(fallbackReasonForUnavailablePreview());
            emitPdfViewportLog(
                options.log,
                "trace",
                "pdf.load",
                {
                    duration_ms: measurePdfDurationMs(loadStartedAtMs, globalObject),
                    previewSupported: false,
                    sourceKind: currentFile.sourceKind,
                    viaBlob: false,
                },
                null
            );
        }
        void runWasmInspection();
    };

    const bind = (element, eventName, handler) => {
        element.addEventListener(eventName, handler);
        disposers.push(() => element.removeEventListener(eventName, handler));
    };

    bind(dom.prevButton, "click", () => {
        const nav = resolveSiblingNavigation(siblings, currentFile.relativePath);
        if (nav.previousPath !== null) {
            options.onNavigateSibling?.(nav.previousPath);
        }
    });
    bind(dom.nextButton, "click", () => {
        const nav = resolveSiblingNavigation(siblings, currentFile.relativePath);
        if (nav.nextPath !== null) {
            options.onNavigateSibling?.(nav.nextPath);
        }
    });
    bind(dom.reloadButton, "click", () => {
        loadCurrentFile(Date.now());
    });
    if (dom.inspectorButton !== null) {
        bind(dom.inspectorButton, "click", () => toggleSideView("inspector"));
    }
    if (dom.toolsButton !== null) {
        bind(dom.toolsButton, "click", () => toggleSideView("tools"));
    }
    bind(dom.openWindowButton, "click", () => {
        if (currentFile.relativePath.length > 0) {
            options.onOpenInWindow?.(currentFile.relativePath);
        }
    });
    bind(dom.revealButton, "click", () => handleRevealFile());
    bind(dom.openExternalButton, "click", () => handleOpenExternally());

    loadCurrentFile();

    return {
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            inspectionGeneration += 1;
            inlineInspector?.dispose();
            inlineInspector = null;
            inlineToolkit?.dispose();
            inlineToolkit = null;
            loader.dispose();
            blankActiveFrame();
            for (const disposeListener of disposers) {
                disposeListener();
            }
            disposers.length = 0;
            options.container.replaceChildren();
        },
        getCurrentRelativePath: () => currentFile.relativePath,
        getCurrentSourceKey: () =>
            currentFile.sourceKind === "system"
                ? `system:${currentFile.grantToken ?? currentFile.displayPath}`
                : `vault:${currentFile.relativePath}`,
        getInspectionState: () => inspectionState,
        loadFile(nextFile) {
            if (disposed) {
                return;
            }
            currentFile = normalizeFileDescriptor(nextFile);
            loadCurrentFile();
        },
        refreshInspection: () => runWasmInspection(),
        reload(cacheBustToken = Date.now()) {
            if (!disposed) {
                loadCurrentFile(cacheBustToken);
            }
        },
        restoreIfTrimmed() {
            if (!disposed) {
                loader.restoreIfTrimmed();
            }
        },
        setSiblings(nextSiblings) {
            siblings = Array.isArray(nextSiblings) ? nextSiblings : [];
            updateSiblingControls();
        },
        setWasmEnabled(nextEnabled) {
            const normalized = Boolean(nextEnabled);
            if (normalized === wasmEnabled) {
                return;
            }
            wasmEnabled = normalized;
            if (!isSystemGrant()) {
                void runWasmInspection();
            } else {
                inspectionState = { ...inspectionState, wasmEnabled };
                emitInspectionUpdate();
            }
        },
        trimMemory() {
            loader.trimMemory();
        },
    };
}

/**
 * Builds a semantic status badge delegating to `ui.components.createBadge` when available.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional UI kit namespace.
 * @param {string} label Badge label.
 * @param {"accent" | "danger" | "neutral" | "success" | "warn"} tone Semantic tone.
 * @param {boolean} [tabular] Enable tabular numerals.
 * @returns {HTMLElement}
 */
function buildViewportBadge(documentObject, ui, label, tone, tabular = false) {
    if (typeof ui?.components?.createBadge === "function") {
        return ui.components.createBadge(documentObject, {
            className: "app-pdf-chip",
            label,
            tabular,
            tone,
        });
    }
    const chip = documentObject.createElement("span");
    chip.className = `app-pdf-chip app-pdf-chip-${tone}`;
    chip.textContent = label;
    return chip;
}

/**
 * Builds a semantic notice banner delegating to `ui.components.createBanner` when available.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional UI kit namespace.
 * @param {string} message Banner copy.
 * @param {"danger" | "info" | "success" | "warn"} tone Semantic tone.
 * @returns {HTMLElement}
 */
function buildViewportBanner(documentObject, ui, message, tone) {
    if (typeof ui?.components?.createBanner === "function") {
        return ui.components.createBanner(documentObject, {
            className: `app-pdf-banner app-pdf-banner-${tone}`,
            message,
            tone,
        });
    }
    const banner = documentObject.createElement("div");
    banner.className = `app-pdf-banner app-pdf-banner-${tone}`;
    banner.setAttribute("role", tone === "danger" ? "alert" : "status");
    banner.textContent = message;
    return banner;
}

/**
 * Builds a compact neutral toolbar/fallback button delegating to `ui.components.createButton`.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional UI kit namespace.
 * @param {{ action?: string, label: string, onClick?: () => void }} spec Button options.
 * @returns {HTMLButtonElement}
 */
function buildViewportButton(documentObject, ui, spec) {
    if (typeof ui?.components?.createButton === "function") {
        return ui.components.createButton(documentObject, {
            attrs: spec.action ? { "data-action": spec.action } : undefined,
            label: spec.label,
            onClick: spec.onClick,
            size: "xs",
            variant: "default",
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs";
    if (spec.action) {
        button.setAttribute("data-action", spec.action);
    }
    button.textContent = spec.label;
    if (typeof spec.onClick === "function") {
        button.addEventListener("click", spec.onClick);
    }
    return button;
}

/**
 * Builds the PDF viewport toolbar (`createToolbar({ compact: true })`), summary bar, alert banner,
 * preview stage, and inline drawer host.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional UI kit namespace.
 * @param {{ hasDrawerToggles: boolean, hasExternalOpenSupport: boolean, hasOpenInWindow: boolean, hasRevealSupport: boolean }} flags Layout flags.
 */
function buildViewportDom(documentObject, ui, flags) {
    const shell = documentObject.createElement("div");
    shell.className = "app-pdf-viewport-shell";

    const leftGroup = documentObject.createElement("div");
    leftGroup.className = "app-pdf-toolbar-group";

    const navGroup = documentObject.createElement("div");
    navGroup.className = "app-pdf-toolbar-group";
    navGroup.hidden = true;

    const prevButton = buildViewportButton(documentObject, ui, {
        action: "prev-pdf",
        label: "Previous",
    });

    const siblingReadout = documentObject.createElement("span");
    siblingReadout.className = "app-pdf-sibling-readout";

    const nextButton = buildViewportButton(documentObject, ui, {
        action: "next-pdf",
        label: "Next",
    });

    navGroup.append(prevButton, siblingReadout, nextButton);

    const summaryBar = documentObject.createElement("div");
    summaryBar.className = "app-pdf-chip-row";

    leftGroup.append(navGroup, summaryBar);

    const rightGroup = documentObject.createElement("div");
    rightGroup.className = "app-pdf-toolbar-group";

    const reloadButton = buildViewportButton(documentObject, ui, {
        action: "reload-pdf",
        label: "Reload",
    });

    /** @type {HTMLButtonElement | null} */
    let inspectorButton = null;
    /** @type {HTMLButtonElement | null} */
    let toolsButton = null;
    if (flags.hasDrawerToggles) {
        inspectorButton = buildViewportButton(documentObject, ui, {
            action: "toggle-inspector",
            label: "Inspector",
        });
        toolsButton = buildViewportButton(documentObject, ui, {
            action: "toggle-tools",
            label: "Tools",
        });
    }

    const openWindowButton = buildViewportButton(documentObject, ui, {
        action: "open-in-window",
        label: "Open in window",
    });
    openWindowButton.hidden = !flags.hasOpenInWindow;

    const revealButton = buildViewportButton(documentObject, ui, {
        action: "reveal-pdf",
        label: "Reveal",
    });
    revealButton.hidden = !flags.hasRevealSupport;

    const openExternalButton = buildViewportButton(documentObject, ui, {
        action: "open-externally",
        label: "Open externally",
    });
    openExternalButton.hidden = !flags.hasExternalOpenSupport;

    rightGroup.appendChild(reloadButton);
    if (inspectorButton !== null && toolsButton !== null) {
        rightGroup.append(inspectorButton, toolsButton);
    }
    rightGroup.append(openWindowButton, revealButton, openExternalButton);

    const toolbar =
        typeof ui?.components?.createToolbar === "function"
            ? ui.components.createToolbar(documentObject, {
                  className: "app-pdf-toolbar",
                  compact: true,
                  left: leftGroup,
                  right: rightGroup,
              })
            : createFallbackToolbar(documentObject, leftGroup, rightGroup);

    const statusBanner = documentObject.createElement("div");
    statusBanner.className = "app-pdf-status-host";
    statusBanner.hidden = true;

    const contentSplit = documentObject.createElement("div");
    contentSplit.className = "app-pdf-content-split";

    const stage = documentObject.createElement("div");
    stage.className = "app-pdf-stage";

    const inlinePanel = documentObject.createElement("aside");
    inlinePanel.className = "app-pdf-inline-panel";
    inlinePanel.hidden = true;

    contentSplit.append(stage, inlinePanel);
    shell.append(toolbar, statusBanner, contentSplit);

    return {
        inlinePanel,
        inspectorButton,
        navGroup,
        nextButton,
        openExternalButton,
        openWindowButton,
        prevButton,
        reloadButton,
        revealButton,
        shell,
        siblingReadout,
        stage,
        statusBanner,
        summaryBar,
        toolsButton,
    };
}

function createFallbackToolbar(documentObject, leftGroup, rightGroup) {
    const toolbar = documentObject.createElement("div");
    toolbar.className = "app-pdf-toolbar";
    toolbar.append(leftGroup, rightGroup);
    return toolbar;
}

/**
 * Emits a structured PDF viewport log safely without interrupting UI rendering.
 * @param {Readonly<PluginLogApi> | null | undefined} log Scoped plugin log API.
 * @param {"error" | "info" | "trace" | "warn"} level Severity level.
 * @param {string} event Event name.
 * @param {Record<string, unknown>} fields Sanitized metadata.
 * @param {string | null} message Human summary.
 */
function emitPdfViewportLog(log, level, event, fields, message) {
    const emitter = log?.[level];
    if (typeof emitter !== "function") {
        return;
    }
    try {
        void Promise.resolve(emitter.call(log, event, fields, message)).catch(() => {});
    } catch {
        // Isolate logging errors from PDF preview recovery.
    }
}

/**
 * Invokes `inspect_pdf` via the scoped plugin transport API.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined} transport Transport adapter.
 * @param {string} relativePath Vault-relative PDF path.
 * @returns {Promise<unknown>}
 */
async function invokeInspectPdf(transport, relativePath) {
    if (typeof transport?.invokePluginCommand === "function") {
        return transport.invokePluginCommand(APP_PDF_PLUGIN_ID, "inspect_pdf", { relativePath });
    }
    if (typeof transport?.call === "function") {
        return transport.call("invoke_plugin_command", {
            command: "inspect_pdf",
            payload: { relativePath },
            pluginId: APP_PDF_PLUGIN_ID,
        });
    }
    throw new Error("WASM inspection is unavailable in this environment.");
}

/**
 * Normalizes a partial vault or system file descriptor into fixed-shape fields.
 * @param {{
 *   displayPath?: string,
 *   fileName?: string,
 *   fileUrl?: string | null,
 *   grantToken?: string | null,
 *   mimeType?: string,
 *   readBase64?: (() => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
 *   relativePath?: string,
 *   sizeBytes?: number,
 *   sourceKind?: "vault" | "system",
 * } | null | undefined} file Raw file descriptor.
 * @returns {PdfViewportFileDescriptor}
 */
function normalizeFileDescriptor(file) {
    const sourceKind = file?.sourceKind === "system" ? "system" : "vault";
    const relativePath = typeof file?.relativePath === "string" ? file.relativePath.trim() : "";
    const displayPath =
        typeof file?.displayPath === "string" && file.displayPath.trim().length > 0
            ? file.displayPath.trim()
            : relativePath;
    const fileName =
        typeof file?.fileName === "string" && file.fileName.length > 0
            ? file.fileName
            : extractFileName(displayPath || relativePath);
    const sizeBytes =
        typeof file?.sizeBytes === "number" && Number.isFinite(file.sizeBytes) && file.sizeBytes >= 0
            ? file.sizeBytes
            : 0;
    return {
        displayPath,
        fileName,
        fileUrl:
            typeof file?.fileUrl === "string" && file.fileUrl.length > 0 ? file.fileUrl : null,
        grantToken:
            typeof file?.grantToken === "string" && file.grantToken.length > 0
                ? file.grantToken
                : null,
        mimeType: typeof file?.mimeType === "string" ? file.mimeType : "application/pdf",
        readBase64: typeof file?.readBase64 === "function" ? file.readBase64 : null,
        relativePath,
        sizeBytes,
        sourceKind,
    };
}
