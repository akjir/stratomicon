// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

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
} from "../../plugins/core/app-pdf/ui/pdf_source_loader.js";
import { createPdfToolkitController } from "../../plugins/core/app-pdf/ui/pdf_toolkit_panel.js";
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
                registerWindowType(spec) {
                    registeredWindowType = spec;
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
    assert.equal(registeredWindowType.windowMode, "multi");
    assert.equal(registeredWindowType.placement, "none");
    assert.equal(registeredWindowType.ribbonVisible, false);
    assert.equal(registeredWindowType.icon, "file-text");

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
