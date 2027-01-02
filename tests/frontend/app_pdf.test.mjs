// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { createPluginMediaUrlPool } from "../../frontend/shared/plugin_media_urls.js";
import { createPluginVaultWatcher } from "../../frontend/shared/plugin_vault_watch.js";
import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import {
    APP_PDF_PLUGIN_ID,
    APP_PDF_VIEWER_WINDOW_TYPE_ID,
    StratomiconPdfViewer,
    activate,
    disposePluginRuntime,
    trimPluginMemory,
} from "../../plugins/core/app-pdf/ui/app-pdf.js";
import { assemblePdfFromPlan } from "../../plugins/core/app-pdf/ui/pdf_assembler.js";
import {
    createPdfInspectorController,
    formatInspectionSummaryText,
} from "../../plugins/core/app-pdf/ui/pdf_inspector_view.js";
import {
    MAX_SPLIT_OUTPUT_FILES,
    MAX_VAULT_BINARY_BYTES,
    buildUniqueSiblingPdfPath,
    computeRemoveComplement,
    decodeBase64ToBytes,
    encodeBytesToBase64,
    formatPageDimensions,
    isEmbeddedPdfPreviewSupported,
    normalizeInspectionResult,
    parsePageRanges,
    parseSplitSpec,
} from "../../plugins/core/app-pdf/ui/pdf_model.js";
import {
    createManagedPdfLoader,
    disposeAllPdfLoaders,
    isSafePdfSourceUrl,
} from "../../plugins/core/app-pdf/ui/pdf_source_loader.js";
import { createPdfToolkitController } from "../../plugins/core/app-pdf/ui/pdf_toolkit_panel.js";
import { createPdfViewerWorkspaceController } from "../../plugins/core/app-pdf/ui/pdf_viewer_workspace.js";
import { createPdfViewportController } from "../../plugins/core/app-pdf/ui/pdf_viewport.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

const SAMPLE_PDF_BYTES = new TextEncoder().encode("%PDF-1.7\n%sample\n%%EOF\n");
const SAMPLE_PDF_BASE64 = encodeBytesToBase64(SAMPLE_PDF_BYTES);

function createSampleInspection(overrides = {}) {
    return normalizeInspectionResult({
        canTransform: true,
        fileSizeBytes: 4096,
        hasEofMarker: true,
        hasTrailer: true,
        hasXrefStream: false,
        info: {
            author: "Stefan",
            creator: "Writer",
            keywords: "pdf, test",
            producer: "Generator",
            subject: "Manual",
            title: "Sample PDF",
        },
        isEncrypted: false,
        isLinearized: false,
        isValidPdf: true,
        pageCount: 4,
        pageCountExact: true,
        pages: [
            { heightPt: 841.89, index: 1, rotation: 0, widthPt: 595.28 },
            { heightPt: 841.89, index: 2, rotation: 90, widthPt: 595.28 },
            { heightPt: 792, index: 3, rotation: 0, widthPt: 612 },
            { heightPt: 792, index: 4, rotation: 180, widthPt: 612 },
        ],
        pdfVersion: "1.7",
        transformBlockReason: null,
        ...overrides,
    });
}

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

test("pdf_model parses page ranges, complements, split specs, paper labels, sibling paths, and Base64", () => {
    assert.deepEqual(parsePageRanges("1, 3-5, last", 6), {
        ok: true,
        pages: [1, 3, 4, 5, 6],
    });
    assert.deepEqual(parsePageRanges("odd", 5), { ok: true, pages: [1, 3, 5] });
    assert.deepEqual(parsePageRanges("even", 5), { ok: true, pages: [2, 4] });
    assert.deepEqual(parsePageRanges("3-1, 1", 4, { allowDuplicates: true }), {
        ok: true,
        pages: [3, 2, 1, 1],
    });
    assert.equal(parsePageRanges("9", 4).ok, false);
    assert.equal(parsePageRanges("", 4).ok, false);

    assert.deepEqual(computeRemoveComplement([2, 4], 5), { ok: true, pages: [1, 3, 5] });
    assert.equal(computeRemoveComplement([1, 2], 2).ok, false);

    const everySplit = parseSplitSpec("every", "2", 5);
    assert.equal(everySplit.ok, true);
    assert.equal(everySplit.chunks?.length, 3);
    assert.deepEqual(
        everySplit.chunks?.map((chunk) => chunk.pages),
        [[1, 2], [3, 4], [5]]
    );

    const rangesSplit = parseSplitSpec("ranges", "1-2; 3-5", 5);
    assert.equal(rangesSplit.ok, true);
    assert.deepEqual(
        rangesSplit.chunks?.map((chunk) => chunk.pages),
        [
            [1, 2],
            [3, 4, 5],
        ]
    );
    assert.equal(parseSplitSpec("every", "1", MAX_SPLIT_OUTPUT_FILES + 1).ok, false);

    assert.ok(formatPageDimensions(595.28, 841.89, 0).includes("A4 portrait"));
    assert.ok(formatPageDimensions(595.28, 841.89, 90).includes("A4 landscape"));
    assert.ok(formatPageDimensions(595.28, 841.89, 90).includes("90°"));
    assert.ok(formatPageDimensions(612, 792, 0).includes("Letter portrait"));

    const existing = new Set(["docs/report.pdf", "docs/report-extract.pdf"]);
    assert.equal(
        buildUniqueSiblingPdfPath("docs/report.pdf", "extract", existing),
        "docs/report-extract-2.pdf"
    );
    assert.equal(
        buildUniqueSiblingPdfPath("report.pdf", "Trimmed Copy!", new Set()),
        "report-trimmed-copy.pdf"
    );

    const roundTripBytes = new Uint8Array([0, 1, 127, 128, 254, 255]);
    assert.deepEqual(decodeBase64ToBytes(encodeBytesToBase64(roundTripBytes)), roundTripBytes);

    assert.equal(isEmbeddedPdfPreviewSupported(/** @type {any} */ ({ navigator: { pdfViewerEnabled: false } })), false);
    assert.equal(isEmbeddedPdfPreviewSupported(/** @type {any} */ ({ navigator: { pdfViewerEnabled: true } })), true);
    assert.equal(isEmbeddedPdfPreviewSupported(/** @type {any} */ ({ navigator: {} })), true);
});

test("pdf_assembler splices lit, hex, and slice parts and rejects invalid or out-of-bounds plans", () => {
    const source = new TextEncoder().encode("HEADER[BINARY_STREAM_DATA]TAIL");
    const plan = {
        outputByteLength: 29,
        pageCount: 1,
        parts: [
            { t: /** @type {const} */ ("lit"), v: "%PDF-1.7\n" },
            { t: /** @type {const} */ ("hex"), v: "25e2e3cfd30a" },
            { l: 14, o: 7, t: /** @type {const} */ ("slice") },
        ],
    };
    const assembled = assemblePdfFromPlan(source, plan);
    assert.equal(assembled.byteLength, 29);
    assert.equal(new TextDecoder().decode(assembled.subarray(0, 9)), "%PDF-1.7\n");
    assert.deepEqual([...assembled.subarray(9, 15)], [0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]);
    assert.equal(new TextDecoder().decode(assembled.subarray(15)), "BINARY_STREAM_");

    assert.throws(
        () =>
            assemblePdfFromPlan(source, {
                outputByteLength: 50,
                parts: [{ l: 50, o: 5, t: "slice" }],
            }),
        /out of source bounds/
    );
    assert.throws(
        () =>
            assemblePdfFromPlan(source, {
                outputByteLength: MAX_VAULT_BINARY_BYTES + 1,
                parts: [{ t: "lit", v: "x" }],
            }),
        /exceeds allowed binary file limits/
    );
    assert.throws(
        () =>
            assemblePdfFromPlan(source, {
                outputByteLength: 5,
                parts: [{ t: "lit", v: "abc" }],
            }),
        /does not match plan length/
    );
});

test("pdf_source_loader manages Blob fallback, trimPluginMemory, visibility restore, and scoped teardown", async (t) => {
    t.after(() => disposeAllPdfLoaders(null));
    const doc = createMockDocument();
    doc.visibilityState = "hidden";
    const revokedUrls = [];
    const createdUrls = [];
    const globalStub = {
        Blob: globalThis.Blob,
        URL: {
            createObjectURL() {
                const url = `blob:pdf-${createdUrls.length + 1}`;
                createdUrls.push(url);
                return url;
            },
            revokeObjectURL(url) {
                revokedUrls.push(url);
            },
        },
        atob: globalThis.atob,
        document: doc,
    };

    const readySources = [];
    let trimCount = 0;
    const loader = createManagedPdfLoader({
        documentObject: doc,
        globalObject: /** @type {any} */ (globalStub),
        onSourceReady(url) {
            readySources.push(url);
        },
        onTrimmed() {
            trimCount += 1;
        },
        scope: "lazy",
        transport: /** @type {any} */ ({
            async readVaultFileBase64() {
                return { bytesBase64: SAMPLE_PDF_BASE64, mimeType: "application/pdf" };
            },
        }),
    });

    loader.load("docs/manual.pdf");
    await flushMicrotasks();
    assert.deepEqual(readySources, ["blob:pdf-1"]);

    trimPluginMemory();
    assert.equal(loader.isTrimmed(), true);
    assert.deepEqual(revokedUrls, ["blob:pdf-1"]);
    assert.ok(trimCount >= 1);

    doc.visibilityState = "visible";
    doc.dispatchEvent({ type: "visibilitychange" });
    await flushMicrotasks();
    assert.equal(loader.isTrimmed(), false);
    assert.deepEqual(readySources, ["blob:pdf-1", "blob:pdf-2"]);

    loader.dispose();
    assert.deepEqual(revokedUrls, ["blob:pdf-1", "blob:pdf-2"]);
});

test("pdf_inspector_view renders metadata, pages, badges, and WASM-disabled notice cleanly", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    let copiedText = "";
    const inspector = createPdfInspectorController({
        container,
        documentObject: doc,
        onCopySummary(text) {
            copiedText = text;
        },
    });

    const disabledState = {
        error: null,
        file: { fileName: "spec.pdf", relativePath: "docs/spec.pdf", sizeBytes: 2048 },
        loading: false,
        report: null,
        wasmEnabled: false,
    };
    inspector.update(disabledState);
    assert.ok(container.textContent.includes("WebAssembly is disabled"));

    const loadedState = {
        error: null,
        file: { fileName: "spec.pdf", relativePath: "docs/spec.pdf", sizeBytes: 4096 },
        loading: false,
        report: createSampleInspection(),
        wasmEnabled: true,
    };
    inspector.update(loadedState);
    assert.ok(container.textContent.includes("Valid PDF"));
    assert.ok(container.textContent.includes("PDF 1.7"));
    assert.ok(container.textContent.includes("Sample PDF"));
    assert.ok(container.textContent.includes("A4 portrait"));

    container.querySelector('[data-action="copy-inspection"]').click();
    assert.ok(copiedText.includes("Title: Sample PDF"));
    assert.ok(formatInspectionSummaryText(loadedState).includes("Pages: 4"));

    inspector.dispose();
    assert.equal(container.childNodes.length, 0);
});

