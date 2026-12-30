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
    formatByteSize,
    isEmbeddedPdfPreviewSupported,
    normalizeInspectionResult,
    resolveSiblingNavigation,
} from "./pdf_model.js";
import { createManagedPdfLoader } from "./pdf_source_loader.js";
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
 *   siblings?: Array<VaultFileEntry>,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 *   wasmEnabled?: boolean,
 * }} options Viewport dependencies.
 */
export function createPdfViewportController(options) {
    const documentObject = options.documentObject ?? options.container.ownerDocument;
    const globalObject = options.globalObject ?? globalThis;
    const useInlinePanels = Boolean(options.inlinePanels);

    /** @type {Array<() => void>} */
    const disposers = [];
    let currentFile = normalizeFileDescriptor(options.file);
    let siblings = Array.isArray(options.siblings) ? options.siblings : [];
    let wasmEnabled = Boolean(options.wasmEnabled);
    let disposed = false;
    let inspectionGeneration = 0;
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
    const dom = buildViewportDom(documentObject, {
        hasDrawerToggles: typeof options.onToggleDrawer === "function" || useInlinePanels,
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
            dom.statusBanner.textContent = message;
            dom.statusBanner.hidden = false;
        } else {
            dom.statusBanner.textContent = "";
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
            void options.log?.warn?.("pdf.open_externally_failed", { reason: detail });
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
            void options.log?.warn?.("pdf.reveal_failed", { reason: detail });
            setStatusError(detail);
            options.notify?.(detail, "error");
        });
    };

    const renderFallbackCard = (reasonMessage) => {
        blankActiveFrame();
        const card = documentObject.createElement("div");
        card.className = "app-pdf-fallback-card";

        const title = documentObject.createElement("h3");
        title.className = "app-pdf-fallback-title";
        title.textContent = currentFile.fileName || currentFile.displayPath || currentFile.relativePath;

        const pathLine = documentObject.createElement("p");
        pathLine.className = "app-pdf-fallback-meta";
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
        pathLine.textContent = metaParts.join(" · ");

        const copy = documentObject.createElement("p");
        copy.className = "app-pdf-fallback-copy";
        copy.textContent = reasonMessage;

        const actions = documentObject.createElement("div");
        actions.className = "app-pdf-fallback-actions";

        if (isSystemGrant()) {
            if (typeof options.onOpenFileHandlingSettings === "function") {
                const settingsBtn = documentObject.createElement("button");
                settingsBtn.type = "button";
                settingsBtn.className = "btn btn-primary btn-xs";
                settingsBtn.setAttribute("data-action", "fallback-open-file-handling");
                settingsBtn.textContent = "File handling settings";
                settingsBtn.addEventListener("click", () => options.onOpenFileHandlingSettings?.());
                actions.appendChild(settingsBtn);
            }
        } else {
            if (hasExternalOpenSupport) {
                const openBtn = documentObject.createElement("button");
                openBtn.type = "button";
                openBtn.className = "btn btn-primary btn-xs";
                openBtn.setAttribute("data-action", "fallback-open-externally");
                openBtn.textContent = "Open externally";
                openBtn.addEventListener("click", () => handleOpenExternally());
                actions.appendChild(openBtn);
            }

            if (hasRevealSupport) {
                const revealBtn = documentObject.createElement("button");
                revealBtn.type = "button";
                revealBtn.className = "btn btn-xs";
                revealBtn.textContent = "Reveal in explorer";
                revealBtn.addEventListener("click", () => handleRevealFile());
                actions.appendChild(revealBtn);
            }

            if (typeof options.onToggleDrawer === "function" || useInlinePanels) {
                const toolsBtn = documentObject.createElement("button");
                toolsBtn.type = "button";
                toolsBtn.className = "btn btn-xs";
                toolsBtn.setAttribute("data-action", "fallback-open-tools");
                toolsBtn.textContent = "Open PDF tools";
                toolsBtn.addEventListener("click", () => toggleSideView("tools"));
                actions.appendChild(toolsBtn);
            }
        }

        if (actions.childNodes.length > 0) {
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
        onError: (message) => {
            setStatusError(message);
        },
        onSourceReady: (sourceUrl) => {
            if (disposed) {
                return;
            }
            if (!isEmbeddedPdfPreviewSupported(globalObject)) {
                renderFallbackCard(fallbackReasonForUnavailablePreview());
                return;
            }
            if (sourceUrl === null) {
                renderFallbackCard(
                    isSystemGrant()
                        ? "Embedded PDF preview is unavailable for this system file."
                        : "Embedded PDF preview is unavailable in this environment. Use Open externally to view this file."
                );
                return;
            }
            blankActiveFrame();
            const frame = documentObject.createElement("iframe");
            frame.className = "app-pdf-frame";
            frame.setAttribute("title", currentFile.fileName || "PDF preview");
            frame.setAttribute("src", sourceUrl);
            activeFrame = frame;
            dom.stage.replaceChildren(frame);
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
        dom.inspectorButton.className =
            activeInlinePanel === "inspector"
                ? "btn btn-xs is-active"
                : "btn btn-xs";
        dom.toolsButton.className =
            activeInlinePanel === "tools"
                ? "btn btn-xs is-active"
                : "btn btn-xs";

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
            const readOnlyChip = documentObject.createElement("span");
            readOnlyChip.className = "app-pdf-chip app-pdf-chip-neutral";
            readOnlyChip.textContent = "Read-only system file";
            fragment.appendChild(readOnlyChip);
            dom.summaryBar.replaceChildren(fragment);
            return;
        }
        if (!wasmEnabled) {
            const muted = documentObject.createElement("span");
            muted.className = "app-pdf-chip app-pdf-chip-neutral";
            muted.textContent = "WASM disabled";
            fragment.appendChild(muted);
            dom.summaryBar.replaceChildren(fragment);
            return;
        }
        if (inspectionState.loading) {
            const loadingChip = documentObject.createElement("span");
            loadingChip.className = "app-pdf-chip app-pdf-chip-neutral";
            loadingChip.textContent = "Inspecting PDF...";
            fragment.appendChild(loadingChip);
            dom.summaryBar.replaceChildren(fragment);
            return;
        }
        if (inspectionState.error !== null || inspectionState.report === null) {
            const warnChip = documentObject.createElement("span");
            warnChip.className = "app-pdf-chip app-pdf-chip-warn";
            warnChip.textContent = "Inspection unavailable";
            fragment.appendChild(warnChip);
            dom.summaryBar.replaceChildren(fragment);
            return;
        }

        const report = inspectionState.report;
        /** @type {Array<{ label: string, tone: string }>} */
        const chips = [
            {
                label: report.isValidPdf ? "Valid PDF" : "Unverified PDF",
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
        for (const item of chips) {
            const node = documentObject.createElement("span");
            node.className = `app-pdf-chip app-pdf-chip-${item.tone}`;
            node.textContent = item.label;
            fragment.appendChild(node);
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
            void options.log?.warn?.("pdf.wasm_inspect_failed", { reason });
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
    bind(dom.inspectorButton, "click", () => toggleSideView("inspector"));
    bind(dom.toolsButton, "click", () => toggleSideView("tools"));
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
 * Builds the PDF viewport toolbar, summary bar, alert banner, preview stage, and inline drawer host.
 * @param {Document} documentObject DOM document factory.
 * @param {{ hasDrawerToggles: boolean, hasExternalOpenSupport: boolean, hasOpenInWindow: boolean, hasRevealSupport: boolean }} flags Layout flags.
 */
function buildViewportDom(documentObject, flags) {
    const shell = documentObject.createElement("div");
    shell.className = "app-pdf-viewport-shell";

    const toolbar = documentObject.createElement("div");
    toolbar.className = "app-pdf-toolbar";

    const leftGroup = documentObject.createElement("div");
    leftGroup.className = "app-pdf-toolbar-group";

    const navGroup = documentObject.createElement("div");
    navGroup.className = "app-pdf-toolbar-group";
    navGroup.hidden = true;

    const prevButton = documentObject.createElement("button");
    prevButton.type = "button";
    prevButton.className = "btn btn-xs";
    prevButton.setAttribute("data-action", "prev-pdf");
    prevButton.textContent = "Previous";

    const siblingReadout = documentObject.createElement("span");
    siblingReadout.className = "app-pdf-sibling-readout";

    const nextButton = documentObject.createElement("button");
    nextButton.type = "button";
    nextButton.className = "btn btn-xs";
    nextButton.setAttribute("data-action", "next-pdf");
    nextButton.textContent = "Next";

    navGroup.append(prevButton, siblingReadout, nextButton);

    const summaryBar = documentObject.createElement("div");
    summaryBar.className = "app-pdf-chip-row";

    leftGroup.append(navGroup, summaryBar);

    const rightGroup = documentObject.createElement("div");
    rightGroup.className = "app-pdf-toolbar-group";

    const reloadButton = documentObject.createElement("button");
    reloadButton.type = "button";
    reloadButton.className = "btn btn-xs";
    reloadButton.setAttribute("data-action", "reload-pdf");
    reloadButton.textContent = "Reload";

    const inspectorButton = documentObject.createElement("button");
    inspectorButton.type = "button";
    inspectorButton.className = "btn btn-xs";
    inspectorButton.setAttribute("data-action", "toggle-inspector");
    inspectorButton.textContent = "Inspector";
    inspectorButton.hidden = !flags.hasDrawerToggles;

    const toolsButton = documentObject.createElement("button");
    toolsButton.type = "button";
    toolsButton.className = "btn btn-xs";
    toolsButton.setAttribute("data-action", "toggle-tools");
    toolsButton.textContent = "Tools";
    toolsButton.hidden = !flags.hasDrawerToggles;

    const openWindowButton = documentObject.createElement("button");
    openWindowButton.type = "button";
    openWindowButton.className = "btn btn-xs";
    openWindowButton.setAttribute("data-action", "open-in-window");
    openWindowButton.textContent = "Open in window";
    openWindowButton.hidden = !flags.hasOpenInWindow;

    const revealButton = documentObject.createElement("button");
    revealButton.type = "button";
    revealButton.className = "btn btn-xs";
    revealButton.setAttribute("data-action", "reveal-pdf");
    revealButton.textContent = "Reveal";
    revealButton.hidden = !flags.hasRevealSupport;

    const openExternalButton = documentObject.createElement("button");
    openExternalButton.type = "button";
    openExternalButton.className = "btn btn-primary btn-xs";
    openExternalButton.setAttribute("data-action", "open-externally");
    openExternalButton.textContent = "Open externally";
    openExternalButton.hidden = !flags.hasExternalOpenSupport;

    rightGroup.append(
        reloadButton,
        inspectorButton,
        toolsButton,
        openWindowButton,
        revealButton,
        openExternalButton
    );
    toolbar.append(leftGroup, rightGroup);

    const statusBanner = documentObject.createElement("div");
    statusBanner.className = "app-pdf-banner app-pdf-banner-danger";
    statusBanner.setAttribute("role", "alert");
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