test("pdf_toolkit_panel executes extract, remove, split, rotate/reorder, and metadata transforms into sibling files", async () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    const transformCalls = [];
    const createdWrites = [];
    const openedPaths = [];
    let readCount = 0;

    const toolkit = createPdfToolkitController({
        container,
        documentObject: doc,
        files: /** @type {any} */ ({
            async createBinaryVaultFile(relativePath, bytesBase64) {
                createdWrites.push({ bytesBase64, relativePath });
            },
        }),
        getKnownVaultPaths: () => ["docs/manual.pdf", "docs/manual-extract.pdf"],
        onOpenCreatedFile(path) {
            openedPaths.push(path);
        },
        transport: /** @type {any} */ ({
            async invokePluginCommand(pluginId, command, payload) {
                transformCalls.push({ command, payload, pluginId });
                return {
                    objectCount: 4,
                    outputByteLength: SAMPLE_PDF_BYTES.byteLength,
                    pageCount: payload.pages.length,
                    parts: [{ l: SAMPLE_PDF_BYTES.byteLength, o: 0, t: "slice" }],
                };
            },
            async readVaultFileBase64() {
                readCount += 1;
                return { bytesBase64: SAMPLE_PDF_BASE64, mimeType: "application/pdf" };
            },
        }),
    });

    toolkit.update({
        error: null,
        file: { fileName: "manual.pdf", relativePath: "docs/manual.pdf", sizeBytes: 4096 },
        loading: false,
        report: createSampleInspection(),
        wasmEnabled: true,
    });

    // 1. Extract pages 1-2 -> collision-free sibling docs/manual-extract-2.pdf
    const rangeInput = container.querySelector('[data-field="extract-ranges"]');
    rangeInput.value = "1-2";
    rangeInput.dispatchEvent({ type: "input" });
    container.querySelector('[data-action="extract-pages"]').click();
    await flushMicrotasks();

    assert.equal(transformCalls.length, 1);
    assert.equal(transformCalls[0].pluginId, APP_PDF_PLUGIN_ID);
    assert.equal(transformCalls[0].command, "plan_pdf_transform");
    assert.deepEqual(transformCalls[0].payload.pages, [
        { page: 1, rotateDelta: 0 },
        { page: 2, rotateDelta: 0 },
    ]);
    assert.equal(createdWrites[0].relativePath, "docs/manual-extract-2.pdf");

    // Clicking Open routes through onOpenCreatedFile
    container.querySelector('[data-action="open-created-pdf"]').click();
    assert.deepEqual(openedPaths, ["docs/manual-extract-2.pdf"]);

    // 2. Remove pages 1-2 -> keeps complement [3, 4]
    container.querySelector('[data-action="remove-pages"]').click();
    await flushMicrotasks();
    assert.deepEqual(transformCalls[1].payload.pages, [
        { page: 3, rotateDelta: 0 },
        { page: 4, rotateDelta: 0 },
    ]);
    assert.equal(createdWrites[1].relativePath, "docs/manual-trimmed.pdf");

    // 3. Split every 2 pages -> creates 2 files with a single binary read for the batch
    const readsBeforeSplit = readCount;
    toolkit.setActiveTab("split");
    container.querySelector('[data-action="split-pdf"]').click();
    await flushMicrotasks();
    assert.equal(readCount - readsBeforeSplit, 1, "split batch must read source PDF once");
    assert.equal(createdWrites[2].relativePath, "docs/manual-part-01.pdf");
    assert.equal(createdWrites[3].relativePath, "docs/manual-part-02.pdf");

    // 4. Rotate & reorder -> rotate page 1 by +90 and save
    toolkit.setActiveTab("reorder");
    container.querySelector('[data-action="rotate-page-90"]').click();
    container.querySelector('[data-action="save-reordered-pdf"]').click();
    await flushMicrotasks();
    assert.equal(transformCalls[4].payload.pages[0].rotateDelta, 90);
    assert.equal(createdWrites[4].relativePath, "docs/manual-edited.pdf");

    // 5. Metadata strip
    toolkit.setActiveTab("metadata");
    container.querySelector('[data-action="strip-metadata-pdf"]').click();
    await flushMicrotasks();
    assert.deepEqual(transformCalls[5].payload.metadata, { mode: "strip" });
    assert.equal(createdWrites[5].relativePath, "docs/manual-clean.pdf");

    // 6. Encrypted PDF disables toolkit controls cleanly
    toolkit.update({
        error: null,
        file: { fileName: "locked.pdf", relativePath: "docs/locked.pdf", sizeBytes: 4096 },
        loading: false,
        report: createSampleInspection({
            canTransform: false,
            isEncrypted: true,
            transformBlockReason: "Encrypted PDFs cannot be modified.",
        }),
        wasmEnabled: true,
    });
    assert.ok(container.textContent.includes("Encrypted PDFs cannot be modified."));
    assert.equal(container.querySelector('[data-action="extract-pages"]'), null);

    toolkit.dispose();
});

test("app-pdf activate() registers multi-window viewer, Right drawers, cross-platform fallback, and openVaultFile routing", async (t) => {
    const doc = createMockDocument();
    let registeredWindowType = null;
    const registeredDrawers = [];
    const openedVaultFiles = [];
    const shellListeners = new Map();

    const transport = {
        async invokePluginCommand(_pluginId, command, payload) {
            if (command === "inspect_pdf") {
                return createSampleInspection();
            }
            if (command === "plan_pdf_transform") {
                return {
                    objectCount: 4,
                    outputByteLength: SAMPLE_PDF_BYTES.byteLength,
                    pageCount: payload.pages.length,
                    parts: [{ l: SAMPLE_PDF_BYTES.byteLength, o: 0, t: "slice" }],
                };
            }
            return null;
        },
        async listPlugins() {
            return [{ active: true, id: APP_PDF_PLUGIN_ID, wasmEnabled: true }];
        },
        async listVaultFiles() {
            return [
                {
                    entityDirective: null,
                    entityId: null,
                    fileName: "guide.pdf",
                    isNom: false,
                    relativePath: "docs/guide.pdf",
                    sizeBytes: 4096,
                },
            ];
        },
        async openFileExternally() {},
        async readVaultFileBase64() {
            return { bytesBase64: SAMPLE_PDF_BASE64, mimeType: "application/pdf" };
        },
        resolveVaultFileUrl(relativePath) {
            return `stratomicon-plugin://localhost/vault/${relativePath}`;
        },
    };

    const writtenFiles = [];
    const globalObject = /** @type {any} */ ({
        HTMLElement: globalThis.HTMLElement,
        atob: globalThis.atob,
        btoa: globalThis.btoa,
        document: doc,
        navigator: { pdfViewerEnabled: false },
    });

    const activation = await activate(
        /** @type {any} */ ({
            documentObject: doc,
            files: {
                async createBinaryVaultFile(relativePath, bytesBase64) {
                    writtenFiles.push({ bytesBase64, relativePath });
                },
            },
            globalObject,
            log: { warn() {} },
            shell: {
                getVaultEpoch: () => 1,
                notify() {},
                on(topic, handler) {
                    shellListeners.set(topic, handler);
                    return () => shellListeners.delete(topic);
                },
                openVaultFile(relativePath, options) {
                    openedVaultFiles.push({ options, relativePath });
                    return Promise.resolve(true);
                },
                mountWindowSlot(slotId, mountOrOptions) {
                    registeredWindowType =
                        typeof mountOrOptions === "function"
                            ? { id: slotId, mount: mountOrOptions }
                            : { id: slotId, ...mountOrOptions };
                    return () => {};
                },
            },
            state: {
                markDirty() {},
                registerProvider() {
                    return () => {};
                },
            },
            transport,
        })
    );
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    assert.equal(registeredWindowType.id, APP_PDF_VIEWER_WINDOW_TYPE_ID);
    assert.equal(registeredWindowType.ribbonVisible, false);
    assert.equal(typeof registeredWindowType.mount, "function");

    const windowContainer = doc.createElement("div");
    let headerTitle = "";
    let headerBadge = null;
    const unmountWindow = registeredWindowType.mount({
        container: windowContainer,
        launchParams: {
            opened: { fileName: "guide.pdf", sizeBytes: 4096, wasmEnabled: true },
            relativePath: "docs/guide.pdf",
        },
        signal: new AbortController().signal,
        windowId: "win-pdf-1",
        windowShell: {
            activateDrawerView() {},
            onCaptureCloseState: () => () => {},
            registerDrawerView(side, spec) {
                registeredDrawers.push({ side, spec });
                return () => {};
            },
            setDrawerOpen() {},
            setHeaderBadge(text, tone) {
                headerBadge = { text, tone };
            },
            setSubtitle() {},
            setTitle(title) {
                headerTitle = title;
            },
        },
    });
    t.after(() => unmountWindow());

    await flushMicrotasks();
    assert.equal(headerTitle, "guide.pdf");
    assert.deepEqual(headerBadge, { text: "PDF · 4p", tone: "info" });
    assert.equal(registeredWindowType.findWindowForVaultFile("docs/guide.pdf"), "win-pdf-1");
    assert.deepEqual(
        registeredDrawers.map((entry) => `${entry.side}:${entry.spec.id}:${entry.spec.icon}`),
        ["right:inspector:outline", "right:tools:edit"]
    );
    // WebView without embedded PDF support renders inspection card instead of blank iframe
    assert.equal(windowContainer.querySelector("iframe"), null);
    assert.ok(windowContainer.querySelector(".app-pdf-fallback-card"));

    // Mount the Tools drawer and execute an Extract job -> Open routes via shell.openVaultFile
    const toolsContainer = doc.createElement("div");
    const unmountTools = registeredDrawers[1].spec.mount(toolsContainer);
    t.after(() => unmountTools());
    toolsContainer.querySelector('[data-action="extract-pages"]').click();
    await flushMicrotasks();
    assert.equal(writtenFiles.length, 1);
    assert.equal(writtenFiles[0].relativePath, "docs/guide-extract.pdf");

    toolsContainer.querySelector('[data-action="open-created-pdf"]').click();
    assert.deepEqual(openedVaultFiles, [
        { options: { newWindow: true }, relativePath: "docs/guide-extract.pdf" },
    ]);

    // disposePluginRuntime() while activate() is active must keep workspace window alive
    disposePluginRuntime();
    assert.equal(registeredWindowType.findWindowForVaultFile("docs/guide.pdf"), "win-pdf-1");
});

test("<stratomicon-pdf-viewer> renders once per context, supports inline tools/inspector, and cleans up on abort and trim", async (t) => {
    t.after(() => disposeAllPdfLoaders(null));
    const doc = createMockDocument();
    doc.registerCustomElement("stratomicon-pdf-viewer", StratomiconPdfViewer);
    const viewer = doc.createElement("stratomicon-pdf-viewer");
    doc.body.appendChild(viewer);

    let inspectCalls = 0;
    const abortController = new AbortController();
    viewer.setPluginContext(
        /** @type {any} */ ({
            file: { fileName: "inline.pdf", relativePath: "docs/inline.pdf", sizeBytes: 1024 },
            files: {
                async createBinaryVaultFile() {},
            },
            handler: {
                extensions: [".pdf"],
                mimeTypes: ["application/pdf"],
                mode: "view",
                priority: 100,
            },
            hasWasm: true,
            log: { warn() {} },
            pluginId: APP_PDF_PLUGIN_ID,
            signal: abortController.signal,
            syncRules: null,
            transport: {
                async invokePluginCommand() {
                    inspectCalls += 1;
                    return createSampleInspection();
                },
                resolveVaultFileUrl(relativePath) {
                    return `stratomicon-plugin://localhost/vault/${relativePath}`;
                },
            },
            wasmEnabled: true,
        })
    );

    await flushMicrotasks();
    assert.equal(inspectCalls, 1, "embedded viewer must invoke WASM inspect once per context");
    const frame = viewer.querySelector("iframe");
    assert.ok(frame, "embedded viewer must render iframe when pdfViewerEnabled is not false");

    // Toggle inline inspector panel
    viewer.querySelector('[data-action="toggle-inspector"]').click();
    assert.ok(viewer.textContent.includes("Document metadata"));

    // trimMemory blanks iframe to about:blank
    viewer.trimMemory();
    assert.equal(frame.getAttribute("src"), "about:blank");

    // Abort disposes cleanly
    abortController.abort();
    assert.equal(viewer.childNodes.length, 0);
});

test("app-pdf toolkit keeps range input and page chips synchronized in both directions and encodes multi-chunk Base64 cleanly", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const { createPdfToolkitController } = await import(
        "../../plugins/core/app-pdf/ui/pdf_toolkit_panel.js"
    );
    const { decodeBase64ToBytes, encodeBytesToBase64 } = await import(
        "../../plugins/core/app-pdf/ui/pdf_model.js"
    );

    const largeBytes = new Uint8Array(40_961);
    for (let i = 0; i < largeBytes.length; i += 1) {
        largeBytes[i] = (i * 29) & 0xff;
    }
    const encoded = encodeBytesToBase64(largeBytes);
    assert.deepEqual(decodeBase64ToBytes(encoded), largeBytes);

    const controller = createPdfToolkitController({
        container,
        documentObject: doc,
        globalObject: /** @type {any} */ (globalThis),
        onOpenCreatedFile() {},
        onToast() {},
        transport: /** @type {any} */ ({}),
    });
    t.after(() => controller.dispose());
    controller.update({
        error: null,
        file: { fileName: "guide.pdf", relativePath: "docs/guide.pdf", sizeBytes: 1024 },
        loading: false,
        report: createSampleInspection(),
        wasmEnabled: true,
    });

    const rangeInput = container.querySelector('[data-field="extract-ranges"]');
    assert.ok(rangeInput);
    rangeInput.value = "1, 3";
    rangeInput.dispatchEvent({ type: "input" });

    const chip1 = container.querySelector('[data-page="1"]');
    const chip2 = container.querySelector('[data-page="2"]');
    const chip3 = container.querySelector('[data-page="3"]');
    assert.equal(chip1.getAttribute("aria-pressed"), "true");
    assert.equal(chip2.getAttribute("aria-pressed"), "false");
    assert.equal(chip3.getAttribute("aria-pressed"), "true");

    // Clicking chip 2 after typing "1, 3" must add page 2 to "1, 3" -> "1-3" rather than reverting to initial render state.
    chip2.click();
    const updatedInput = container.querySelector('[data-field="extract-ranges"]');
    assert.equal(updatedInput.value, "1-3");
});

test("app-pdf:viewer supports host-granted out-of-vault system PDFs, Blob fallback, read-only panels, WebKitGTK fallback, and grant revocation", async (t) => {
    const doc = createMockDocument();
    doc.visibilityState = "visible";
    let registeredWindowType = null;
    let registeredStateProvider = null;
    const openedSettingsTabs = [];
    const copiedTexts = [];
    const inspectCalls = [];
    const externalOpenCalls = [];
    const revealCalls = [];
    const createdBlobs = [];
    const revokedBlobs = [];
    const revokedGrantTokens = [];

    const globalObject = /** @type {any} */ ({
        Blob: globalThis.Blob,
        HTMLElement: globalThis.HTMLElement,
        URL: {
            createObjectURL(blob) {
                const url = `blob:sys-pdf-${createdBlobs.length + 1}`;
                createdBlobs.push({ blob, url });
                return url;
            },
            revokeObjectURL(url) {
                revokedBlobs.push(url);
            },
        },
        atob: globalThis.atob,
        btoa: globalThis.btoa,
        document: doc,
        navigator: { pdfViewerEnabled: true },
    });

    const transport = {
        async invokePluginCommand(_pluginId, command, payload) {
            inspectCalls.push({ command, payload });
            return createSampleInspection();
        },
        async listPlugins() {
            return [{ active: true, id: APP_PDF_PLUGIN_ID, wasmEnabled: true }];
        },
        async listVaultFiles() {
            return [
                {
                    entityDirective: null,
                    entityId: null,
                    fileName: "vault-only.pdf",
                    isNom: false,
                    relativePath: "docs/vault-only.pdf",
                    sizeBytes: 2048,
                },
            ];
        },
        async openFileExternally(path) {
            externalOpenCalls.push(path);
        },
        async readVaultFileBase64() {
            return { bytesBase64: SAMPLE_PDF_BASE64, mimeType: "application/pdf" };
        },
        resolveVaultFileUrl(relativePath) {
            return `stratomicon-plugin://localhost/vault/${relativePath}`;
        },
        async revealFileInExplorer(path) {
            revealCalls.push(path);
        },
    };

    let stateDirtyCount = 0;
    const activation = await activate(
        /** @type {any} */ ({
            documentObject: doc,
            files: { async createBinaryVaultFile() {} },
            globalObject,
            log: { warn() {} },
            shell: {
                async copyText(text) {
                    copiedTexts.push(text);
                    return true;
                },
                getPlatformCapabilities: () => ({
                    externalOpenSupported: true,
                    revealInExplorerSupported: true,
                }),
                getVaultEpoch: () => 1,
                notify() {},
                on: () => () => {},
                openSettings(tabId) {
                    openedSettingsTabs.push(tabId);
                },
                openVaultFile: () => Promise.resolve(true),
                mountWindowSlot(slotId, mountOrOptions) {
                    registeredWindowType =
                        typeof mountOrOptions === "function"
                            ? { id: slotId, mount: mountOrOptions }
                            : { id: slotId, ...mountOrOptions };
                    return () => {};
                },
            },
            state: {
                markDirty() {
                    stateDirtyCount += 1;
                },
                registerProvider(provider) {
                    registeredStateProvider = provider;
                    return () => {};
                },
            },
            transport,
        })
    );
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    assert.equal(
        typeof registeredWindowType?.onOpenSystemFile,
        "function",
        "app-pdf:viewer must register onOpenSystemFile"
    );

    let readBase64Calls = 0;
    const makeSystemGrant = (grantToken, displayPath, fileName, fileUrl) =>
        Object.freeze({
            displayPath,
            fileName,
            fileUrl,
            grantToken,
            mimeType: "application/pdf",
            async readBase64() {
                readBase64Calls += 1;
                return {
                    bytesBase64: SAMPLE_PDF_BASE64,
                    fileName,
                    mimeType: "application/pdf",
                    sizeBytes: SAMPLE_PDF_BYTES.byteLength,
                };
            },
            async revoke() {
                revokedGrantTokens.push(grantToken);
                return true;
            },
            sizeBytes: 4096,
        });

    const firstToken = "P".repeat(44);
    const firstGrant = makeSystemGrant(
        firstToken,
        "/home/stefan/Documents/invoice.pdf",
        "invoice.pdf",
        `stratomicon-plugin://localhost/system-file/${firstToken}`
    );

    const registeredDrawers = [];
    const registeredClipboardTargets = [];
    let headerTitle = "";
    let headerSubtitle = "";
    let headerBadge = null;
    const windowContainer = doc.createElement("div");
    const unmountWindow = registeredWindowType.mount({
        container: windowContainer,
        launchParams: { systemFile: firstGrant },
        signal: new AbortController().signal,
        windowId: "win-pdf-sys-1",
        windowShell: {
            activateDrawerView() {},
            onCaptureCloseState: () => () => {},
            registerClipboardTarget(spec) {
                registeredClipboardTargets.push(spec);
                return () => {};
            },
            registerDrawerView(side, spec) {
                registeredDrawers.push({ side, spec });
                return () => {};
            },
            setDrawerOpen() {},
            setHeaderBadge(text, tone) {
                headerBadge = { text, tone };
            },
            setSubtitle(text) {
                headerSubtitle = text ?? "";
            },
            setTitle(text) {
                headerTitle = text ?? "";
            },
        },
    });
    t.after(() => unmountWindow());

    // Immediate post-mount onOpenSystemFile with the same grantToken must not revoke it.
    registeredWindowType.onOpenSystemFile({
        newWindow: true,
        systemFile: firstGrant,
        windowId: "win-pdf-sys-1",
    });
    await flushMicrotasks();

    assert.deepEqual(revokedGrantTokens, [], "same grantToken re-delivered after mount must not be revoked");
    assert.equal(headerTitle, "invoice.pdf");
    assert.equal(headerSubtitle, "/home/stefan/Documents/invoice.pdf");
    assert.deepEqual(headerBadge, { text: "PDF", tone: "neutral" });
    assert.equal(inspectCalls.length, 0, "system PDFs must not invoke vault-only WASM inspect_pdf");

    const frame = windowContainer.querySelector("iframe.app-pdf-frame");
    assert.ok(frame, "system PDF must render inside iframe when pdfViewerEnabled is true");
    assert.equal(
        frame.getAttribute("src"),
        `stratomicon-plugin://localhost/system-file/${firstToken}`
    );
    assert.equal(windowContainer.querySelector('[data-action="open-externally"]').hidden, true);
    assert.equal(windowContainer.querySelector('[data-action="reveal-pdf"]').hidden, true);
    assert.ok(windowContainer.textContent.includes("Read-only system file"));

    // Clipboard target must not export out-of-vault system grants as vault-files.
    assert.equal(registeredClipboardTargets.length, 1);
    assert.equal(registeredClipboardTargets[0].onCopy(), null);

    // Ephemeral system grant must never be persisted into workspace_state.json.
    const capturedState = registeredStateProvider?.capture?.();
    assert.equal(capturedState?.windows?.["win-pdf-sys-1"]?.relativePath ?? null, null);

    // Mount Inspector and Tools drawers: both must display clear read-only guidance.
    const inspectorContainer = doc.createElement("div");
    const unmountInspector = registeredDrawers[0].spec.mount(inspectorContainer);
    t.after(() => unmountInspector());
    assert.ok(inspectorContainer.textContent.includes("/home/stefan/Documents/invoice.pdf"));
    assert.equal(
        inspectorContainer.querySelector('[data-action="refresh-inspection"]').disabled,
        true
    );
    inspectorContainer.querySelector('[data-action="copy-inspection"]').click();
    await flushMicrotasks();
    assert.ok(copiedTexts.at(-1)?.includes("/home/stefan/Documents/invoice.pdf"));

    const toolsContainer = doc.createElement("div");
    const unmountTools = registeredDrawers[1].spec.mount(toolsContainer);
    t.after(() => unmountTools());
    assert.ok(toolsContainer.textContent.includes("vault PDF files"));
    assert.equal(toolsContainer.querySelector('[data-action="extract-pages"]'), null);

    // Switching to a second grant without fileUrl revokes the first grant and uses readBase64() Blob fallback.
    const secondToken = "Q".repeat(44);
    const secondGrant = makeSystemGrant(
        secondToken,
        "/home/stefan/Documents/handbook.pdf",
        "handbook.pdf",
        null
    );
    registeredWindowType.onOpenSystemFile({
        newWindow: false,
        systemFile: secondGrant,
        windowId: "win-pdf-sys-1",
    });
    await flushMicrotasks();
    assert.deepEqual(revokedGrantTokens, [firstToken]);
    assert.equal(readBase64Calls, 1);
    assert.equal(
        windowContainer.querySelector("iframe.app-pdf-frame")?.getAttribute("src"),
        "blob:sys-pdf-1"
    );

    // trimPluginMemory blanks iframe and revokes Blob URL while keeping host grant live for visibility restore.
    doc.visibilityState = "hidden";
    trimPluginMemory();
    assert.deepEqual(revokedBlobs, ["blob:sys-pdf-1"]);
    assert.deepEqual(revokedGrantTokens, [firstToken]);
    doc.visibilityState = "visible";
    doc.dispatchEvent({ type: "visibilitychange" });
    await flushMicrotasks();
    assert.equal(
        windowContainer.querySelector("iframe.app-pdf-frame")?.getAttribute("src"),
        "blob:sys-pdf-2"
    );

    // WebView without embedded PDF rendering (Linux WebKitGTK / Android) shows read-only fallback + File handling settings button.
    globalObject.navigator = { pdfViewerEnabled: false };
    const thirdToken = "R".repeat(44);
    const thirdGrant = makeSystemGrant(
        thirdToken,
        "/home/stefan/Documents/linux.pdf",
        "linux.pdf",
        `stratomicon-plugin://localhost/system-file/${thirdToken}`
    );
    registeredWindowType.onOpenSystemFile({
        newWindow: false,
        systemFile: thirdGrant,
        windowId: "win-pdf-sys-1",
    });
    await flushMicrotasks();
    assert.deepEqual(revokedGrantTokens, [firstToken, secondToken]);
    assert.equal(windowContainer.querySelector("iframe"), null);
    assert.equal(windowContainer.querySelector('[data-action="fallback-open-externally"]'), null);
    assert.equal(windowContainer.querySelector('[data-action="fallback-open-tools"]'), null);
    const settingsBtn = windowContainer.querySelector('[data-action="fallback-open-file-handling"]');
    assert.ok(settingsBtn, "read-only system PDF fallback must offer File handling settings action");
    settingsBtn.click();
    assert.deepEqual(openedSettingsTabs, ["file_handling"]);

    // Switching pane to a vault file revokes the active system grant and enables vault clipboard copy.
    globalObject.navigator = { pdfViewerEnabled: true };
    registeredWindowType.onOpenVaultFile({
        newWindow: false,
        opened: { fileName: "vault-only.pdf", sizeBytes: 2048, wasmEnabled: true },
        relativePath: "docs/vault-only.pdf",
        windowId: "win-pdf-sys-1",
    });
    await flushMicrotasks();
    assert.deepEqual(revokedGrantTokens, [firstToken, secondToken, thirdToken]);
    assert.equal(windowContainer.querySelector('[data-action="open-externally"]').hidden, false);
    assert.equal(windowContainer.querySelector('[data-action="reveal-pdf"]').hidden, false);
    const copiedVaultItem = registeredClipboardTargets[0].onCopy();
    assert.equal(copiedVaultItem?.effect, "copy");
    assert.deepEqual(copiedVaultItem?.dataByType?.["stratomicon/vault-files"]?.entries, [
        { isDir: false, mimeType: "application/pdf", relativePath: "docs/vault-only.pdf" },
    ]);

    // Focused editable input inside a drawer must not be hijacked by vault-file clipboard copy.
    const editableInput = doc.createElement("input");
    doc.activeElement = editableInput;
    assert.equal(registeredClipboardTargets[0].onCopy(), null);
    doc.activeElement = null;

    // Switching back from a vault PDF to a system PDF notifies persisted state and excludes the grant.
    const fourthToken = "grant-token-4";
    const dirtyBeforeVaultToSystem = stateDirtyCount;
    const fourthGrant = Object.freeze({
        displayPath: "/home/user/Documents/fourth.pdf",
        fileName: "fourth.pdf",
        fileUrl: `stratomicon-plugin://localhost/system-file/${fourthToken}`,
        grantToken: fourthToken,
        mimeType: "application/pdf",
        readBase64: async () => ({ bytesBase64: SAMPLE_PDF_BASE64, mimeType: "application/pdf" }),
        revoke: async () => {
            revokedGrantTokens.push(fourthToken);
        },
        sizeBytes: 1024,
    });
    registeredWindowType.onOpenSystemFile({
        newWindow: false,
        systemFile: fourthGrant,
        windowId: "win-pdf-sys-1",
    });
    await flushMicrotasks();
    assert.equal(stateDirtyCount, dirtyBeforeVaultToSystem + 1);
    assert.deepEqual(registeredStateProvider.capture(), {
        windows: {
            "win-pdf-sys-1": {
                relativePath: null,
                siblings: null,
            },
        },
    });
    // Re-delivering the identical grantToken preserves inspection state without revoking the grant.
    registeredWindowType.onOpenSystemFile({
        newWindow: false,
        systemFile: fourthGrant,
        windowId: "win-pdf-sys-1",
    });
    assert.equal(revokedGrantTokens.includes(fourthToken), false);
    assert.equal(stateDirtyCount, dirtyBeforeVaultToSystem + 1);
    // Applying saved state revokes active system grant and clears stale system metadata.
    registeredStateProvider.restore({
        data: {
            windows: {
                "win-pdf-sys-1": {
                    relativePath: "docs/vault-only.pdf",
                    siblings: null,
                },
            },
        },
    });
    await flushMicrotasks();
    assert.deepEqual(revokedGrantTokens, [firstToken, secondToken, thirdToken, fourthToken]);
    assert.deepEqual(externalOpenCalls, []);
    assert.deepEqual(revealCalls, []);
});

test("app-pdf opens newly created or copied vault PDFs without stale cache not-found race and trims hidden tiles", async (t) => {
    const doc = createMockDocument();
    const vaultFiles = [
        {
            entityDirective: null,
            entityId: null,
            fileName: "first.pdf",
            isNom: false,
            relativePath: "docs/first.pdf",
            sizeBytes: 1024,
        },
    ];
    let listCalls = 0;

    const transport = {
        async invokePluginCommand() {
            return createSampleInspection();
        },
        async listPlugins() {
            return [{ active: true, id: APP_PDF_PLUGIN_ID, wasmEnabled: true }];
        },
        async listVaultFiles() {
            listCalls += 1;
            return vaultFiles.map((entry) => ({ ...entry }));
        },
        async openFileExternally() {},
        async readVaultFileBase64() {
            return { bytesBase64: SAMPLE_PDF_BASE64, mimeType: "application/pdf" };
        },
        resolveVaultFileUrl(relativePath) {
            return `stratomicon-plugin://localhost/vault/${relativePath}`;
        },
        async revealFileInExplorer() {},
    };

    const workspace = createPdfViewerWorkspaceController({
        context: /** @type {any} */ ({
            files: { async createBinaryVaultFile() {} },
            log: { warn() {} },
            shell: {
                getPlatformCapabilities: () => ({
                    externalOpenSupported: false,
                    revealInExplorerSupported: false,
                }),
                getVaultEpoch: () => 1,
                notify() {},
                openVaultFile: () => Promise.resolve(true),
            },
            signal: new AbortController().signal,
            transport,
        }),
        documentObject: doc,
        globalObject: /** @type {any} */ ({
            atob: globalThis.atob,
            btoa: globalThis.btoa,
            document: doc,
            navigator: { pdfViewerEnabled: true },
        }),
        hiddenTileTrimDelayMs: 20,
        onStateChanged() {},
    });
    t.after(() => workspace.dispose());

    const makeWinShell = () => ({
        activateDrawerView() {},
        onCaptureCloseState: () => () => {},
        registerClipboardTarget: () => () => {},
        registerDrawerView: () => () => {},
        setDrawerOpen() {},
        setHeaderBadge() {},
        setSubtitle() {},
        setTitle() {},
    });

    const container1 = doc.createElement("div");
    const unmount1 = workspace.mount({
        container: container1,
        launchParams: {
            opened: { fileName: "first.pdf", sizeBytes: 1024, wasmEnabled: true },
            relativePath: "docs/first.pdf",
        },
        restoredState: null,
        signal: new AbortController().signal,
        windowId: "win-1",
        windowShell: /** @type {any} */ (makeWinShell()),
    });
    t.after(() => unmount1());
    await flushMicrotasks();

    // Platform capabilities gate hides unsupported OS actions cleanly.
    assert.equal(container1.querySelector('[data-action="open-externally"]').hidden, true);
    assert.equal(container1.querySelector('[data-action="reveal-pdf"]').hidden, true);

    // Hidden tile trims PDF iframe to about:blank after grace delay and restores on visible.
    const initialFrame = container1.querySelector("iframe.app-pdf-frame");
    assert.equal(
        initialFrame?.getAttribute("src"),
        "stratomicon-plugin://localhost/vault/docs/first.pdf"
    );
    container1.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(initialFrame.getAttribute("src"), "about:blank");
    assert.equal(container1.querySelector("iframe.app-pdf-frame"), null);

    container1.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    assert.equal(
        container1.querySelector("iframe.app-pdf-frame")?.getAttribute("src"),
        "stratomicon-plugin://localhost/vault/docs/first.pdf"
    );

    // Add a brand-new PDF to the vault while hasLoadedVaultFiles is already true and open it immediately.
    vaultFiles.push({
        entityDirective: null,
        entityId: null,
        fileName: "fresh.pdf",
        isNom: false,
        relativePath: "docs/fresh.pdf",
        sizeBytes: 2048,
    });
    const listCallsBefore = listCalls;
    const container2 = doc.createElement("div");
    const unmount2 = workspace.mount({
        container: container2,
        launchParams: {
            opened: { fileName: "fresh.pdf", sizeBytes: 2048, wasmEnabled: true },
            relativePath: "docs/fresh.pdf",
        },
        restoredState: null,
        signal: new AbortController().signal,
        windowId: "win-2",
        windowShell: /** @type {any} */ (makeWinShell()),
    });
    t.after(() => unmount2());

    // Must render the freshly opened PDF immediately instead of flashing "PDF not found in vault".
    assert.equal(
        container2.querySelector("iframe.app-pdf-frame")?.getAttribute("src"),
        "stratomicon-plugin://localhost/vault/docs/fresh.pdf"
    );
    assert.equal(container2.textContent.includes("PDF not found in vault"), false);
    await flushMicrotasks();
    assert.ok(listCalls > listCallsBefore);
    assert.equal(
        container2.querySelector("iframe.app-pdf-frame")?.getAttribute("src"),
        "stratomicon-plugin://localhost/vault/docs/fresh.pdf"
    );

    // Reusing window 2 for another newly copied PDF via openVaultFile also succeeds and refreshes inventory.
    vaultFiles.push({
        entityDirective: null,
        entityId: null,
        fileName: "copied.pdf",
        isNom: false,
        relativePath: "docs/copied.pdf",
        sizeBytes: 3072,
    });
    workspace.openVaultFile({
        newWindow: false,
        opened: { fileName: "copied.pdf", sizeBytes: 3072, wasmEnabled: true },
        relativePath: "docs/copied.pdf",
        windowId: "win-2",
    });
    assert.equal(
        container2.querySelector("iframe.app-pdf-frame")?.getAttribute("src"),
        "stratomicon-plugin://localhost/vault/docs/copied.pdf"
    );
    await flushMicrotasks();
    assert.equal(container2.textContent.includes("PDF not found in vault"), false);

    // Deleting the PDF from the vault and refreshing must still report "PDF not found in vault".
    vaultFiles.splice(
        vaultFiles.findIndex((entry) => entry.relativePath === "docs/copied.pdf"),
        1
    );
    await workspace.refreshVaultPdfs();
    assert.ok(container2.textContent.includes("PDF not found in vault: docs/copied.pdf"));
});

test("app-pdf hardcodes PDF MIME on Blob fallback, revokes rejected/aborted system grants, busts cache on sync/index/resync, guards catch epoch, preserves toolkit focus, and gates hidden visibility restore", async (t) => {
    t.after(() => disposeAllPdfLoaders(null));

    // 1. pdf_source_loader always forces application/pdf MIME type even if system source claims text/html or image/svg+xml.
    const doc = createMockDocument();
    doc.visibilityState = "visible";
    const createdBlobs = [];
    const globalStub = {
        Blob: globalThis.Blob,
        URL: {
            createObjectURL(blob) {
                createdBlobs.push(blob);
                return `blob:safe-pdf-${createdBlobs.length}`;
            },
            revokeObjectURL() {},
        },
        atob: globalThis.atob,
        document: doc,
        navigator: { pdfViewerEnabled: true },
    };
    let canRestoreFlag = false;
    const readyUrls = [];
    const mimeLoader = createManagedPdfLoader({
        canRestore: () => canRestoreFlag,
        documentObject: doc,
        globalObject: /** @type {any} */ (globalStub),
        onSourceReady(url) {
            readyUrls.push(url);
        },
        scope: "workspace",
        transport: null,
    });
    t.after(() => mimeLoader.dispose());
    mimeLoader.load({
        displayPath: "/tmp/evil.pdf",
        fileName: "evil.pdf",
        fileUrl: null,
        kind: "system",
        mimeType: "image/svg+xml",
        async readBase64() {
            return { bytesBase64: SAMPLE_PDF_BASE64, mimeType: "text/html" };
        },
    });
    await flushMicrotasks();
    assert.equal(createdBlobs.length, 1);
    assert.equal(
        createdBlobs[0].type,
        "application/pdf",
        "PDF Blob fallback must hardcode application/pdf regardless of caller or payload MIME"
    );

    // Visibilitychange must not restore loader when canRestore() returns false.
    doc.visibilityState = "hidden";
    mimeLoader.trimMemory();
    const urlsBeforeVisibility = readyUrls.length;
    doc.visibilityState = "visible";
    doc.dispatchEvent({ type: "visibilitychange" });
    await flushMicrotasks();
    assert.equal(
        readyUrls.length,
        urlsBeforeVisibility,
        "visibilitychange must not restore hidden-tile trimmed PDF loader when canRestore() is false"
    );
    canRestoreFlag = true;
    mimeLoader.restoreIfTrimmed();
    await flushMicrotasks();
    assert.equal(readyUrls.length, urlsBeforeVisibility + 1);

    // 2. pdf_toolkit_panel skips DOM replacement when (sourceKey, loading, error, wasmEnabled, report) are unchanged.
    const toolkitContainer = doc.createElement("div");
    const toolkit = createPdfToolkitController({
        container: toolkitContainer,
        documentObject: doc,
        globalObject: /** @type {any} */ (globalStub),
        transport: /** @type {any} */ ({}),
    });
    t.after(() => toolkit.dispose());
    const sharedReport = createSampleInspection();
    const stableState = {
        error: null,
        file: { fileName: "guide.pdf", relativePath: "docs/guide.pdf", sizeBytes: 4096 },
        loading: false,
        report: sharedReport,
        wasmEnabled: true,
    };
    toolkit.update(stableState);
    const rangeInputBefore = toolkitContainer.querySelector('[data-field="extract-ranges"]');
    assert.ok(rangeInputBefore !== null);
    rangeInputBefore.value = "2-3";
    rangeInputBefore.dispatchEvent({ type: "input" });
    doc.activeElement = rangeInputBefore;

    toolkit.update({ ...stableState });
    const rangeInputAfter = toolkitContainer.querySelector('[data-field="extract-ranges"]');
    assert.ok(
        rangeInputAfter === rangeInputBefore,
        "unchanged toolkit update must preserve mounted input DOM node without blur"
    );
    assert.equal(rangeInputAfter.value, "2-3", "unchanged toolkit update must preserve user draft");
    doc.activeElement = null;

    // 3. pdf_viewport runWasmInspection catch branch ignores stale rejections after vaultEpoch changes.
    let currentEpoch = 1;
    let rejectInspect = null;
    const inspectionUpdates = [];
    const { createPdfViewportController } = await import(
        "../../plugins/core/app-pdf/ui/pdf_viewport.js"
    );
    const viewportHost = doc.createElement("div");
    const viewport = createPdfViewportController({
        container: viewportHost,
        documentObject: doc,
        file: { fileName: "epoch.pdf", relativePath: "docs/epoch.pdf", sizeBytes: 1024 },
        getVaultEpoch: () => currentEpoch,
        globalObject: /** @type {any} */ (globalStub),
        onInspectionChanged(state) {
            inspectionUpdates.push({ error: state.error, loading: state.loading });
        },
        transport: /** @type {any} */ ({
            invokePluginCommand() {
                return new Promise((_resolve, reject) => {
                    rejectInspect = reject;
                });
            },
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        }),
        wasmEnabled: true,
    });
    t.after(() => viewport.dispose());
    const updatesBeforeReject = inspectionUpdates.length;
    currentEpoch = 2;
    rejectInspect(new Error("old vault error"));
    await flushMicrotasks();
    assert.equal(
        inspectionUpdates.length,
        updatesBeforeReject,
        "stale WASM inspection rejection after vaultEpoch switch must not overwrite state"
    );

    // 4. app-pdf.js sync/index/resync events bust cache, hidden tile stays trimmed on visibilitychange, and rejected/aborted system grants revoke immediately.
    const listeners = new Map();
    let registeredWindowType = null;
    const activation = await activate(
        /** @type {any} */ ({
            documentObject: doc,
            files: { async createBinaryVaultFile() {} },
            globalObject: /** @type {any} */ (globalStub),
            log: { warn() {} },
            shell: {
                getPlatformCapabilities: () => ({
                    externalOpenSupported: true,
                    revealInExplorerSupported: true,
                }),
                getVaultEpoch: () => 1,
                notify() {},
                on(topic, handler) {
                    listeners.set(topic, handler);
                    return () => listeners.delete(topic);
                },
                openVaultFile: () => Promise.resolve(true),
                mountWindowSlot(slotId, mountOrOptions) {
                    registeredWindowType =
                        typeof mountOrOptions === "function"
                            ? { id: slotId, mount: mountOrOptions }
                            : { id: slotId, ...mountOrOptions };
                    return () => {};
                },
            },
            state: {
                markDirty() {},
                registerProvider: () => () => {},
            },
            transport: {
                async invokePluginCommand() {
                    return createSampleInspection();
                },
                async listPlugins() {
                    return [{ active: true, id: APP_PDF_PLUGIN_ID, wasmEnabled: true }];
                },
                async listVaultFiles() {
                    return [
                        {
                            entityDirective: null,
                            entityId: null,
                            fileName: "sync.pdf",
                            isNom: false,
                            relativePath: "docs/sync.pdf",
                            sizeBytes: 2048,
                        },
                    ];
                },
                resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
            },
        })
    );
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    const paneContainer = doc.createElement("div");
    const unmountPane = registeredWindowType.mount({
        container: paneContainer,
        launchParams: { relativePath: "docs/sync.pdf" },
        signal: new AbortController().signal,
        windowId: "win-pdf-bust",
        windowShell: {
            activateDrawerView() {},
            onCaptureCloseState: () => () => {},
            registerClipboardTarget: () => () => {},
            registerDrawerView: () => () => {},
            setDrawerOpen() {},
            setHeaderBadge() {},
            setSubtitle() {},
            setTitle() {},
        },
    });
    t.after(() => unmountPane());
    await flushMicrotasks();

    const srcBeforeSync = paneContainer.querySelector("iframe.app-pdf-frame")?.getAttribute("src");
    assert.equal(srcBeforeSync, "stratomicon-plugin://localhost/vault/docs/sync.pdf");
    for (const topic of ["core:sync:completed", "core:index:rebuilt", "core:resync"]) {
        const prevSrc = paneContainer.querySelector("iframe.app-pdf-frame")?.getAttribute("src");
        listeners.get(topic)?.();
        await flushMicrotasks();
        const nextSrc = paneContainer.querySelector("iframe.app-pdf-frame")?.getAttribute("src");
        assert.ok(
            typeof nextSrc === "string" && nextSrc.includes("?v=") && nextSrc !== prevSrc,
            `${topic} must force mounted vault PDF viewport to reload with cache-bust token`
        );
    }

    // Missing pane openSystemFile and aborted mount immediately revoke system grants.
    const revokedOrphans = [];
    const makeOrphanGrant = (token) =>
        Object.freeze({
            displayPath: `/tmp/${token}.pdf`,
            fileName: `${token}.pdf`,
            fileUrl: `stratomicon-plugin://localhost/system-file/${token}`,
            grantToken: token,
            mimeType: "application/pdf",
            async revoke() {
                revokedOrphans.push(token);
                return true;
            },
            sizeBytes: 128,
        });
    registeredWindowType.onOpenSystemFile({
        systemFile: makeOrphanGrant("missing-pane-grant"),
        windowId: "non-existent-pane",
    });
    const abortedSignal = new AbortController();
    abortedSignal.abort();
    registeredWindowType.mount({
        container: doc.createElement("div"),
        launchParams: { systemFile: makeOrphanGrant("aborted-mount-grant") },
        signal: abortedSignal.signal,
        windowId: "win-aborted",
        windowShell: {
            activateDrawerView() {},
            onCaptureCloseState: () => () => {},
            registerClipboardTarget: () => () => {},
            registerDrawerView: () => () => {},
            setDrawerOpen() {},
            setHeaderBadge() {},
            setSubtitle() {},
            setTitle() {},
        },
    });
    activation.dispose();
    registeredWindowType.onOpenSystemFile({
        systemFile: makeOrphanGrant("disposed-grant"),
        windowId: "win-pdf-bust",
    });
    await flushMicrotasks();
    assert.deepEqual(revokedOrphans, [
        "missing-pane-grant",
        "aborted-mount-grant",
        "disposed-grant",
    ]);

    // 5. app-pdf.css uses var(--surface) rather than hardcoded #ffffff.
    const fs = await import("node:fs");
    const cssText = fs.readFileSync(
        new URL("../../plugins/core/app-pdf/ui/app-pdf.css", import.meta.url),
        "utf8"
    );
    assert.equal(cssText.includes("#ffffff"), false, "app-pdf.css must not hardcode #ffffff");
    assert.ok(cssText.includes("background: var(--surface);"));
});

test("app-pdf dogfoods observeTileVisibility, createDisposableScope, shell.watchVault, and files.createMediaUrlPool with strict PDF MIME", async (t) => {
    const doc = createMockDocument();
    doc.visibilityState = "visible";
    const createdBlobs = [];
    const revokedBlobs = [];
    const globalStub = /** @type {any} */ ({
        Blob: globalThis.Blob,
        HTMLElement: globalThis.HTMLElement,
        URL: {
            createObjectURL(blob) {
                const url = `blob:dogfood-pdf-${createdBlobs.length + 1}`;
                createdBlobs.push({ blob, url });
                return url;
            },
            revokeObjectURL(url) {
                revokedBlobs.push(url);
            },
        },
        atob: globalThis.atob,
        btoa: globalThis.btoa,
        document: doc,
        navigator: { pdfViewerEnabled: true },
    });

    const vaultFiles = [
        {
            entityDirective: null,
            entityId: null,
            fileName: "manual.pdf",
            isNom: false,
            relativePath: "docs/manual.pdf",
            sizeBytes: 2048,
        },
    ];
    const listeners = new Map();
    let registeredWindowType = null;
    let scopeCreateCalls = 0;
    let visibilityObserveCalls = 0;
    let vaultWatchCalls = 0;
    let mediaPoolCreateCalls = 0;

    const emitShellEvent = (topic, envelope) => {
        for (const handler of listeners.get(topic) ?? []) {
            handler(envelope);
        }
    };
    const onShellEvent = (topic, handler) => {
        if (!listeners.has(topic)) {
            listeners.set(topic, new Set());
        }
        listeners.get(topic).add(handler);
        return () => listeners.get(topic)?.delete(handler);
    };

    const transport = {
        async invokePluginCommand() {
            return createSampleInspection();
        },
        async listPlugins() {
            return [{ active: true, id: APP_PDF_PLUGIN_ID, wasmEnabled: true }];
        },
        async listVaultFiles() {
            return vaultFiles.map((entry) => ({ ...entry }));
        },
        async readVaultFileBase64() {
            return { bytesBase64: SAMPLE_PDF_BASE64, mimeType: "application/pdf" };
        },
        resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
    };

    const abortController = new AbortController();
    const pluginContext = /** @type {any} */ ({
        documentObject: doc,
        files: {
            async createBinaryVaultFile() {},
            createMediaUrlPool(poolOptions) {
                mediaPoolCreateCalls += 1;
                return createPluginMediaUrlPool({
                    globalObject: globalStub,
                    lifecycleSignal: abortController.signal,
                    poolOptions,
                    readVaultFileBase64: (path) => transport.readVaultFileBase64(path),
                    resolveVaultFileUrl: (path) => transport.resolveVaultFileUrl(path),
                });
            },
        },
        globalObject: globalStub,
        log: { warn() {} },
        shell: {
            getPlatformCapabilities: () => ({
                externalOpenSupported: true,
                revealInExplorerSupported: true,
            }),
            getVaultEpoch: () => 1,
            mountWindowSlot(slotId, mountOrOptions) {
                registeredWindowType =
                    typeof mountOrOptions === "function"
                        ? { id: slotId, mount: mountOrOptions }
                        : { id: slotId, ...mountOrOptions };
                return () => {};
            },
            notify() {},
            on: onShellEvent,
            openVaultFile: () => Promise.resolve(true),
            watchVault(optionsOrCallback, maybeCallback) {
                vaultWatchCalls += 1;
                return createPluginVaultWatcher({
                    getVaultEpoch: () => 1,
                    lifecycleSignal: abortController.signal,
                    maybeCallback,
                    onShellEvent,
                    optionsOrCallback,
                });
            },
        },
        signal: abortController.signal,
        state: {
            markDirty() {},
            registerProvider: () => () => {},
        },
        transport,
        ui: Object.freeze({
            ...STRATOMICON_UI,
            dom: Object.freeze({
                ...STRATOMICON_UI.dom,
                createDisposableScope(parentSignal) {
                    scopeCreateCalls += 1;
                    return STRATOMICON_UI.dom.createDisposableScope(parentSignal);
                },
                observeTileVisibility(target, options) {
                    visibilityObserveCalls += 1;
                    return STRATOMICON_UI.dom.observeTileVisibility(target, options);
                },
            }),
        }),
    });

    const activation = await activate(pluginContext);
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    assert.equal(vaultWatchCalls, 1, "activate must subscribe via context.shell.watchVault");
    assert.ok(scopeCreateCalls >= 1, "activate must allocate a disposable scope via context.ui.dom");

    const paneContainer = doc.createElement("div");
    let headerTitle = "";
    const unmountPane = registeredWindowType.mount({
        container: paneContainer,
        launchParams: { relativePath: "docs/manual.pdf" },
        signal: new AbortController().signal,
        windowId: "win-pdf-dogfood",
        windowShell: {
            activateDrawerView() {},
            onCaptureCloseState: () => () => {},
            registerClipboardTarget: () => () => {},
            registerDrawerView: () => () => {},
            setDrawerOpen() {},
            setHeaderBadge() {},
            setSubtitle() {},
            setTitle(title) {
                headerTitle = title;
            },
        },
    });
    t.after(() => unmountPane());
    await flushMicrotasks();

    assert.equal(visibilityObserveCalls, 1, "PDF pane must register observeTileVisibility");
    assert.equal(mediaPoolCreateCalls, 1, "PDF loader must allocate a managed media URL pool");

    // watchVault rewrites moved PDF paths and cache-busts on sync_completed.
    vaultFiles[0] = { ...vaultFiles[0], fileName: "manual-v2.pdf", relativePath: "docs/manual-v2.pdf" };
    emitShellEvent("core:file:moved", {
        event: {
            newRelativePath: "docs/manual-v2.pdf",
            oldRelativePath: "docs/manual.pdf",
            type: "vault_file_moved",
        },
        seq: 1,
        vaultEpoch: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(headerTitle, "manual-v2.pdf");

    const srcBeforeSync = paneContainer.querySelector("iframe.app-pdf-frame")?.getAttribute("src");
    emitShellEvent("core:sync:completed", {
        event: { type: "sync_completed" },
        seq: 2,
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    const srcAfterSync = paneContainer.querySelector("iframe.app-pdf-frame")?.getAttribute("src");
    assert.ok(
        typeof srcAfterSync === "string" &&
            srcAfterSync.includes("?v=") &&
            srcAfterSync !== srcBeforeSync,
        "watchVault full batch must cache-bust active PDF frame"
    );

    // Media URL pool Blob fallback strictly enforces application/pdf even with spoofed SVG/HTML MIME.
    registeredWindowType.onOpenSystemFile({
        newWindow: false,
        systemFile: Object.freeze({
            displayPath: "/tmp/spoof.pdf",
            fileName: "spoof.pdf",
            fileUrl: null,
            grantToken: "S".repeat(44),
            mimeType: "image/svg+xml",
            async readBase64() {
                return { bytesBase64: SAMPLE_PDF_BASE64, mimeType: "text/html" };
            },
            async revoke() {
                return true;
            },
            sizeBytes: 128,
        }),
        windowId: "win-pdf-dogfood",
    });
    await flushMicrotasks();
    assert.equal(createdBlobs.length, 1);
    assert.equal(
        createdBlobs[0].blob.type,
        "application/pdf",
        "pooled PDF Blob fallback must strictly enforce application/pdf MIME"
    );
    assert.equal(
        paneContainer.querySelector("iframe.app-pdf-frame")?.getAttribute("src"),
        "blob:dogfood-pdf-1"
    );

    trimPluginMemory();
    assert.deepEqual(revokedBlobs, ["blob:dogfood-pdf-1"]);

    // observeTileVisibility blanks hidden tile after grace delay and restores on visible.
    const workspace = createPdfViewerWorkspaceController({
        context: pluginContext,
        documentObject: doc,
        globalObject: globalStub,
        hiddenTileTrimDelayMs: 20,
        onStateChanged() {},
    });
    t.after(() => workspace.dispose());
    const hiddenContainer = doc.createElement("div");
    const unmountHidden = workspace.mount({
        container: hiddenContainer,
        launchParams: { relativePath: "docs/manual-v2.pdf" },
        restoredState: null,
        signal: new AbortController().signal,
        windowId: "win-pdf-dogfood-vis",
        windowShell: /** @type {any} */ ({
            activateDrawerView() {},
            onCaptureCloseState: () => () => {},
            registerClipboardTarget: () => () => {},
            registerDrawerView: () => () => {},
            setDrawerOpen() {},
            setHeaderBadge() {},
            setSubtitle() {},
            setTitle() {},
        }),
    });
    t.after(() => unmountHidden());
    await flushMicrotasks();

    const hiddenFrame = hiddenContainer.querySelector("iframe.app-pdf-frame");
    assert.ok(hiddenFrame !== null);
    hiddenContainer.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(hiddenFrame.getAttribute("src"), "about:blank");
    assert.equal(hiddenContainer.querySelector("iframe.app-pdf-frame") === null, true);

    hiddenContainer.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    assert.equal(
        hiddenContainer.querySelector("iframe.app-pdf-frame")?.getAttribute("src"),
        "stratomicon-plugin://localhost/vault/docs/manual-v2.pdf",
        "observeTileVisibility must restore visible PDF frame"
    );
});

test("app-pdf adopts stratomicon-ui components, demotes Open externally, removes redundant toolbar drawer buttons, enables Tools keyboard tab arrows, and emits source_load_failed + transform_completed logs", async (t) => {
    t.after(() => disposeAllPdfLoaders(null));
    const doc = createMockDocument();
    const globalStub = /** @type {any} */ ({
        Blob: globalThis.Blob,
        URL: {
            createObjectURL: () => "blob:pdf-ui-test",
            revokeObjectURL() {},
        },
        atob: globalThis.atob,
        btoa: globalThis.btoa,
        document: doc,
        navigator: { pdfViewerEnabled: true },
    });

    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string }>} */
    const logEntries = [];
    const logSpy = {
        error: async (event, fields) => {
            logEntries.push({ event, fields: fields ?? {}, level: "error" });
            return { recorded: true };
        },
        info: async (event, fields) => {
            logEntries.push({ event, fields: fields ?? {}, level: "info" });
            return { recorded: true };
        },
        warn: async (event, fields) => {
            logEntries.push({ event, fields: fields ?? {}, level: "warn" });
            return { recorded: true };
        },
    };

    const sampleReport = createSampleInspection();
    const writtenFiles = [];

    const transport = /** @type {any} */ ({
        async invokePluginCommand(_pluginId, command, payload) {
            if (command === "inspect_pdf") {
                return sampleReport;
            }
            if (command === "plan_pdf_transform") {
                return {
                    objectCount: 4,
                    outputByteLength: SAMPLE_PDF_BYTES.byteLength,
                    pageCount: payload.pages.length,
                    parts: [{ l: SAMPLE_PDF_BYTES.byteLength, o: 0, t: "slice" }],
                };
            }
            throw new Error(`Unexpected command ${command}`);
        },
        async listPlugins() {
            return [{ id: APP_PDF_PLUGIN_ID, wasmEnabled: true }];
        },
        async listVaultFiles() {
            return [
                {
                    entityDirective: null,
                    entityId: null,
                    fileName: "guide.pdf",
                    isNom: false,
                    relativePath: "docs/guide.pdf",
                    sizeBytes: SAMPLE_PDF_BYTES.byteLength,
                },
            ];
        },
        async openFileExternally() {},
        async readVaultFileBase64() {
            return { bytesBase64: SAMPLE_PDF_BASE64, mimeType: "application/pdf" };
        },
        resolveVaultFileUrl(relativePath) {
            return `stratomicon-plugin://localhost/vault/${relativePath}`;
        },
        async revealFileInExplorer() {},
    });

    const registeredDrawers = [];
    const workspace = createPdfViewerWorkspaceController({
        context: /** @type {any} */ ({
            documentObject: doc,
            files: {
                async createBinaryVaultFile(relativePath, bytesBase64) {
                    writtenFiles.push({ bytesBase64, relativePath });
                },
            },
            globalObject: globalStub,
            log: logSpy,
            shell: {
                copyText: async () => true,
                getPlatformCapabilities: () => ({
                    externalOpenSupported: true,
                    revealInExplorerSupported: true,
                }),
                getVaultEpoch: () => 1,
                notify() {},
                openVaultFile() {},
            },
            signal: new AbortController().signal,
            transport,
            ui: STRATOMICON_UI,
        }),
        documentObject: doc,
        globalObject: globalStub,
        onStateChanged() {},
    });
    t.after(() => workspace.dispose());

    const windowContainer = doc.createElement("div");
    const unmountWindow = workspace.mount({
        container: windowContainer,
        launchParams: {
            opened: { fileName: "guide.pdf", sizeBytes: SAMPLE_PDF_BYTES.byteLength, wasmEnabled: true },
            relativePath: "docs/guide.pdf",
        },
        restoredState: null,
        signal: new AbortController().signal,
        windowId: "win-pdf-ui",
        windowShell: /** @type {any} */ ({
            activateDrawerView() {},
            onCaptureCloseState: () => () => {},
            registerClipboardTarget: () => () => {},
            registerDrawerView(side, spec) {
                registeredDrawers.push({ side, spec });
                return () => {};
            },
            setDrawerOpen() {},
            setHeaderBadge() {},
            setSubtitle() {},
            setTitle() {},
        }),
    });
    t.after(() => unmountWindow());
    await flushMicrotasks();

    // 1. Viewport adopts createToolbar({ compact: true }) and createBadge, demotes Open externally,
    //    and omits redundant inline Inspector/Tools buttons when WindowShell drawers are mounted.
    assert.equal(
        windowContainer.querySelector(".app-pdf-toolbar.skit-toolbar.skit-toolbar-compact") !== null,
        true,
        "PDF viewport toolbar must adopt createToolbar({ compact: true })"
    );
    assert.equal(
        windowContainer.querySelector('[data-action="toggle-inspector"]') === null,
        true,
        "PDF toolbar must omit redundant inline Inspector button when WindowShell drawers are mounted"
    );
    assert.equal(
        windowContainer.querySelector('[data-action="toggle-tools"]') === null,
        true,
        "PDF toolbar must omit redundant inline Tools button when WindowShell drawers are mounted"
    );
    const openExternalBtn = windowContainer.querySelector('[data-action="open-externally"]');
    assert.ok(openExternalBtn !== null);
    assert.equal(
        openExternalBtn.classList.contains("btn-primary") ||
            openExternalBtn.classList.contains("skit-btn-primary") ||
            openExternalBtn.classList.contains("skit-btn-solid"),
        false,
        "Open externally button must be demoted to neutral secondary styling"
    );
    assert.equal(
        windowContainer.querySelectorAll(".skit-badge.app-pdf-chip").length >= 2,
        true,
        "PDF summary chips must render via createBadge"
    );

    // 2. Inspector drawer adopts createToolbar(compact), createBadge, and createKeyValueList.
    const inspectorContainer = doc.createElement("div");
    const unmountInspector = registeredDrawers[0].spec.mount(inspectorContainer);
    t.after(() => unmountInspector());
    assert.equal(
        inspectorContainer.querySelector(".skit-toolbar.skit-toolbar-compact") !== null,
        true,
        "Inspector actions bar must adopt createToolbar({ compact: true })"
    );
    assert.equal(
        inspectorContainer.querySelectorAll(".skit-kv-list.skit-kv-list-compact").length >= 2,
        true,
        "Inspector sections must render metadata via createKeyValueList"
    );
    assert.equal(
        inspectorContainer.querySelectorAll(".skit-badge.app-pdf-chip").length >= 2,
        true,
        "Inspector badges must render via createBadge"
    );

    // 3. Tools drawer adopts createTabs with keyboard ArrowRight/ArrowLeft navigation and emits
    //    metadata-only pdf.transform_completed (info: operation + pageCount).
    const toolsContainer = doc.createElement("div");
    const unmountTools = registeredDrawers[1].spec.mount(toolsContainer);
    t.after(() => unmountTools());
    const tabList = toolsContainer.querySelector('[role="tablist"].skit-tabs');
    assert.ok(tabList !== null, "PDF Tools must adopt createTabs");
    const extractTab = toolsContainer.querySelector('[role="tab"][data-tab="extract"]');
    const splitTab = toolsContainer.querySelector('[role="tab"][data-tab="split"]');
    assert.ok(extractTab !== null && splitTab !== null);
    assert.equal(extractTab.getAttribute("aria-selected"), "true");

    extractTab.dispatchEvent({ bubbles: true, key: "ArrowRight", preventDefault() {}, type: "keydown" });
    assert.equal(
        splitTab.getAttribute("aria-selected"),
        "true",
        "ArrowRight on createTabs must switch PDF Tools tab to Split"
    );
    splitTab.dispatchEvent({ bubbles: true, key: "ArrowLeft", preventDefault() {}, type: "keydown" });
    assert.equal(
        extractTab.getAttribute("aria-selected"),
        "true",
        "ArrowLeft on createTabs must switch PDF Tools tab back to Extract & remove"
    );

    toolsContainer.querySelector('[data-action="extract-pages"]')?.click();
    await flushMicrotasks();
    assert.equal(writtenFiles.length, 1);
    const transformLog = logEntries.find((entry) => entry.event === "pdf.transform_completed");
    assert.deepEqual(
        transformLog,
        {
            event: "pdf.transform_completed",
            fields: { operation: "extract", pageCount: 4 },
            level: "info",
        },
        "PDF transform must emit metadata-only info log pdf.transform_completed"
    );
    assert.equal(
        toolsContainer.querySelector(".skit-banner.app-pdf-banner-success") !== null,
        true,
        "PDF Tools completion notice must adopt createBanner"
    );

    // 4. Blob/system-file source load failure emits pdf.source_load_failed and renders danger createBanner.
    workspace.openSystemFile({
        systemFile: Object.freeze({
            displayPath: "/tmp/broken.pdf",
            fileName: "broken.pdf",
            fileUrl: null,
            grantToken: "B".repeat(44),
            mimeType: "application/pdf",
            async readBase64() {
                throw new Error("Permission denied reading grant");
            },
            async revoke() {
                return true;
            },
            sizeBytes: 64,
        }),
        windowId: "win-pdf-ui",
    });
    await flushMicrotasks();
    assert.equal(
        logEntries.some(
            (entry) =>
                entry.event === "pdf.source_load_failed" &&
                entry.level === "warn" &&
                entry.fields.sourceKind === "system"
        ),
        true,
        "system PDF load failure must emit pdf.source_load_failed"
    );
    assert.equal(
        windowContainer.querySelector(".skit-banner.app-pdf-banner-danger") !== null,
        true,
        "PDF viewport error status must adopt createBanner"
    );
});

test("app-pdf enforces strict isSafePdfSourceUrl allowlist in loader and viewport and logs pdf.unsafe_source_blocked", (t) => {
    t.after(() => disposeAllPdfLoaders(null));
    const sameOriginGlobal = /** @type {any} */ ({
        location: { origin: "https://stratomicon.local:8443" },
    });

    assert.equal(
        isSafePdfSourceUrl("stratomicon-plugin://localhost/vault/docs/manual.pdf", sameOriginGlobal),
        true,
        "stratomicon-plugin:// vault URL must be allowed"
    );
    assert.equal(
        isSafePdfSourceUrl("stratomicon-plugin://localhost/system-file/tok-123", sameOriginGlobal),
        true,
        "stratomicon-plugin:// system-file URL must be allowed"
    );
    assert.equal(
        isSafePdfSourceUrl("http://stratomicon-plugin.localhost/vault/docs/manual.pdf", sameOriginGlobal),
        true,
        "Windows/Android http://stratomicon-plugin.localhost/vault/ URL must be allowed"
    );
    assert.equal(
        isSafePdfSourceUrl("https://stratomicon-plugin.localhost/system-file/tok-123", sameOriginGlobal),
        true,
        "Windows/Android https://stratomicon-plugin.localhost/system-file/ URL must be allowed"
    );
    assert.equal(
        isSafePdfSourceUrl("blob:dogfood-pdf-1", sameOriginGlobal),
        true,
        "blob: URL must be allowed"
    );
    assert.equal(
        isSafePdfSourceUrl("/api/files/raw/docs/manual.pdf?v=1", sameOriginGlobal),
        true,
        "relative /api/files/raw/ URL must be allowed"
    );
    assert.equal(
        isSafePdfSourceUrl(
            "https://stratomicon.local:8443/api/files/raw/docs/manual.pdf",
            sameOriginGlobal
        ),
        true,
        "same-origin /api/files/raw/ URL must be allowed"
    );
    assert.equal(
        isSafePdfSourceUrl("http://127.0.0.1:4173/api/files/raw/docs/manual.pdf", sameOriginGlobal),
        true,
        "loopback 127.0.0.1 /api/files/raw/ URL must be allowed"
    );
    assert.equal(
        isSafePdfSourceUrl("http://localhost:4173/api/files/raw/docs/manual.pdf", sameOriginGlobal),
        true,
        "loopback localhost /api/files/raw/ URL must be allowed"
    );
    assert.equal(
        isSafePdfSourceUrl("http://[::1]:4173/api/files/raw/docs/manual.pdf", sameOriginGlobal),
        true,
        "loopback IPv6 /api/files/raw/ URL must be allowed"
    );

    const rejectedUrls = [
        "javascript:alert(1)",
        "JAVASCRIPT:alert(document.domain)",
        "data:text/html,<script>alert(1)</script>",
        "data:application/pdf;base64,JVBERi0=",
        "https://evil.example/manual.pdf",
        "https://evil.example/api/files/raw/manual.pdf",
        "http://127.0.0.1:4173/other/manual.pdf",
        "/api/files/raw/../../etc/passwd",
        "//evil.example/api/files/raw/manual.pdf",
        "http://user:pass@localhost:4173/api/files/raw/manual.pdf",
        "stratomicon-plugin:opaque-no-host",
        "stratomicon-plugin://localhost/sandbox",
        "stratomicon-plugin://evil.example/vault/manual.pdf",
        "http://stratomicon-plugin.localhost/sandbox",
        "file:///etc/passwd",
    ];
    for (const badUrl of rejectedUrls) {
        assert.equal(
            isSafePdfSourceUrl(badUrl, sameOriginGlobal),
            false,
            `isSafePdfSourceUrl must reject unsafe URL: ${badUrl}`
        );
    }

    const doc = createMockDocument();
    const globalStub = /** @type {any} */ ({
        document: doc,
        location: { origin: "http://127.0.0.1:4173" },
        navigator: { pdfViewerEnabled: true },
    });

    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string }>} */
    const loaderLogs = [];
    const loaderLogSpy = {
        warn(event, fields) {
            loaderLogs.push({ event, fields: fields ?? {}, level: "warn" });
        },
    };
    const readyUrls = [];
    const loaderErrors = [];
    let currentMockUrl = "javascript:alert(1)";
    const loader = createManagedPdfLoader({
        documentObject: doc,
        globalObject: globalStub,
        log: /** @type {any} */ (loaderLogSpy),
        onError(message) {
            loaderErrors.push(message);
        },
        onSourceReady(url) {
            readyUrls.push(url);
        },
        transport: /** @type {any} */ ({
            resolveVaultFileUrl() {
                return currentMockUrl;
            },
        }),
    });
    t.after(() => loader.dispose());

    for (const badUrl of [
        "javascript:alert(1)",
        "data:text/html,<svg/onload=alert(1)>",
        "https://evil.example/secret.pdf",
    ]) {
        currentMockUrl = badUrl;
        loader.load("docs/untrusted.pdf");
    }
    assert.deepEqual(
        readyUrls,
        [null, null, null],
        "loader must pass null to onSourceReady when blocking unsafe URLs"
    );
    assert.equal(loaderErrors.length, 3, "loader must notify onError for every blocked URL");
    assert.equal(
        loaderLogs.filter((entry) => entry.event === "pdf.unsafe_source_blocked").length,
        3,
        "loader must emit pdf.unsafe_source_blocked via log.warn for each rejected URL"
    );
    assert.equal(
        JSON.stringify(loaderLogs).includes("evil.example"),
        false,
        "unsafe_source_blocked logs must not leak raw remote hostnames or URLs"
    );

    // Viewport defense-in-depth rejects unsafe vault and system URLs without mounting an iframe.
    const viewportLogs = [];
    const viewportLogSpy = {
        warn(event, fields) {
            viewportLogs.push({ event, fields: fields ?? {}, level: "warn" });
        },
    };
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const viewport = createPdfViewportController({
        container,
        documentObject: doc,
        file: {
            displayPath: "/tmp/evil.pdf",
            fileName: "evil.pdf",
            fileUrl: "javascript:alert(1)",
            grantToken: "X".repeat(44),
            relativePath: "",
            sizeBytes: 64,
            sourceKind: "system",
        },
        globalObject: globalStub,
        log: /** @type {any} */ (viewportLogSpy),
        ui: STRATOMICON_UI,
    });
    t.after(() => viewport.dispose());

    assert.equal(
        container.querySelector("iframe.app-pdf-frame") === null,
        true,
        "viewport must never mount an iframe for javascript: system URL"
    );
    viewport.loadFile({
        displayPath: "/tmp/data.pdf",
        fileName: "data.pdf",
        fileUrl: "data:text/html,<h1>x</h1>",
        grantToken: "Y".repeat(44),
        relativePath: "",
        sizeBytes: 64,
        sourceKind: "system",
    });
    assert.equal(
        container.querySelector("iframe.app-pdf-frame") === null,
        true,
        "viewport must never mount an iframe for data:text/html URL"
    );
    viewport.loadFile({
        displayPath: "/tmp/remote.pdf",
        fileName: "remote.pdf",
        fileUrl: "https://attacker.example/file.pdf",
        grantToken: "Z".repeat(44),
        relativePath: "",
        sizeBytes: 64,
        sourceKind: "system",
    });
    assert.equal(
        container.querySelector("iframe.app-pdf-frame") === null,
        true,
        "viewport must never mount an iframe for remote https:// URL"
    );
    assert.equal(
        viewportLogs.filter((entry) => entry.event === "pdf.unsafe_source_blocked").length,
        3,
        "viewport must emit pdf.unsafe_source_blocked warnings for all three unsafe sources"
    );
});

test("app-pdf hardens iframe policy, verifies Base64 cap and %PDF- magic header, revokes invalid grants, sanitizes error logs, and emits trace logs", async (t) => {
    t.after(() => disposeAllPdfLoaders(null));
    const doc = createMockDocument();
    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string }>} */
    const recordedLogs = [];
    const logSpy = {
        error(event, fields) {
            recordedLogs.push({ event, fields: fields ?? {}, level: "error" });
        },
        info(event, fields) {
            recordedLogs.push({ event, fields: fields ?? {}, level: "info" });
        },
        trace(event, fields) {
            recordedLogs.push({ event, fields: fields ?? {}, level: "trace" });
        },
        warn(event, fields) {
            recordedLogs.push({ event, fields: fields ?? {}, level: "warn" });
        },
    };

    // 1. Embedded PDF iframe enforces referrerPolicy="no-referrer" and restrictive feature-policy allow,
    //    and emits pdf.load trace without leaking paths.
    const stageHost = doc.createElement("div");
    const globalStub = /** @type {any} */ ({
        Blob,
        URL: { createObjectURL: () => "blob:pdf-hardened-1", revokeObjectURL() {} },
        atob: globalThis.atob,
        btoa: globalThis.btoa,
        document: doc,
        location: { origin: "http://127.0.0.1:4173" },
        navigator: { pdfViewerEnabled: true },
        performance: { now: () => 200 },
    });
    const viewport = createPdfViewportController({
        container: stageHost,
        documentObject: doc,
        file: { fileName: "secret-report.pdf", relativePath: "Private/secret-report.pdf", sizeBytes: 128 },
        globalObject: globalStub,
        log: /** @type {any} */ (logSpy),
        transport: /** @type {any} */ ({
            async invokePluginCommand() {
                throw Object.assign(new Error("Failed reading /home/stefan/Private/secret-report.pdf"), {
                    code: "wasm_trap",
                });
            },
            async openFileExternally() {
                throw Object.assign(new Error("Cannot launch C:\\Users\\Stefan\\secret-report.pdf"), {
                    code: "os_open_denied",
                });
            },
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
            async revealFileInExplorer() {
                throw Object.assign(new Error("Cannot reveal /home/stefan/Private/secret-report.pdf"), {
                    code: "os_reveal_denied",
                });
            },
        }),
        ui: STRATOMICON_UI,
        wasmEnabled: true,
    });
    t.after(() => viewport.dispose());
    await flushMicrotasks();

    const frame = stageHost.querySelector("iframe.app-pdf-frame");
    assert.equal(frame !== null, true, "safe PDF URL must mount iframe");
    assert.equal(frame.referrerPolicy, "no-referrer");
    assert.equal(frame.getAttribute("referrerpolicy"), "no-referrer");
    const allowAttr = String(frame.getAttribute("allow") ?? "");
    assert.equal(allowAttr.includes("camera 'none'"), true);
    assert.equal(allowAttr.includes("microphone 'none'"), true);
    assert.equal(allowAttr.includes("geolocation 'none'"), true);

    const loadTrace = recordedLogs.find((entry) => entry.event === "pdf.load" && entry.level === "trace");
    assert.equal(loadTrace !== undefined, true, "must emit pdf.load trace");
    assert.equal(typeof loadTrace.fields.duration_ms, "number");
    assert.equal(JSON.stringify(loadTrace).includes("secret-report"), false);

    // Trigger sanitized warn logs on external open & reveal & wasm inspection.
    stageHost.querySelector('[data-action="open-externally"]')?.click();
    stageHost.querySelector('[data-action="reveal-pdf"]')?.click();
    await flushMicrotasks();
    for (const eventName of ["pdf.wasm_inspect_failed", "pdf.open_externally_failed", "pdf.reveal_failed"]) {
        const match = recordedLogs.find((entry) => entry.event === eventName);
        assert.equal(match !== undefined, true, `expected warn log ${eventName}`);
        assert.equal(typeof match.fields.code, "string");
        assert.equal(JSON.stringify(match).includes("secret-report"), false, `${eventName} must not leak raw error.message paths`);
        assert.equal(JSON.stringify(match).includes("Stefan"), false);
    }

    // 2. pdf_source_loader enforces Base64 length cap BEFORE atob AND rejects non-%PDF- HTML payloads before Blob creation.
    let atobCalls = 0;
    let blobsCreated = 0;
    const loaderErrors = [];
    let nextBase64Payload = "A".repeat(45_000_000);
    const loader = createManagedPdfLoader({
        documentObject: doc,
        globalObject: /** @type {any} */ ({
            Blob,
            URL: {
                createObjectURL() {
                    blobsCreated += 1;
                    return "blob:should-not-happen";
                },
                revokeObjectURL() {},
            },
            atob(input) {
                atobCalls += 1;
                return globalThis.atob(input);
            },
            document: doc,
        }),
        log: /** @type {any} */ (logSpy),
        onError: (msg) => loaderErrors.push(msg),
        transport: /** @type {any} */ ({
            async readVaultFileBase64() {
                return { bytesBase64: nextBase64Payload, mimeType: "application/pdf" };
            },
            resolveVaultFileUrl: () => null,
        }),
    });
    t.after(() => loader.dispose());

    loader.load("docs/oversized.pdf");
    await flushMicrotasks();
    assert.equal(atobCalls, 0, "oversized PDF Base64 must fail BEFORE calling atob");
    assert.equal(blobsCreated, 0);
    assert.equal(recordedLogs.some((entry) => entry.event === "pdf.fallback_size_limit"), true);

    nextBase64Payload = Buffer.from("<html><script>alert(1)</script></html>", "utf8").toString("base64");
    loader.load("docs/disguised-html.pdf");
    await flushMicrotasks();
    assert.equal(blobsCreated, 0, "HTML payload lacking %PDF- header must never become a same-origin Blob URL");
    assert.equal(recordedLogs.some((entry) => entry.event === "pdf.invalid_magic_header"), true);

    // 3. pdf_viewer_workspace revokes invalid systemFile descriptors (missing displayPath) and disposes overwritten panes.
    const revokedBad = [];
    const revokedPrior = [];
    const workspace = createPdfViewerWorkspaceController({
        context: /** @type {any} */ ({
            files: null,
            log: logSpy,
            shell: { getVaultEpoch: () => 1, notify() {} },
            signal: new AbortController().signal,
            transport: {
                async listPlugins() {
                    return [];
                },
                async listVaultFiles() {
                    return [];
                },
                resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
            },
            ui: STRATOMICON_UI,
        }),
        documentObject: doc,
        globalObject: globalStub,
        onStateChanged() {},
    });
    t.after(() => workspace.dispose());

    const makeWinShell = () => ({
        setHeaderBadge() {},
        setSubtitle() {},
        setTitle() {},
    });
    workspace.mount({
        container: doc.createElement("div"),
        launchParams: {
            systemFile: {
                displayPath: "",
                grantToken: "bad-pdf-launch",
                async revoke() {
                    revokedBad.push("launch");
                },
            },
        },
        restoredState: null,
        windowId: "win-pdf-bad",
        windowShell: makeWinShell(),
    });
    workspace.openSystemFile({
        systemFile: {
            displayPath: "",
            grantToken: "bad-pdf-open",
            async revoke() {
                revokedBad.push("open");
            },
        },
        windowId: "win-pdf-bad",
    });
    await flushMicrotasks();
    assert.deepEqual(revokedBad, ["launch", "open"]);

    workspace.mount({
        container: doc.createElement("div"),
        launchParams: {
            systemFile: {
                displayPath: "/tmp/one.pdf",
                fileName: "one.pdf",
                fileUrl: "stratomicon-plugin://localhost/system-file/pdf-tok-1",
                grantToken: "pdf-tok-1",
                mimeType: "application/pdf",
                async revoke() {
                    revokedPrior.push("pdf-tok-1");
                },
                sizeBytes: 64,
            },
        },
        restoredState: null,
        windowId: "win-pdf-dup",
        windowShell: makeWinShell(),
    });
    workspace.mount({
        container: doc.createElement("div"),
        launchParams: { relativePath: "docs/two.pdf" },
        restoredState: null,
        windowId: "win-pdf-dup",
        windowShell: makeWinShell(),
    });
    await flushMicrotasks();
    assert.deepEqual(revokedPrior, ["pdf-tok-1"]);

    // 4. pdf_toolkit_panel emits pdf.transform trace on success and sanitized code (never raw error.message) on failure.
    const toolkitHost = doc.createElement("div");
    let failWrite = false;
    const toolkit = createPdfToolkitController({
        container: toolkitHost,
        documentObject: doc,
        files: /** @type {any} */ ({
            async createBinaryVaultFile() {
                if (failWrite) {
                    throw Object.assign(new Error("Disk full writing /secret/vault/docs/out.pdf"), {
                        code: "io_disk_full",
                    });
                }
            },
        }),
        getKnownVaultPaths: () => ["docs/manual.pdf"],
        getVaultEpoch: () => 1,
        globalObject: globalStub,
        log: /** @type {any} */ (logSpy),
        transport: /** @type {any} */ ({
            async invokePluginCommand() {
                return {
                    objectCount: 2,
                    outputByteLength: SAMPLE_PDF_BYTES.byteLength,
                    pageCount: 2,
                    parts: [{ l: SAMPLE_PDF_BYTES.byteLength, o: 0, t: "slice" }],
                };
            },
            async readVaultFileBase64() {
                return { bytesBase64: SAMPLE_PDF_BASE64, mimeType: "application/pdf" };
            },
        }),
        ui: STRATOMICON_UI,
    });
    t.after(() => toolkit.dispose());

    toolkit.update({
        error: null,
        file: { fileName: "manual.pdf", relativePath: "docs/manual.pdf", sizeBytes: SAMPLE_PDF_BYTES.byteLength },
        loading: false,
        report: createSampleInspection({ pageCount: 2 }),
        wasmEnabled: true,
    });
    toolkitHost.querySelector('[data-action="extract-pages"]')?.click();
    await flushMicrotasks();

    const transformTrace = recordedLogs.find(
        (entry) => entry.event === "pdf.transform" && entry.level === "trace"
    );
    assert.equal(transformTrace !== undefined, true, "must emit pdf.transform trace");
    assert.equal(typeof transformTrace.fields.duration_ms, "number");
    assert.equal(transformTrace.fields.operation, "extract");
    assert.equal(transformTrace.fields.fileCount, 1);

    failWrite = true;
    toolkitHost.querySelector('[data-action="extract-pages"]')?.click();
    await flushMicrotasks();
    const failLog = recordedLogs.find((entry) => entry.event === "pdf.transform_failed");
    assert.equal(failLog !== undefined, true);
    assert.equal(failLog.fields.code, "io_disk_full");
    assert.equal(JSON.stringify(failLog).includes("/secret/vault"), false, "pdf.transform_failed must never log raw paths");
});
