// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    extractVaultFolderPath,
    mountPluginHostView,
    renderBinaryUnsupportedView,
    renderRawTextFileView,
} from "../../frontend/plugin-host/file_views.js";
import {
    disposeAllLazyPluginRuntimes,
} from "../../frontend/plugin-host/lazy_runtime.js";
import { renderFileHandlingOverview } from "../../frontend/views/file_handling.js";
import { renderPluginsOverview } from "../../frontend/views/plugins.js";
import { createShellSettingsController } from "../../frontend/views/settings.js";
import {
    buildVaultFileTree,
    createWorkspaceState,
    ensureWindowPane,
    openVaultFileInWorkspace,
} from "../../plugins/core/app-docs/ui/workspace_model.js";
import {
    StratomiconPdfViewer,
    disposePluginRuntime as disposePdfPluginRuntime,
    trimPluginMemory as trimPdfPluginMemory,
} from "../../plugins/core/app-pdf/ui/app-pdf.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";

test("raw text view auto-saves edits without a manual Save button, and binary fallback triggers open externally", () => {
    const doc = createMockDocument();
    const rawContainer = doc.createElement("div");
    let latestInput = null;
    let blurredContent = null;
    let openedExternally = null;

    const editor = renderRawTextFileView(
        rawContainer,
        {
            content: "Line 1\n**Not rendered**",
            fileName: "notes.txt",
            relativePath: "scratch/notes.txt",
            sizeBytes: 23,
        },
        {
            onBlur(content) {
                blurredContent = content;
            },
            onInput(content) {
                latestInput = content;
            },
            onOpenExternally(relativePath) {
                openedExternally = relativePath;
            },
        }
    );

    assert.ok(
        rawContainer.querySelector('[data-action="save-raw-text"]') === null,
        "Raw text editor must not render a manual Save button"
    );
    assert.equal(editor.textarea.value, "Line 1\n**Not rendered**");
    assert.equal(editor.isDirty(), false);
    editor.textarea.value = "Updated plain text";
    editor.textarea.dispatchEvent({ type: "input" });
    assert.equal(editor.isDirty(), true);
    assert.equal(latestInput, "Updated plain text");
    editor.textarea.dispatchEvent({ type: "blur" });
    assert.equal(blurredContent, "Updated plain text");
    editor.markSaved("Updated plain text", 18);
    assert.equal(editor.isDirty(), false);
    assert.ok(rawContainer.textContent.includes("18 B"));

    const binaryContainer = doc.createElement("div");
    const alwaysExternalChanges = [];
    renderBinaryUnsupportedView(
        binaryContainer,
        {
            detectedType: "Binary file (.bin)",
            extension: ".bin",
            fileName: "archive.bin",
            folderPath: "notes/daily/friday",
            isKnownExtension: true,
            relativePath: "notes/daily/friday/archive.bin",
            sizeBytes: 2048,
        },
        {
            onOpenExternally(relativePath) {
                openedExternally = relativePath;
            },
            onToggleAlwaysOpenExternally(extension, enabled) {
                alwaysExternalChanges.push({ enabled, extension });
            },
        }
    );

    assert.equal(extractVaultFolderPath("notes/daily/friday/archive.bin"), "notes/daily/friday");
    assert.equal(extractVaultFolderPath("root.zip"), "");
    assert.ok(binaryContainer.textContent.includes("archive.bin"));
    assert.ok(binaryContainer.textContent.includes("Folder"));
    assert.ok(binaryContainer.textContent.includes("notes/daily/friday"));
    assert.equal(
        binaryContainer.textContent.includes("notes/daily/friday/archive.bin"),
        false,
        "Folder row must display only the parent folder path, not the full file path"
    );
    assert.ok(binaryContainer.textContent.includes("2.0 KiB"));
    assert.ok(binaryContainer.textContent.includes("No plugin is installed for this binary file type."));
    binaryContainer.querySelector('[data-action="open-externally"]').click();
    assert.equal(openedExternally, "notes/daily/friday/archive.bin");

    const alwaysCheckbox = binaryContainer.querySelector('[data-action="always-open-externally"]');
    assert.ok(alwaysCheckbox, "known binary extension must render Always open externally checkbox");
    assert.ok(binaryContainer.textContent.includes("Always open externally"));
    assert.equal(alwaysCheckbox.checked, false);
    alwaysCheckbox.checked = true;
    alwaysCheckbox.dispatchEvent({ type: "change" });
    assert.deepEqual(alwaysExternalChanges, [{ enabled: true, extension: ".bin" }]);

    // Root-level file displays "Vault root", and unknown/extensionless files omit Always open externally.
    const rootBinaryContainer = doc.createElement("div");
    renderBinaryUnsupportedView(
        rootBinaryContainer,
        {
            detectedType: "Binary data",
            extension: ".unknownext",
            fileName: "mystery.unknownext",
            folderPath: "",
            isKnownExtension: false,
            relativePath: "mystery.unknownext",
            sizeBytes: 64,
        },
        {
            onOpenExternally() {},
            onToggleAlwaysOpenExternally() {},
        }
    );
    assert.ok(rootBinaryContainer.textContent.includes("Vault root"));
    assert.equal(
        rootBinaryContainer.querySelector('[data-action="always-open-externally"]'),
        null,
        "unknown extension must not render Always open externally checkbox"
    );
});

test("renderFileHandlingOverview lists known extensions, filters by extension or plugin name, and dispatches selection", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    const selections = [];
    const searches = [];

    const entries = [
        {
            availablePlugins: [],
            configuredHandler: "external",
            defaultPluginId: null,
            effectiveHandler: "external",
            extension: ".zip",
            isBinary: true,
        },
        {
            availablePlugins: [
                {
                    handlerId: "plugin:pdf",
                    origin: "core",
                    pluginId: "pdf",
                    pluginName: "PDF Viewer",
                },
            ],
            configuredHandler: null,
            defaultPluginId: "pdf",
            effectiveHandler: "plugin:pdf",
            extension: ".pdf",
            isBinary: true,
        },
        {
            availablePlugins: [],
            configuredHandler: null,
            defaultPluginId: null,
            effectiveHandler: "none",
            extension: ".png",
            isBinary: true,
        },
    ];

    renderFileHandlingOverview(container, entries, {
        onSearchChange(query) {
            searches.push(query);
        },
        onSelectHandler(extension, nextHandler) {
            selections.push({ extension, nextHandler });
        },
        searchQuery: "",
    });

    const rows = container.querySelectorAll(".file-handling-row");
    assert.equal(rows.length, 3);
    assert.deepEqual(
        rows.map((row) => row.getAttribute("data-extension")),
        [".pdf", ".png", ".zip"],
        "extensions must render in alphabetical order"
    );

    const pdfSelect = rows[0].querySelector('[data-action="select-file-handler"]');
    assert.ok(pdfSelect, ".pdf row must render themed select dropdown");
    assert.equal(pdfSelect.tagName, "SELECT");
    assert.ok(pdfSelect.className.includes("select-input"));
    assert.equal(pdfSelect.value, "plugin:pdf");
    assert.deepEqual(
        pdfSelect.querySelectorAll("option").map((option) => [option.value, option.textContent]),
        [
            ["plugin:pdf", "PDF Viewer"],
            ["external", "Open externally"],
            ["none", "None"],
        ]
    );

    const zipSelect = rows[2].querySelector('[data-action="select-file-handler"]');
    assert.equal(zipSelect.value, "external");

    // Changing select value fires delegated onSelectHandler callback.
    pdfSelect.value = "external";
    pdfSelect.dispatchEvent({ type: "change" });
    assert.deepEqual(selections, [{ extension: ".pdf", nextHandler: "external" }]);

    // Search filters by plugin display name as well as extension.
    const searchInput = container.querySelector('[data-action="search-file-handlers"]');
    searchInput.value = "PDF Viewer";
    searchInput.dispatchEvent({ type: "input" });
    assert.deepEqual(searches, ["PDF Viewer"]);
    assert.deepEqual(
        container.querySelectorAll(".file-handling-row").map((row) => row.getAttribute("data-extension")),
        [".pdf"]
    );

    searchInput.value = "no-such-ext";
    searchInput.dispatchEvent({ type: "input" });
    assert.equal(container.querySelectorAll(".file-handling-row").length, 0);
    assert.ok(container.textContent.includes("No matching file extensions."));
});

test("plugin host mounts core pdf Web Component with WASM metadata and degrades gracefully when WASM is off", async () => {
    const doc = createMockDocument();
    doc.registerCustomElement("stratomicon-pdf-viewer", StratomiconPdfViewer);
    const container = doc.createElement("div");
    const calls = [];

    const transport = {
        async call(command, args) {
            calls.push({ args, command });
            if (command === "invoke_plugin_command") {
                return {
                    byteLength: 512,
                    estimatedPageCount: 3,
                    hasEofMarker: true,
                    hasTrailer: true,
                    isValidPdf: true,
                    pdfVersion: "1.7",
                };
            }
            return null;
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `stratomicon-plugin://localhost/plugins/${pluginId}/${assetPath}`;
        },
        resolveVaultFileUrl(relativePath) {
            return `stratomicon-plugin://localhost/vault/${relativePath}`;
        },
    };

    const pdfPluginDescriptor = {
        active: true,
        enabled: true,
        id: "app-pdf",
        name: "PDF viewer",
        origin: "core",
        permissions: ["file:read", "file:write", "sync:rules", "wasm:execute"],
        required: false,
        riskLevel: "high",
        status: "active",
        uiSlots: [],
        wasmMode: "optional",
    };

    const importedUrls = [];
    const activeHost = await mountPluginHostView(
        container,
        {
            fileName: "spec.pdf",
            handler: { extensions: [".pdf"], mimeTypes: ["application/pdf"], mode: "view", priority: 100 },
            hasWasm: true,
            kind: "plugin_handled",
            pluginId: "app-pdf",
            relativePath: "docs/spec.pdf",
            sizeBytes: 512,
            uiEntry: "ui/app-pdf.js",
            uiStyles: "ui/app-pdf.css",
            uiTagName: "stratomicon-pdf-viewer",
            wasmEnabled: true,
        },
        {
            async importModule(url) {
                importedUrls.push(url);
            },
            onOpenExternally() {},
            plugin: pdfPluginDescriptor,
            transport,
        }
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(importedUrls, ["stratomicon-plugin://localhost/plugins/app-pdf/ui/app-pdf.js"]);
    assert.equal(doc.head.childNodes.length, 1, "plugin stylesheet must mount into head");
    assert.ok(container.querySelector("iframe"), "PDF viewer must mount iframe preview");
    assert.ok(container.textContent.includes("PDF 1.7"), "WASM metadata version must render");
    assert.ok(container.textContent.includes("3 pages (est.)"), "WASM page estimate must render");
    const actionCalls = calls.filter((entry) => entry.command !== "plugin_log_event");
    assert.equal(actionCalls[0].command, "invoke_plugin_command");

    container.querySelector('[data-action="open-externally"]').click();
    const afterOpenCalls = calls.filter((entry) => entry.command !== "plugin_log_event");
    assert.equal(afterOpenCalls[1].command, "open_file_externally");
    assert.equal(afterOpenCalls[1].args.relativePath, "docs/spec.pdf");

    activeHost.dispose();
    assert.equal(doc.head.childNodes.length, 0, "disposing plugin host must remove stylesheet");

    // Graceful degradation when WASM is disabled
    calls.length = 0;
    const degradedHost = await mountPluginHostView(
        container,
        {
            fileName: "spec.pdf",
            handler: { extensions: [".pdf"], mimeTypes: ["application/pdf"], mode: "view", priority: 100 },
            hasWasm: true,
            kind: "plugin_handled",
            pluginId: "app-pdf",
            relativePath: "docs/spec.pdf",
            sizeBytes: 512,
            uiEntry: "ui/app-pdf.js",
            uiStyles: null,
            uiTagName: "stratomicon-pdf-viewer",
            wasmEnabled: false,
        },
        {
            async importModule() {},
            onOpenExternally() {},
            plugin: pdfPluginDescriptor,
            transport,
        }
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(
        calls.filter((entry) => entry.command !== "plugin_log_event").length,
        0,
        "disabled WASM must not invoke WASM commands"
    );
    assert.ok(container.querySelector("iframe"), "PDF preview must continue working without WASM");
    assert.ok(container.textContent.includes("WASM disabled"));
    degradedHost.dispose();
});

test("mountPluginHostView fails closed with sandboxed iframe and empty permissions when options.plugin is omitted or mismatched", async () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    let capturedContext = null;
    let mainRealmImportCalled = false;
    const harness = createSandboxTestHarness({
        resolveModule() {
            return {};
        },
    });
    const origOnMounted = harness.onSandboxIframeMounted;
    const onIframeMounted = (info) => {
        origOnMounted(info);
        const frameDoc = harness.frames.at(-1).frameDocument;
        const origCreate = frameDoc.createElement.bind(frameDoc);
        frameDoc.createElement = (tagName) => {
            const element = origCreate(tagName);
            if (tagName === "stratomicon-failclosed-widget") {
                element.setPluginContext = (context) => {
                    capturedContext = context;
                };
            }
            return element;
        };
    };

    const transport = {
        async call() {
            throw new Error("transport must not be reached without permissions");
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `http://127.0.0.1:3847/api/plugins/${pluginId}/assets/${assetPath}`;
        },
    };

    const host = await mountPluginHostView(
        container,
        {
            fileName: "secret.pdf",
            handler: { extensions: [".pdf"], mimeTypes: ["application/pdf"], mode: "view", priority: 100 },
            hasWasm: false,
            kind: "plugin_handled",
            pluginId: "pdf",
            relativePath: "secret.pdf",
            sizeBytes: 16,
            uiEntry: "ui/widget.js",
            uiStyles: null,
            uiTagName: "stratomicon-failclosed-widget",
            wasmEnabled: false,
        },
        {
            fetchAssetText: harness.fetchPluginAssetText,
            globalObject: harness.globalObject,
            async importModule() {
                mainRealmImportCalled = true;
            },
            onIframeMounted,
            onOpenExternally() {},
            transport,
        }
    );

    try {
        await host.ready;
        await settleSandboxMessages();
        assert.equal(mainRealmImportCalled, false, "omitted options.plugin must fail closed into sandboxed iframe");
        assert.ok(container.querySelector('iframe[sandbox="allow-scripts"]'));
        assert.ok(capturedContext, "sandboxed widget must receive RPC-backed context");
        await assert.rejects(
            () => capturedContext.settings.get("theme", { global: "global" }),
            (error) => error?.code === "permission_denied",
            "omitting options.plugin must fail closed with permissions: []"
        );
        await assert.rejects(
            () => capturedContext.transport.call("read_vault_file_base64", { relativePath: "secret.pdf" }),
            (error) => error?.code === "permission_denied",
            "omitting options.plugin must deny file:read"
        );
    } finally {
        host.dispose();
        await settleSandboxMessages(20);
    }
});

test("plugins overview renders top policy switches, unified alphabetical expandable cards, search, and required locks", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    let allowExternalEvent = null;
    let approvalEvent = null;
    let enabledToggleEvent = null;
    let globalToggleEvent = null;
    let openedSettingsTab = null;
    let searchValue = "";
    const expandedPluginIds = new Set();

    const samplePlugins = [
        {
            active: false,
            description: "External board sync",
            enabled: true,
            fileHandlers: [{ extensions: [".ttask"] }],
            id: "tiertask",
            name: "TierTask",
            origin: "external",
            permissions: ["file:read", "wasm:execute"],
            required: false,
            riskLabel: "High (WASM)",
            riskLevel: "high",
            status: "pending_wasm_approval",
            uiSlots: [{ id: "board", region: "viewport", title: "Board" }],
            version: "0.2.0",
            wasmDeclared: true,
            wasmEnabled: false,
            wasmMode: "required",
        },
        {
            active: true,
            description: "Built-in PDF viewer",
            enabled: true,
            fileHandlers: [{ extensions: [".pdf"] }],
            id: "pdf",
            name: "PDF viewer",
            origin: "core",
            permissions: ["file:read", "sync:rules", "wasm:execute"],
            required: false,
            riskLabel: "High (WASM)",
            riskLevel: "high",
            status: "active",
            uiSlots: [],
            version: "0.1.0",
            wasmDeclared: true,
            wasmEnabled: true,
            wasmMode: "optional",
        },
        {
            active: true,
            description: "Built-in diagnostic console",
            enabled: true,
            fileHandlers: [],
            id: "app-log",
            name: "Diagnostic logs",
            origin: "core",
            permissions: ["settings:read", "log:manage", "log:read"],
            required: true,
            riskLabel: "Medium",
            riskLevel: "medium",
            status: "active",
            uiSlots: [{ id: "diagnostics", region: "settings", title: "Diagnostics" }],
            version: "0.1.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
        {
            active: true,
            description: "Default tabbed .nom workspace",
            enabled: true,
            fileHandlers: [],
            id: "app-base",
            name: "Base workspace",
            origin: "core",
            permissions: ["settings:read", "file:read", "file:write"],
            required: true,
            riskLabel: "Medium",
            riskLevel: "medium",
            status: "active",
            uiSlots: [{ id: "workspace", region: "viewport", title: "Workspace" }],
            version: "0.1.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
    ];

    renderPluginsOverview(container, samplePlugins, {
        allowExternalPlugins: true,
        expandedPluginIds,
        globalWasmEnabled: true,
        onOpenPluginSettings(tabId) {
            openedSettingsTab = tabId;
        },
        onSearchChange(query) {
            searchValue = query;
        },
        onToggleAllowExternal(allowed) {
            allowExternalEvent = allowed;
        },
        onToggleExpanded(pluginId, expanded) {
            if (expanded) {
                expandedPluginIds.add(pluginId);
            } else {
                expandedPluginIds.delete(pluginId);
            }
        },
        onToggleExternalApproval(pluginId, approved) {
            approvalEvent = { approved, pluginId };
        },
        onToggleGlobalWasm(enabled) {
            globalToggleEvent = enabled;
        },
        onTogglePluginEnabled(pluginId, enabled) {
            enabledToggleEvent = { enabled, pluginId };
        },
        pluginSettingsTabIds: new Map([["app-log", "diagnostics"]]),
        searchQuery: searchValue,
    });

    // Top policy switches appear above the unified plugin list
    const allowExternalSwitch = container.querySelector('[data-action="toggle-allow-external"]');
    const globalWasmSwitch = container.querySelector('[data-action="toggle-global-wasm"]');
    assert.ok(allowExternalSwitch, "must render Allow external plugins switch");
    assert.ok(globalWasmSwitch, "must render Allow WASM execution switch");
    assert.equal(allowExternalSwitch.getAttribute("role"), "switch");
    assert.equal(allowExternalSwitch.getAttribute("aria-checked"), "true");
    assert.equal(globalWasmSwitch.getAttribute("role"), "switch");
    assert.equal(globalWasmSwitch.getAttribute("aria-checked"), "true");

    allowExternalSwitch.click();
    assert.equal(allowExternalEvent, false);
    globalWasmSwitch.click();
    assert.equal(globalToggleEvent, false);

    // Unified list is sorted strictly alphabetically by display title without Core/External split
    const cards = container.querySelectorAll(".plugin-row-card");
    assert.deepEqual(
        cards.map((card) => card.getAttribute("data-plugin-id")),
        ["app-base", "app-log", "pdf", "tiertask"]
    );

    // Cards start collapsed by default and expand downward when clicking card background
    const pdfCard = container.querySelector('[data-plugin-id="pdf"]');
    const pdfDetails = pdfCard.querySelector(".plugin-row-details");
    assert.equal(pdfCard.getAttribute("data-expanded"), "false");
    assert.equal(pdfDetails.hidden, true);

    // Clicking the right-hand toggle switch disables PDF without expanding the card
    const pdfToggle = pdfCard.querySelector('[data-action="toggle-plugin-enabled"]');
    assert.equal(pdfToggle.disabled, false);
    assert.equal(pdfToggle.getAttribute("aria-checked"), "true");
    pdfToggle.click();
    assert.deepEqual(enabledToggleEvent, { enabled: false, pluginId: "pdf" });
    assert.equal(pdfCard.getAttribute("data-expanded"), "false");

    // Clicking the card background expands metadata downward (TierTask card behavior)
    pdfCard.querySelector(".plugin-row-main").click();
    assert.equal(pdfCard.getAttribute("data-expanded"), "true");
    assert.equal(pdfDetails.hidden, false);
    assert.ok(expandedPluginIds.has("pdf"));
    assert.ok(pdfDetails.textContent.includes("Core"));
    assert.ok(pdfDetails.textContent.includes("High (WASM)"));
    assert.ok(pdfDetails.textContent.includes("WASM: Optional"));
    assert.ok(pdfDetails.textContent.includes(".pdf"));

    // Required Core plugins (app-base, app-log) have checked, locked toggles and active gear icon opens Options
    const logCard = container.querySelector('[data-plugin-id="app-log"]');
    const logToggle = logCard.querySelector('[data-action="toggle-plugin-enabled"]');
    assert.equal(logToggle.disabled, true);
    assert.equal(logToggle.getAttribute("aria-checked"), "true");
    assert.equal(logToggle.getAttribute("aria-disabled"), "true");
    const logOptionsButton = logCard.querySelector('[data-action="open-plugin-options"]');
    assert.ok(logOptionsButton, "active plugin with settings tab must show gear icon button");
    logOptionsButton.click();
    assert.equal(openedSettingsTab, "diagnostics");
    assert.equal(logCard.getAttribute("data-expanded"), "false");

    // External WASM required plugin exposes approve control inside expanded details
    const tierTaskCard = container.querySelector('[data-plugin-id="tiertask"]');
    tierTaskCard.querySelector(".plugin-row-main").click();
    const tierTaskDetails = tierTaskCard.querySelector(".plugin-row-details");
    assert.equal(tierTaskDetails.hidden, false);
    assert.ok(tierTaskDetails.textContent.includes("External"));
    assert.ok(tierTaskDetails.textContent.includes("WASM: Required"));
    assert.ok(tierTaskDetails.textContent.includes("Pending WASM approval"));
    tierTaskCard.querySelector('[data-action="approve-wasm"]').click();
    assert.deepEqual(approvalEvent, { approved: true, pluginId: "tiertask" });

    // Search bar filters unified list in place without losing the search input
    const searchInput = container.querySelector('[data-action="search-plugins"]');
    assert.ok(searchInput, "must render plugin search input");
    searchInput.value = "pdf";
    searchInput.dispatchEvent({ type: "input" });
    assert.equal(searchValue, "pdf");
    const filteredCards = container.querySelectorAll(".plugin-row-card");
    assert.deepEqual(
        filteredCards.map((card) => card.getAttribute("data-plugin-id")),
        ["pdf"]
    );

    // Non-.nom vault files integrate cleanly into file tree and tab workspace
    const tree = buildVaultFileTree(
        [
            {
                blockCount: 1,
                directive: "document",
                fields: [],
                id: "1dOcTeSt01",
                relativePath: "welcome.nom",
                titlePlain: "Welcome",
                updatedAt: "2026-12-06T00:00:00Z",
            },
        ],
        ["docs"],
        [
            {
                entityDirective: "document",
                entityId: "1dOcTeSt01",
                fileName: "welcome.nom",
                isNom: true,
                relativePath: "welcome.nom",
                sizeBytes: 50,
            },
            {
                entityDirective: null,
                entityId: null,
                fileName: "manual.pdf",
                isNom: false,
                relativePath: "docs/manual.pdf",
                sizeBytes: 1200,
            },
        ]
    );
    assert.equal(tree.folders[0].files.length, 1);
    assert.equal(tree.folders[0].files[0].extension, "PDF");

    const workspace = createWorkspaceState();
    ensureWindowPane(workspace, "win-1");
    const opened = openVaultFileInWorkspace(workspace, "docs/manual.pdf");
    assert.equal(opened.opened, true);
    assert.equal(opened.view.vaultFilePath, "docs/manual.pdf");
    assert.equal(opened.view.entityId, null);
});

test("plugin host exposes scoped pluginContext.config mediated exclusively through transport.call", async () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    let capturedContext = null;
    const calls = [];

    documentObject.customElements = new Map([
        [
            "stratomicon-config-widget",
            class {
                setPluginContext(context) {
                    capturedContext = context;
                }
            },
        ],
    ]);

    const originalCreate = documentObject.createElement.bind(documentObject);
    documentObject.createElement = (tagName) => {
        const element = originalCreate(tagName);
        if (tagName === "stratomicon-config-widget") {
            element.setPluginContext = (context) => {
                capturedContext = context;
            };
        }
        return element;
    };

    const transport = {
        async call(command, args) {
            calls.push({ args, command });
            if (command === "plugin_settings_get") {
                return { entries: {}, value: "dark", view: "effective" };
            }
            return {
                bucket: args.bucket ?? "device",
                bucketEntries: { default_zoom: 125 },
                effectiveEntries: { default_zoom: 125 },
                scope: args.scope ?? { kind: "plugin", name: "pdf" },
            };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `http://127.0.0.1:3847/api/plugins/${pluginId}/assets/${assetPath}`;
        },
    };

    const host = await mountPluginHostView(
        container,
        {
            fileName: "sample.pdf",
            handler: { extensions: [".pdf"], mimeTypes: ["application/pdf"], mode: "view", priority: 100 },
            hasWasm: false,
            kind: "plugin_handled",
            pluginId: "pdf",
            relativePath: "sample.pdf",
            sizeBytes: 32,
            uiEntry: "ui/widget.js",
            uiStyles: null,
            uiTagName: "stratomicon-config-widget",
            wasmEnabled: false,
        },
        {
            async importModule() {},
            onOpenExternally() {},
            plugin: {
                active: true,
                enabled: true,
                id: "pdf",
                name: "PDF viewer",
                origin: "core",
                permissions: ["settings:read", "settings:write"],
                required: false,
                riskLevel: "medium",
                status: "active",
                uiSlots: [],
                wasmMode: "none",
            },
            transport,
        }
    );

    assert.ok(capturedContext?.settings, "pluginContext must expose settings interface");
    const theme = await capturedContext.settings.get("theme", { global: "global" });
    assert.equal(theme, "dark");
    const updated = await capturedContext.settings.set("default_zoom", 125, { bucket: "device" });
    assert.deepEqual(updated.effectiveEntries, { default_zoom: 125 });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].command, "plugin_settings_get");
    assert.equal(calls[0].args.pluginId, "pdf");
    assert.equal(calls[0].args.key, "theme");
    assert.deepEqual(calls[0].args.scope, { kind: "global", name: "global" });
    assert.equal(calls[1].command, "plugin_settings_set");
    assert.equal(calls[1].args.pluginId, "pdf");
    assert.equal(calls[1].args.key, "default_zoom");
    assert.equal(calls[1].args.value, 125);
    assert.equal(calls[1].args.bucket, "device");
    assert.deepEqual(calls[1].args.scope, { kind: "plugin", name: "pdf" });

    host.dispose();
});

test("plugins overview displays external plugins path and locks startup-detected external plugins until allowed", () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    let enableAttemptCount = 0;

    const lockedExternalPlugin = {
        active: false,
        description: "Minimal external mock plugin.",
        enabled: true,
        fileHandlers: [],
        id: "mock-external",
        name: "Mock external plugin",
        origin: "external",
        permissions: ["settings:read", "settings:write"],
        required: false,
        riskLabel: "Medium",
        riskLevel: "medium",
        status: "disabled_by_external_policy",
        uiSlots: [{ id: "mock-external-settings", region: "settings" }],
        version: "0.1.0",
        wasmDeclared: false,
        wasmEnabled: false,
        wasmMode: "none",
    };

    const hostilePath = "/vault/<img src=x onerror=alert(1)>/.stratomicon/plugins";
    renderPluginsOverview(container, [lockedExternalPlugin], {
        allowExternalPlugins: false,
        externalPluginsPath: hostilePath,
        globalWasmEnabled: true,
        onToggleAllowExternal() {},
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
        onTogglePluginEnabled() {
            enableAttemptCount += 1;
        },
    });

    const pathElement = container.querySelector('[data-role="external-plugins-path"]');
    assert.ok(pathElement, "must display external plugins folder path under Allow external plugins");
    assert.equal(pathElement.textContent, hostilePath);
    assert.equal(
        pathElement.querySelectorAll("img").length,
        0,
        "external plugins path must be rendered as inert text"
    );

    const mockCard = container.querySelector('[data-plugin-id="mock-external"]');
    assert.ok(mockCard, "startup-detected external plugin must appear in plugin overview");
    const mockToggle = mockCard.querySelector('[data-action="toggle-plugin-enabled"]');
    assert.equal(mockToggle.disabled, true);
    assert.equal(mockToggle.getAttribute("aria-disabled"), "true");
    assert.equal(mockToggle.getAttribute("aria-checked"), "false");
    mockToggle.click();
    assert.equal(enableAttemptCount, 0, "locked external plugin toggle must not fire");

    // When no vault is open, show clear fallback hint instead of a stale path.
    renderPluginsOverview(container, [lockedExternalPlugin], {
        allowExternalPlugins: false,
        externalPluginsPath: null,
        globalWasmEnabled: true,
        onToggleAllowExternal() {},
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
        onTogglePluginEnabled() {},
    });
    const emptyPathElement = container.querySelector('[data-role="external-plugins-path"]');
    assert.ok(emptyPathElement, "must display fallback path hint when no vault is open");
    assert.ok(emptyPathElement.textContent.includes(".stratomicon/plugins"));
});

test("external WASM approval button uses explicit wasmApproved state and hides while external plugins are locked", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");

    const lockedWasmPlugin = {
        active: false,
        description: "External WASM locked by policy",
        enabled: true,
        fileHandlers: [],
        id: "locked-wasm",
        name: "Locked WASM",
        origin: "external",
        permissions: ["wasm:execute"],
        required: false,
        riskLabel: "High (WASM)",
        riskLevel: "high",
        status: "disabled_by_external_policy",
        uiSlots: [],
        version: "0.1.0",
        wasmApproved: false,
        wasmDeclared: true,
        wasmEnabled: false,
        wasmMode: "required",
    };

    renderPluginsOverview(container, [lockedWasmPlugin], {
        allowExternalPlugins: false,
        expandedPluginIds: new Set(["locked-wasm"]),
        globalWasmEnabled: true,
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
    });
    assert.equal(
        container.querySelector('[data-action="revoke-wasm"]'),
        null,
        "locked external WASM plugin must never expose an active Revoke WASM button"
    );
    assert.equal(
        container.querySelector('[data-action="approve-wasm"]'),
        null,
        "locked external WASM plugin must hide Approve WASM until external plugins are allowed"
    );

    const unapprovedGlobalOff = {
        ...lockedWasmPlugin,
        id: "unapproved-wasm",
        name: "Unapproved WASM",
        status: "disabled_by_wasm",
        wasmApproved: false,
    };
    const approvedGlobalOff = {
        ...lockedWasmPlugin,
        id: "approved-wasm",
        name: "Approved WASM",
        status: "disabled_by_wasm",
        wasmApproved: true,
    };
    renderPluginsOverview(container, [unapprovedGlobalOff, approvedGlobalOff], {
        allowExternalPlugins: true,
        expandedPluginIds: new Set(["unapproved-wasm", "approved-wasm"]),
        globalWasmEnabled: false,
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
    });
    const unapprovedCard = container.querySelector('[data-plugin-id="unapproved-wasm"]');
    const approvedCard = container.querySelector('[data-plugin-id="approved-wasm"]');
    assert.ok(
        unapprovedCard.querySelector('[data-action="approve-wasm"]'),
        "unapproved external WASM plugin must show Approve WASM even when global WASM is off"
    );
    assert.ok(
        approvedCard.querySelector('[data-action="revoke-wasm"]'),
        "explicitly approved external WASM plugin must show Revoke WASM"
    );
});

test("StratomiconPdfViewer guards concurrent renders against Blob URL leaks, guards catch on disposal, catches external open errors, and supports signal + runtime disposal/trim", async () => {
    const doc = createMockDocument();
    doc.registerCustomElement("stratomicon-pdf-viewer", StratomiconPdfViewer);

    const originalCreateObjectURL = globalThis.URL?.createObjectURL;
    const originalRevokeObjectURL = globalThis.URL?.revokeObjectURL;
    const createdBlobUrls = [];
    const revokedBlobUrls = [];
    let blobSequence = 0;

    globalThis.URL.createObjectURL = () => {
        blobSequence += 1;
        const url = `blob:stratomicon-pdf-test-${blobSequence}`;
        createdBlobUrls.push(url);
        return url;
    };
    globalThis.URL.revokeObjectURL = (url) => {
        revokedBlobUrls.push(url);
    };

    const unhandledRejections = [];
    const onUnhandledRejection = (reason) => {
        unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
        // 1. Concurrent setPluginContext + connectedCallback must never leak an earlier Blob URL.
        /** @type {Array<{ reject: (error: unknown) => void, resolve: (value: unknown) => void }>} */
        const pendingReads = [];
        let openExternalShouldReject = false;
        const makeContext = (relativePath, signal = undefined) => ({
            file: { fileName: "guide.pdf", relativePath, sizeBytes: 128 },
            hasWasm: false,
            pluginId: "pdf",
            ...(signal ? { signal } : {}),
            transport: {
                call(command) {
                    if (command === "read_vault_file_base64") {
                        return new Promise((resolve, reject) => {
                            pendingReads.push({ reject, resolve });
                        });
                    }
                    if (command === "open_file_externally") {
                        if (openExternalShouldReject) {
                            return Promise.reject(new Error("OS opener unavailable"));
                        }
                        return Promise.resolve(null);
                    }
                    return Promise.resolve(null);
                },
            },
            wasmEnabled: false,
        });

        const viewer = doc.createElement("stratomicon-pdf-viewer");
        doc.body.appendChild(viewer);
        const contextA = makeContext("docs/guide.pdf");
        const contextB = makeContext("docs/guide-2.pdf");
        viewer.setPluginContext(contextA);
        viewer.setPluginContext(contextB);
        assert.equal(pendingReads.length, 2, "rapid setPluginContext calls trigger two reads");

        // Resolve the superseded first read BEFORE the second read settles.
        pendingReads[0].resolve({ bytesBase64: Buffer.from("%PDF-1.7\n").toString("base64") });
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(
            createdBlobUrls.length,
            0,
            "superseded earlier render generation must not create or leak a Blob URL"
        );

        // Resolve the active second read.
        pendingReads[1].resolve({ bytesBase64: Buffer.from("%PDF-1.7\n").toString("base64") });
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.deepEqual(createdBlobUrls, ["blob:stratomicon-pdf-test-1"]);
        const mountedFrame = viewer.querySelector("iframe");
        assert.ok(mountedFrame);
        assert.equal(mountedFrame.getAttribute("src"), "blob:stratomicon-pdf-test-1");

        // 2. Open externally rejection is caught cleanly and shows inline status alert without unhandled rejection.
        openExternalShouldReject = true;
        viewer.querySelector('[data-action="open-externally"]').click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(unhandledRejections.length, 0, "Open externally failure must not produce an unhandled rejection");
        const alertBanner = viewer.querySelector('[role="alert"]');
        assert.ok(alertBanner && alertBanner.hidden === false, "Open externally failure must show inline alert banner");
        assert.ok(alertBanner.textContent.includes("OS opener unavailable"));

        // 3. trimPluginMemory clears iframe src to about:blank and revokes Blob URLs.
        trimPdfPluginMemory();
        assert.equal(mountedFrame.getAttribute("src"), "about:blank", "trimPluginMemory must blank active iframe src");
        assert.deepEqual(revokedBlobUrls, ["blob:stratomicon-pdf-test-1"], "trimPluginMemory must revoke active Blob URL");

        // 4. Guarded catch block: detached viewer and superseded render rejecting read must not mutate DOM.
        const detachedViewer = doc.createElement("stratomicon-pdf-viewer");
        doc.body.appendChild(detachedViewer);
        pendingReads.length = 0;
        detachedViewer.setPluginContext(makeContext("docs/detached.pdf"));
        assert.equal(pendingReads.length, 1);
        const viewportBeforeDetach = detachedViewer.querySelector(".app-pdf-stage");
        detachedViewer.disconnectedCallback();
        pendingReads[0].reject(new Error("read failed after detach"));
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(
            viewportBeforeDetach?.querySelector(".app-pdf-fallback-card"),
            null,
            "rejected read after disconnect must NOT mutate detached viewport DOM"
        );

        const supersededViewer = doc.createElement("stratomicon-pdf-viewer");
        doc.body.appendChild(supersededViewer);
        pendingReads.length = 0;
        supersededViewer.setPluginContext(makeContext("docs/old.pdf"));
        supersededViewer.setPluginContext(makeContext("docs/new.pdf"));
        assert.equal(pendingReads.length, 2);
        pendingReads[1].resolve({ bytesBase64: Buffer.from("%PDF-1.7\n").toString("base64") });
        await new Promise((resolve) => setTimeout(resolve, 0));
        const activeNewFrame = supersededViewer.querySelector("iframe");
        assert.ok(activeNewFrame, "newer render must mount its iframe");
        pendingReads[0].reject(new Error("stale read failed"));
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(
            supersededViewer.querySelector("iframe"),
            activeNewFrame,
            "superseded render rejection must NOT overwrite active iframe with fallback"
        );
        supersededViewer.disconnectedCallback();

        // 5. context.signal abort + disposePluginRuntime deterministically blank iframe and revoke Blob URL.
        const signalController = new AbortController();
        const signalViewer = doc.createElement("stratomicon-pdf-viewer");
        doc.body.appendChild(signalViewer);
        pendingReads.length = 0;
        signalViewer.setPluginContext(makeContext("docs/signaled.pdf", signalController.signal));
        pendingReads[0].resolve({ bytesBase64: Buffer.from("%PDF-1.7\n").toString("base64") });
        await new Promise((resolve) => setTimeout(resolve, 0));
        const signalFrame = signalViewer.querySelector("iframe");
        const signalBlobUrl = signalFrame?.getAttribute("src");
        assert.ok(signalBlobUrl?.startsWith("blob:stratomicon-pdf-test-"));

        signalController.abort();
        assert.equal(signalFrame?.getAttribute("src"), "about:blank", "AbortSignal must blank iframe src");
        assert.ok(
            revokedBlobUrls.includes(signalBlobUrl),
            "AbortSignal must revoke active Blob URL"
        );

        // 6. disposePluginRuntime cleans up any remaining tracked viewers.
        const runtimeViewer = doc.createElement("stratomicon-pdf-viewer");
        doc.body.appendChild(runtimeViewer);
        pendingReads.length = 0;
        runtimeViewer.setPluginContext(makeContext("docs/runtime.pdf"));
        pendingReads[0].resolve({ bytesBase64: Buffer.from("%PDF-1.7\n").toString("base64") });
        await new Promise((resolve) => setTimeout(resolve, 0));
        const runtimeFrame = runtimeViewer.querySelector("iframe");
        const runtimeBlobUrl = runtimeFrame?.getAttribute("src");
        assert.ok(runtimeBlobUrl?.startsWith("blob:stratomicon-pdf-test-"));

        disposePdfPluginRuntime();
        assert.equal(runtimeFrame?.getAttribute("src"), "about:blank", "disposePluginRuntime must blank iframe src");
        assert.ok(
            revokedBlobUrls.includes(runtimeBlobUrl),
            "disposePluginRuntime must revoke active Blob URL"
        );
    } finally {
        disposePdfPluginRuntime();
        process.off("unhandledRejection", onUnhandledRejection);
        globalThis.URL.createObjectURL = originalCreateObjectURL;
        globalThis.URL.revokeObjectURL = originalRevokeObjectURL;
    }
});

test("rapid host-permission checkbox toggles compute from live state without overwriting earlier toggles", async () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const emittedUpdates = [];

    const plugin = {
        active: true,
        approvedHostPermissions: [],
        description: "Host explorer",
        enabled: true,
        id: "host-explorer",
        name: "Host explorer",
        origin: "external",
        permissions: ["os:launch", "system_fs:read", "system_fs:trash", "system_fs:write"],
        required: false,
        riskLevel: "high",
        status: "active",
        uiSlots: [],
        wasmMode: "none",
    };

    renderPluginsOverview(container, [plugin], {
        allowExternalPlugins: true,
        expandedPluginIds: new Set(["host-explorer"]),
        globalWasmEnabled: false,
        onSetHostPermissions(pluginId, permissions) {
            emittedUpdates.push({ permissions, pluginId });
        },
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
    });

    const checkboxes = container.querySelectorAll('[data-action="toggle-host-permission"]');
    const readBox = checkboxes.find((node) => node.getAttribute("data-permission") === "system_fs:read");
    const launchBox = checkboxes.find((node) => node.getAttribute("data-permission") === "os:launch");
    const trashBox = checkboxes.find((node) => node.getAttribute("data-permission") === "system_fs:trash");

    // Toggle 3 checkboxes rapidly BEFORE any re-render occurs.
    readBox.checked = true;
    readBox.dispatchEvent({ stopPropagation() {}, type: "change" });
    launchBox.checked = true;
    launchBox.dispatchEvent({ stopPropagation() {}, type: "change" });
    trashBox.checked = true;
    trashBox.dispatchEvent({ stopPropagation() {}, type: "change" });

    assert.deepEqual(emittedUpdates, [
        { permissions: ["system_fs:read"], pluginId: "host-explorer" },
        { permissions: ["os:launch", "system_fs:read"], pluginId: "host-explorer" },
        { permissions: ["os:launch", "system_fs:read", "system_fs:trash"], pluginId: "host-explorer" },
    ]);

    // Verify serialized settings controller host-permission updates do not drop rapid toggles.
    const settingsContainer = doc.createElement("div");
    doc.body.appendChild(settingsContainer);
    const pendingResolvers = [];
    const transportRequests = [];
    let currentApproved = [];
    const controller = createShellSettingsController({
        addListener(target, eventName, handler, capture = false) {
            target?.addEventListener?.(eventName, handler, capture);
        },
        documentObject: doc,
        elements: { pluginsListContainer: settingsContainer },
        onNotify() {},
        async onPluginsChanged() {},
        onThemeChange() {},
        async onWindowFrameChange() {},
    });
    controller.setPluginPolicy({ allowExternalPlugins: true, globalWasmEnabled: false });
    controller.setTransport({
        async listPlugins() {
            return [{ ...plugin, approvedHostPermissions: [...currentApproved] }];
        },
        async setPluginHostPermissions(pluginId, permissions) {
            transportRequests.push({ permissions: [...permissions], pluginId });
            return new Promise((resolve) => {
                pendingResolvers.push(() => {
                    currentApproved = [...permissions];
                    resolve({ ...plugin, approvedHostPermissions: [...permissions] });
                });
            });
        },
    });
    await controller.refreshPluginsList();
    settingsContainer
        .querySelector('[data-plugin-id="host-explorer"] [data-action="toggle-plugin-details"]')
        .click();

    const sBoxes = settingsContainer.querySelectorAll('[data-action="toggle-host-permission"]');
    const sRead = sBoxes.find((node) => node.getAttribute("data-permission") === "system_fs:read");
    const sLaunch = sBoxes.find((node) => node.getAttribute("data-permission") === "os:launch");
    sRead.checked = true;
    sRead.dispatchEvent({ stopPropagation() {}, type: "change" });
    sLaunch.checked = true;
    sLaunch.dispatchEvent({ stopPropagation() {}, type: "change" });

    assert.equal(transportRequests.length, 1, "second host-permission IPC call must queue behind first");
    pendingResolvers.shift()();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(transportRequests.length, 2, "second host-permission IPC call must run after first resolves");
    assert.deepEqual(transportRequests[1].permissions, ["os:launch", "system_fs:read"]);
    pendingResolvers.shift()();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(currentApproved, ["os:launch", "system_fs:read"]);
    controller.dispose?.();
});

test("core plugins display declared host permissions read-only with zero revoke controls while external clipboard permissions toggle independently", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const emittedUpdates = [];

    const coreDocs = {
        active: true,
        approvedHostPermissions: ["clipboard:read", "clipboard:write"],
        description: "Documents workspace",
        enabled: true,
        id: "app-docs",
        name: "Documents",
        origin: "core",
        permissions: ["clipboard:read", "clipboard:write", "settings:read", "file:read", "file:write"],
        required: true,
        riskLevel: "high",
        status: "active",
        uiSlots: [],
        wasmMode: "none",
    };
    const extClip = {
        active: true,
        approvedHostPermissions: [],
        description: "Clipboard helper",
        enabled: true,
        id: "ext-clip",
        name: "Clipboard helper",
        origin: "external",
        permissions: ["clipboard:read", "clipboard:write"],
        required: false,
        riskLevel: "high",
        status: "active",
        uiSlots: [],
        wasmMode: "none",
    };

    renderPluginsOverview(container, [coreDocs, extClip], {
        allowExternalPlugins: true,
        expandedPluginIds: new Set(["app-docs", "ext-clip"]),
        globalWasmEnabled: false,
        onSetHostPermissions(pluginId, permissions) {
            emittedUpdates.push({ permissions, pluginId });
        },
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
    });

    const coreCard = container.querySelector('[data-plugin-id="app-docs"]');
    assert.ok(coreCard, "core plugin card must render");
    assert.equal(
        coreCard.querySelectorAll('[data-action="toggle-host-permission"]').length,
        0,
        "core plugin must never render interactive host-permission toggles"
    );
    assert.equal(
        coreCard.querySelector('button[data-action="revoke-host-permissions"]'),
        null,
        "core plugin must never render a revoke host access button"
    );
    assert.ok(
        coreCard.textContent.includes("Built-in (always granted)"),
        "core plugin must clearly display built-in always-granted host permissions"
    );
    assert.ok(
        coreCard.querySelector('[data-role="core-host-permissions"]'),
        "core plugin must display read-only built-in host permissions list"
    );

    const extCard = container.querySelector('[data-plugin-id="ext-clip"]');
    const extBoxes = extCard.querySelectorAll('[data-action="toggle-host-permission"]');
    assert.equal(extBoxes.length, 2, "external plugin must render independent clipboard checkboxes");
    const writeBox = extBoxes.find((node) => node.getAttribute("data-permission") === "clipboard:write");
    writeBox.checked = true;
    writeBox.dispatchEvent({ stopPropagation() {}, type: "change" });
    assert.deepEqual(emittedUpdates, [{ permissions: ["clipboard:write"], pluginId: "ext-clip" }]);
});

test("plugins view and file handling view preserve search input node, focus, and caret across background re-renders", () => {
    const doc = createMockDocument();
    const pluginsContainer = doc.createElement("div");
    doc.body.appendChild(pluginsContainer);

    const basePlugins = [
        {
            active: true,
            description: "PDF viewer",
            enabled: true,
            id: "pdf",
            name: "PDF viewer",
            origin: "core",
            required: false,
            riskLevel: "high",
            status: "active",
            uiSlots: [],
            wasmMode: "optional",
        },
        {
            active: true,
            description: "Mermaid diagrams",
            enabled: true,
            id: "mermaid",
            name: "Mermaid",
            origin: "core",
            required: false,
            riskLevel: "low",
            status: "active",
            uiSlots: [],
            wasmMode: "none",
        },
    ];

    let pluginQuery = "";
    renderPluginsOverview(pluginsContainer, basePlugins, {
        allowExternalPlugins: false,
        globalWasmEnabled: true,
        onSearchChange(query) {
            pluginQuery = query;
        },
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
        searchQuery: pluginQuery,
    });

    const pluginSearchInput = pluginsContainer.querySelector('[data-action="search-plugins"]');
    pluginSearchInput.focus();
    pluginSearchInput.value = "mer";
    pluginSearchInput.setSelectionRange(3, 3);
    pluginSearchInput.dispatchEvent({ type: "input" });
    assert.equal(doc.activeElement, pluginSearchInput);

    // Background plugins_changed re-render arrives while user is focused in search input.
    renderPluginsOverview(
        pluginsContainer,
        [
            ...basePlugins,
            {
                active: true,
                description: "Mermaid extended",
                enabled: true,
                id: "mermaid-extra",
                name: "Mermaid Extra",
                origin: "external",
                required: false,
                riskLevel: "low",
                status: "active",
                uiSlots: [],
                wasmMode: "none",
            },
        ],
        {
            allowExternalPlugins: true,
            globalWasmEnabled: true,
            onSearchChange(query) {
                pluginQuery = query;
            },
            onToggleExternalApproval() {},
            onToggleGlobalWasm() {},
            searchQuery: pluginQuery,
        }
    );

    const pluginSearchAfter = pluginsContainer.querySelector('[data-action="search-plugins"]');
    assert.equal(
        pluginSearchAfter === pluginSearchInput,
        true,
        "background re-render must reuse plugins search input element"
    );
    assert.equal(
        doc.activeElement === pluginSearchInput,
        true,
        "background re-render must preserve search input focus"
    );
    assert.equal(pluginSearchAfter.selectionStart, 3);
    assert.equal(pluginSearchAfter.selectionEnd, 3);
    assert.deepEqual(
        pluginsContainer.querySelectorAll(".plugin-row-card").map((card) => card.getAttribute("data-plugin-id")),
        ["mermaid", "mermaid-extra"]
    );

    // Same focus preservation check for file handling overview.
    const fileHandlingContainer = doc.createElement("div");
    doc.body.appendChild(fileHandlingContainer);
    let fileQuery = "";
    const baseEntries = [
        {
            availablePlugins: [],
            configuredHandler: null,
            defaultPluginId: null,
            effectiveHandler: "none",
            extension: ".pdf",
            isBinary: true,
        },
        {
            availablePlugins: [],
            configuredHandler: null,
            defaultPluginId: null,
            effectiveHandler: "none",
            extension: ".png",
            isBinary: true,
        },
    ];
    renderFileHandlingOverview(fileHandlingContainer, baseEntries, {
        onSearchChange(query) {
            fileQuery = query;
        },
        onSelectHandler() {},
        searchQuery: fileQuery,
    });

    const fileSearchInput = fileHandlingContainer.querySelector('[data-action="search-file-handlers"]');
    fileSearchInput.focus();
    fileSearchInput.value = "pd";
    fileSearchInput.setSelectionRange(2, 2);
    fileSearchInput.dispatchEvent({ type: "input" });
    assert.equal(doc.activeElement, fileSearchInput);

    renderFileHandlingOverview(
        fileHandlingContainer,
        [
            ...baseEntries,
            {
                availablePlugins: [],
                configuredHandler: null,
                defaultPluginId: null,
                effectiveHandler: "external",
                extension: ".pdfa",
                isBinary: true,
            },
        ],
        {
            onSearchChange(query) {
                fileQuery = query;
            },
            onSelectHandler() {},
            searchQuery: fileQuery,
        }
    );

    const fileSearchAfter = fileHandlingContainer.querySelector('[data-action="search-file-handlers"]');
    assert.equal(
        fileSearchAfter === fileSearchInput,
        true,
        "background re-render must reuse file handling search input element"
    );
    assert.equal(
        doc.activeElement === fileSearchInput,
        true,
        "background re-render must preserve file handling search focus"
    );
    assert.equal(fileSearchAfter.selectionStart, 2);
    assert.equal(fileSearchAfter.selectionEnd, 2);
    assert.deepEqual(
        fileHandlingContainer.querySelectorAll(".file-handling-row").map((row) => row.getAttribute("data-extension")),
        [".pdf", ".pdfa"]
    );
});

test("plugins overview separates auditability from technical isolation and labels external JS UI plugins honestly", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");

    const plugins = [
        {
            active: true,
            codeAuditability: "inspectable_script",
            description: "Built-in core workspace",
            enabled: true,
            executionModel: "core_integrated",
            id: "app-base",
            isolationLevel: "none",
            name: "Base workspace",
            origin: "core",
            permissions: ["settings:read"],
            required: true,
            riskCategory: "inspectable_script",
            riskLabel: "Medium",
            riskLevel: "medium",
            status: "active",
            trustRequirement: "built_in_trusted",
            ui: { entry: "ui/app-docs.js", styles: null, tagName: null },
            uiSlots: [{ id: "workspace", region: "viewport", title: "Workspace" }],
            version: "0.1.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
        {
            active: true,
            codeAuditability: "declarative_data",
            description: "Declarative schema pack",
            enabled: true,
            executionModel: "declarative_only",
            id: "ext-schema",
            isolationLevel: "data_model_only",
            name: "Declarative schema",
            origin: "external",
            permissions: [],
            required: false,
            riskCategory: "declarative_only",
            riskLabel: "Low",
            riskLevel: "low",
            rulesets: [{ path: "rulesets/schema.nom" }],
            status: "active",
            trustRequirement: "minimal_data_only",
            ui: null,
            uiSlots: [],
            version: "0.1.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
        {
            active: true,
            codeAuditability: "inspectable_script",
            description: "External JavaScript UI view",
            enabled: true,
            executionModel: "isolated_iframe_context",
            id: "ext-js-ui",
            isolationLevel: "iframe_sandbox",
            name: "External JS UI",
            origin: "external",
            permissions: ["settings:read"],
            required: false,
            riskCategory: "isolated_ui_context",
            riskLabel: "Medium (Sandboxed UI)",
            riskLevel: "medium",
            status: "active",
            trustRequirement: "explicit_user_trust",
            ui: { entry: "ui/view.js", styles: null, tagName: null },
            uiSlots: [{ id: "panel", region: "right_panel", title: "Panel" }],
            version: "0.1.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
        {
            active: false,
            codeAuditability: "opaque_binary",
            description: "External WASM processor",
            enabled: true,
            executionModel: "wasm_sandbox",
            id: "ext-wasm",
            isolationLevel: "wasm_sandbox",
            name: "External WASM",
            origin: "external",
            permissions: ["wasm:execute"],
            required: false,
            riskCategory: "opaque_wasm",
            riskLabel: "High (WASM)",
            riskLevel: "high",
            status: "pending_wasm_approval",
            trustRequirement: "explicit_wasm_opt_in",
            ui: null,
            uiSlots: [],
            version: "0.1.0",
            wasmApproved: false,
            wasmDeclared: true,
            wasmEnabled: false,
            wasmMode: "required",
        },
        {
            active: true,
            codeAuditability: "mixed_script_and_opaque_wasm",
            description: "External UI plus WASM",
            enabled: true,
            executionModel: "isolated_iframe_context",
            id: "ext-ui-wasm",
            isolationLevel: "iframe_sandbox",
            name: "External UI + WASM",
            origin: "external",
            permissions: ["wasm:execute"],
            required: false,
            riskCategory: "isolated_ui_and_opaque_wasm",
            riskLabel: "High (Sandboxed UI + WASM)",
            riskLevel: "high",
            status: "pending_wasm_approval",
            trustRequirement: "explicit_user_trust",
            ui: { entry: "ui/hybrid.js", styles: null, tagName: null },
            uiSlots: [],
            version: "0.1.0",
            wasmApproved: false,
            wasmDeclared: true,
            wasmEnabled: false,
            wasmMode: "optional",
        },
    ];

    renderPluginsOverview(container, plugins, {
        allowExternalPlugins: true,
        expandedPluginIds: new Set(plugins.map((entry) => entry.id)),
        globalWasmEnabled: true,
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
    });

    const jsUiCard = container.querySelector('[data-plugin-id="ext-js-ui"]');
    assert.equal(
        jsUiCard.querySelector('[data-role="isolation-hint"]') !== null,
        true,
        "external JS UI summary must show sandboxed iframe badge"
    );
    assert.equal(
        jsUiCard.querySelector('[data-role="isolation-badge"]') === null,
        true,
        "expanded external JS UI details must not duplicate the summary Sandboxed iframe badge"
    );
    assert.ok(jsUiCard.textContent.includes("Sandboxed iframe"));
    assert.ok(jsUiCard.textContent.includes("Medium (Sandboxed UI)"));
    assert.ok(jsUiCard.textContent.includes("Isolated iframe context"));
    assert.ok(jsUiCard.textContent.includes("Medium (Sandboxed iframe + RPC)"));
    assert.ok(jsUiCard.textContent.includes("Plain-text script"));
    const jsUiNotice = jsUiCard.querySelector('[data-role="plugin-trust-notice"]');
    assert.ok(jsUiNotice.textContent.includes("sandboxed iframe"));
    assert.ok(jsUiNotice.textContent.includes("plugin-bridge/1"));
    assert.ok(jsUiNotice.textContent.includes("misuse of granted"));
    assert.ok(jsUiNotice.textContent.includes("UI spoofing"));

    const wasmCard = container.querySelector('[data-plugin-id="ext-wasm"]');
    assert.equal(wasmCard.querySelector('[data-role="isolation-hint"]'), null);
    assert.equal(
        wasmCard.querySelector('[data-role="isolation-badge"]')?.textContent,
        "Isolation: WASM sandbox"
    );
    assert.ok(wasmCard.textContent.includes("High (WASM sandbox)"));
    assert.ok(wasmCard.textContent.includes("Opaque WASM binary"));
    assert.ok(wasmCard.querySelector('[data-role="plugin-trust-notice"]').textContent.includes("isolated WASM sandbox"));

    const declCard = container.querySelector('[data-plugin-id="ext-schema"]');
    assert.equal(declCard.querySelector('[data-role="isolation-hint"]'), null);
    assert.equal(
        declCard.querySelector('[data-role="isolation-badge"]')?.textContent,
        "Isolation: Data only"
    );
    assert.ok(declCard.textContent.includes("Declarative only"));
    assert.ok(declCard.textContent.includes("Data model (No executable code)"));
    assert.ok(declCard.querySelector('[data-role="plugin-trust-notice"]').textContent.includes("No executable script or binary code runs"));

    const hybridCard = container.querySelector('[data-plugin-id="ext-ui-wasm"]');
    assert.equal(
        hybridCard.querySelector('[data-role="isolation-hint"]') !== null,
        true,
        "hybrid JS UI + WASM must show sandboxed iframe badge in summary"
    );
    assert.equal(
        hybridCard.querySelector('[data-role="isolation-badge"]') === null,
        true,
        "hybrid JS UI + WASM must not duplicate Sandboxed iframe badge in expanded details"
    );
    assert.ok(hybridCard.textContent.includes("High (Sandboxed UI + WASM)"));
    assert.ok(hybridCard.textContent.includes("Plain-text UI + opaque WASM"));
    assert.ok(hybridCard.querySelector('[data-role="plugin-trust-notice"]').textContent.includes("sandboxed iframe"));
    assert.ok(hybridCard.querySelector('[data-role="plugin-trust-notice"]').textContent.includes("isolated WASM sandbox"));

    const coreCard = container.querySelector('[data-plugin-id="app-base"]');
    assert.equal(coreCard.querySelector('[data-role="isolation-hint"]'), null);
    assert.equal(
        coreCard.querySelectorAll(".plugin-badge-required").length,
        1,
        "required core plugin must render Required badge only once across summary and expanded details"
    );
    assert.ok(coreCard.textContent.includes("Core integrated"));
    assert.ok(coreCard.textContent.includes("None (Built-in core)"));
});

test("plugins and file handling views deduplicate DEV/Required/Sandboxed iframe badges, render consistent scope badges, and adopt stratomicon-ui", () => {
    const doc = createMockDocument();
    const pluginsContainer = doc.createElement("div");
    doc.body.appendChild(pluginsContainer);

    const devExternalPlugin = {
        active: true,
        description: "Dev sandboxed plugin",
        devMode: true,
        devTrustActive: true,
        enabled: true,
        executionModel: "isolated_iframe_context",
        id: "ext-dev-ui",
        isolationLevel: "iframe_sandbox",
        name: "Dev UI",
        origin: "external",
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/index.js", styles: null, tagName: null },
        uiSlots: [{ id: "main", region: "window", title: "Main" }],
        version: "0.1.0",
        wasmMode: "none",
    };

    renderPluginsOverview(pluginsContainer, [devExternalPlugin], {
        allowExternalPlugins: true,
        expandedPluginIds: new Set(["ext-dev-ui"]),
        globalWasmEnabled: true,
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
    });

    // Policy rows render consistent device scope badges and stratomicon-ui cards/toggles.
    const policyBadges = pluginsContainer.querySelectorAll(".plugins-policy-list .settings-scope-badge");
    assert.equal(policyBadges.length, 2, "both plugin policy rows must render device scope badges");
    for (const badge of policyBadges) {
        assert.equal(badge.getAttribute("data-settings-scope-badge"), "device");
        assert.equal(badge.textContent, "This device");
    }
    assert.equal(
        pluginsContainer.querySelector(".plugins-policy-list")?.classList.contains("skit-card"),
        true
    );
    assert.equal(
        pluginsContainer.querySelector(".plugins-panel")?.classList.contains("skit-card"),
        true
    );
    assert.equal(
        pluginsContainer.querySelector('[data-action="toggle-allow-external"]')?.classList.contains("skit-toggle"),
        true
    );

    // Expanded dev external UI card renders DEV and Sandboxed iframe once (zero duplicate badges).
    const devCard = pluginsContainer.querySelector('[data-plugin-id="ext-dev-ui"]');
    assert.equal(devCard !== null, true);
    assert.equal(
        devCard.querySelectorAll('[data-role="plugin-dev-badge"]').length,
        1,
        "DEV badge must not duplicate between summary and expanded details"
    );
    assert.equal(
        devCard.querySelectorAll('[data-role="isolation-hint"]').length,
        1,
        "Sandboxed iframe badge must appear once in summary"
    );
    assert.equal(
        devCard.querySelectorAll('[data-role="isolation-badge"]').length,
        0,
        "Isolation: Sandboxed iframe must not duplicate summary Sandboxed iframe badge"
    );

    // File handling renders consistent device scope badges on Link handling and Vault file extensions.
    const filesContainer = doc.createElement("div");
    doc.body.appendChild(filesContainer);
    renderFileHandlingOverview(filesContainer, [], {
        linkHandlers: [
            {
                availablePlugins: [],
                configuredHandler: null,
                defaultPluginId: null,
                effectiveHandler: "external",
                target: "url",
            },
        ],
    });
    const linkScopeBadge = filesContainer.querySelector(
        '[data-section="link-handling"] .settings-scope-badge'
    );
    const fileExtScopeBadge = filesContainer.querySelector(
        '[data-section="file-handling"] .settings-scope-badge'
    );
    assert.equal(linkScopeBadge?.getAttribute("data-settings-scope-badge"), "device");
    assert.equal(fileExtScopeBadge?.getAttribute("data-settings-scope-badge"), "device");
    assert.equal(
        filesContainer.querySelector('[data-section="file-handling"] .file-handling-panel')?.classList.contains("skit-card"),
        true
    );
    assert.equal(
        filesContainer.querySelector('[data-section="file-handling"] .skit-empty-state-compact') !== null,
        true
    );
});

test("mountPluginHostView preserves foreign container children on dispose/stale failure, avoids double disconnect, and preserves live shared runtimes", async () => {
    disposeAllLazyPluginRuntimes();
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const foreignSibling = doc.createElement("div");
    foreignSibling.textContent = "Replacement content";

    const originalRemoveChild = container.removeChild.bind(container);
    container.removeChild = (child) => {
        const wasConnected = child.isConnected;
        const removed = originalRemoveChild(child);
        if (wasConnected && typeof child.disconnectedCallback === "function") {
            child.disconnectedCallback();
        }
        return removed;
    };

    let disconnectCalls = 0;
    let runtimeDisposeCalls = 0;
    const CustomViewer = class extends container.constructor {
        setPluginContext() {}

        disconnectedCallback() {
            disconnectCalls += 1;
        }
    };
    doc.registerCustomElement("native-file-viewer", CustomViewer);

    const sharedModule = {
        disposePluginRuntime() {
            runtimeDisposeCalls += 1;
        },
    };
    const transport = {
        kind: "tauri",
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };
    const openedFile = {
        fileName: "doc.pdf",
        handler: { extensions: [".pdf"], mimeTypes: ["application/pdf"], mode: "view", priority: 100 },
        hasWasm: false,
        kind: "plugin_handled",
        pluginId: "native-pdf",
        relativePath: "doc.pdf",
        sizeBytes: 128,
        uiEntry: "ui/pdf.js",
        uiStyles: "ui/pdf.css",
        uiTagName: "native-file-viewer",
        wasmEnabled: false,
    };
    const corePlugin = {
        active: true,
        enabled: true,
        fileHandlers: [openedFile.handler],
        id: "native-pdf",
        origin: "core",
        permissions: ["file:read"],
    };
    const globalObject = {
        HTMLElement: container.constructor,
        customElements: doc.customElements,
    };

    const liveHandle = await mountPluginHostView(container, openedFile, {
        globalObject,
        importModule: async () => sharedModule,
        plugin: corePlugin,
        transport,
    });

    // Stale mount in second container must NOT dispose shared live runtime and must NOT wipe foreign sibling.
    let resolveStaleImport;
    let staleEpochCurrent = true;
    const container2 = doc.createElement("div");
    const staleMountPromise = mountPluginHostView(container2, openedFile, {
        globalObject,
        importModule: () =>
            new Promise((resolve) => {
                resolveStaleImport = resolve;
            }),
        isCurrentEpoch: () => staleEpochCurrent,
        plugin: corePlugin,
        transport,
    });
    staleEpochCurrent = false;
    container2.replaceChildren(foreignSibling);
    resolveStaleImport(sharedModule);
    const staleHandle = await staleMountPromise;
    assert.equal(runtimeDisposeCalls, 0, "stale file view mount must not dispose live shared runtime");
    staleHandle.dispose();
    assert.equal(
        container2.childNodes[0],
        foreignSibling,
        "disposing a stale file view handle must not wipe replacement container content"
    );

    // Replace container content before liveHandle.dispose() -> must preserve foreign content and avoid double disconnect.
    liveHandle.dispose();
    assert.equal(
        disconnectCalls,
        1,
        "natively connected file viewer Custom Element must only disconnect once"
    );

    // Mount again, replace container with foreign child, then dispose -> foreign child survives.
    const handle3 = await mountPluginHostView(container, openedFile, {
        globalObject,
        importModule: async () => sharedModule,
        plugin: corePlugin,
        transport,
    });
    container.replaceChildren(foreignSibling);
    handle3.dispose();
    assert.equal(
        container.childNodes[0],
        foreignSibling,
        "dispose() must only remove its own activeElement when still a child of container"
    );

    disposeAllLazyPluginRuntimes();
});

test("renderBinaryUnsupportedView and renderRawTextFileView null-guard missing callbacks without throwing", () => {
    const doc = createMockDocument();
    const binaryContainer = doc.createElement("div");
    renderBinaryUnsupportedView(
        binaryContainer,
        {
            detectedType: "Binary data",
            fileName: "blob.bin",
            relativePath: "blob.bin",
            sizeBytes: 32,
        },
        null
    );
    assert.doesNotThrow(() => {
        binaryContainer.querySelector('[data-action="open-externally"]').click();
    });

    const rawContainer = doc.createElement("div");
    const editor = renderRawTextFileView(
        rawContainer,
        {
            content: "hello",
            fileName: "note.txt",
            relativePath: "note.txt",
            sizeBytes: 5,
        },
        undefined
    );
    assert.doesNotThrow(() => {
        rawContainer.querySelector("button").click();
        editor.textarea.value = "world";
        editor.textarea.dispatchEvent({ type: "input" });
        editor.textarea.dispatchEvent({ type: "blur" });
    });
});

test("StratomiconPdfViewer restores trimmed preview on visibilitychange, cleans up listeners, and keeps Open externally working while trimmed", async () => {
    const doc = createMockDocument();
    doc.registerCustomElement("stratomicon-pdf-viewer", StratomiconPdfViewer);
    doc.visibilityState = "visible";

    const originalCreateObjectURL = globalThis.URL?.createObjectURL;
    const originalRevokeObjectURL = globalThis.URL?.revokeObjectURL;
    const createdBlobUrls = [];
    const revokedBlobUrls = [];
    let blobSequence = 0;
    let readCount = 0;
    let openExternalShouldReject = true;

    globalThis.URL.createObjectURL = () => {
        blobSequence += 1;
        const url = `blob:stratomicon-pdf-restore-${blobSequence}`;
        createdBlobUrls.push(url);
        return url;
    };
    globalThis.URL.revokeObjectURL = (url) => {
        revokedBlobUrls.push(url);
    };

    try {
        const viewer = doc.createElement("stratomicon-pdf-viewer");
        doc.body.appendChild(viewer);
        viewer.setPluginContext({
            file: { fileName: "manual.pdf", relativePath: "docs/manual.pdf", sizeBytes: 256 },
            hasWasm: false,
            pluginId: "pdf",
            transport: {
                call(command) {
                    if (command === "read_vault_file_base64") {
                        readCount += 1;
                        return Promise.resolve({
                            bytesBase64: Buffer.from("%PDF-1.7\n").toString("base64"),
                        });
                    }
                    if (command === "open_file_externally") {
                        return openExternalShouldReject
                            ? Promise.reject(new Error("Opener failed while trimmed"))
                            : Promise.resolve(null);
                    }
                    return Promise.resolve(null);
                },
            },
            wasmEnabled: false,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(readCount, 1);
        assert.equal(viewer.querySelector("iframe")?.getAttribute("src"), "blob:stratomicon-pdf-restore-1");
        assert.equal(doc.listenerCount(), 0, "untrimmed viewer must not hold visibilitychange listener");

        // Trim while hidden -> blanks iframe, revokes Blob URL, and registers visibilitychange restore listener.
        doc.visibilityState = "hidden";
        trimPdfPluginMemory();
        assert.equal(viewer.querySelector("iframe"), null, "trim must detach blanked iframe from viewport");
        assert.deepEqual(revokedBlobUrls, ["blob:stratomicon-pdf-restore-1"]);
        assert.equal(doc.listenerCount(), 1, "trimmed viewer must attach visibilitychange restore listener");

        // Clicking Open externally while trimmed still reports error inline despite incremented generation.
        viewer.querySelector('[data-action="open-externally"]').click();
        await new Promise((resolve) => setTimeout(resolve, 0));
        const alertBanner = viewer.querySelector('[role="alert"]');
        assert.equal(alertBanner?.hidden, false, "Open externally error must display even after trim");
        assert.ok(alertBanner?.textContent.includes("Opener failed while trimmed"));

        // Returning to visible automatically re-renders the PDF iframe and detaches the visibilitychange listener.
        doc.visibilityState = "visible";
        doc.dispatchEvent({ type: "visibilitychange" });
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(readCount, 2, "becoming visible must re-fetch and restore trimmed PDF preview");
        assert.equal(
            viewer.querySelector("iframe")?.getAttribute("src"),
            "blob:stratomicon-pdf-restore-2",
            "restored PDF iframe must load a fresh Blob URL"
        );
        assert.equal(
            doc.listenerCount(),
            0,
            "visibilitychange listener must be removed once no trimmed viewers remain"
        );

        // Disposing while trimmed removes the visibilitychange listener without leaking.
        doc.visibilityState = "hidden";
        trimPdfPluginMemory();
        assert.equal(doc.listenerCount(), 1);
        viewer.disconnectedCallback();
        assert.equal(doc.listenerCount(), 0, "disposing trimmed viewer must clean up visibilitychange listener");
    } finally {
        disposePdfPluginRuntime();
        globalThis.URL.createObjectURL = originalCreateObjectURL;
        globalThis.URL.revokeObjectURL = originalRevokeObjectURL;
    }
});

test("renderFileHandlingOverview renders External links and local paths above extensions and dispatches link handler changes", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const linkChanges = [];

    const linkHandlers = [
        {
            availablePlugins: [
                {
                    handlerId: "plugin:web-viewer",
                    origin: "external",
                    pluginId: "web-viewer",
                    pluginName: "Web viewer",
                    windowSlot: "browser",
                },
            ],
            configuredHandler: null,
            defaultPluginId: null,
            effectiveHandler: "external",
            target: "url",
        },
        {
            availablePlugins: [],
            configuredHandler: "none",
            defaultPluginId: null,
            effectiveHandler: "none",
            target: "local_path",
        },
    ];
    const fileHandlers = [
        {
            availablePlugins: [
                {
                    handlerId: "plugin:app-pdf",
                    origin: "core",
                    pluginId: "app-pdf",
                    pluginName: "PDF viewer",
                },
            ],
            configuredHandler: null,
            defaultPluginId: "app-pdf",
            effectiveHandler: "plugin:app-pdf",
            extension: ".pdf",
            isBinary: true,
        },
    ];

    renderFileHandlingOverview(container, fileHandlers, {
        linkHandlers,
        onSearchChange() {},
        onSelectHandler() {},
        onSelectLinkHandler(targetKind, selection) {
            linkChanges.push({ selection, targetKind });
        },
        searchQuery: "nonexistent-ext",
    });

    const linkSection = container.querySelector(".link-handling-section");
    assert.ok(linkSection, "External links and local paths section must render");
    assert.equal(container.children[0], linkSection, "Link handling section must render above vault extensions");

    const linkRows = container.querySelectorAll(".link-handling-row");
    assert.equal(linkRows.length, 2, "Link rows must remain visible regardless of extension search filter");
    assert.equal(container.querySelectorAll(".file-handling-row").length, 0);

    const urlSelect = container.querySelector('[data-action="select-link-handler"][data-target="url"]');
    const localSelect = container.querySelector('[data-action="select-link-handler"][data-target="local_path"]');
    assert.ok(urlSelect);
    assert.ok(localSelect);
    assert.equal(urlSelect.value, "external");
    assert.equal(localSelect.value, "none");

    urlSelect.value = "plugin:web-viewer";
    urlSelect.dispatchEvent({ bubbles: true, target: urlSelect, type: "change" });
    localSelect.value = "external";
    localSelect.dispatchEvent({ bubbles: true, target: localSelect, type: "change" });
    assert.deepEqual(linkChanges, [
        { selection: "plugin:web-viewer", targetKind: "url" },
        { selection: "external", targetKind: "local_path" },
    ]);
});

test("renderPluginsOverview displays external plugin load errors safely and preserves search focus on updates", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const hostileCandidate = "<img src=x onerror=alert(1)>-0.19.0.nomp";
    const plugins = [
        {
            active: true,
            description: "Valid plugin",
            enabled: true,
            id: "stratomicon-files",
            name: "Files",
            origin: "external",
            required: false,
            riskLevel: "medium",
            status: "active",
            uiSlots: [],
            wasmMode: "none",
        },
    ];

    renderPluginsOverview(container, plugins, {
        allowExternalPlugins: true,
        externalPluginErrors: [
            {
                candidateName: hostileCandidate,
                errorCode: "unsupported_plugin_spec",
                pluginId: "legacy-files",
                reason: `External plugin package '${hostileCandidate}' failed to load: Plugin manifest must declare supported plugin_spec 0.5.0. (found '0.4.0', line 4)`,
                version: "0.19.0",
            },
        ],
        externalPluginsPath: "/tmp/vault/.stratomicon/plugins",
        globalWasmEnabled: true,
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
    });

    const errorPanel = container.querySelector('[data-role="external-plugin-load-errors"]');
    assert.ok(errorPanel, "load errors panel must exist");
    assert.equal(errorPanel.hidden, false, "load errors panel must be visible when errors exist");
    assert.equal(
        errorPanel.querySelector(".plugins-load-errors-title")?.textContent,
        "1 external plugin package failed to load"
    );
    assert.equal(
        errorPanel.querySelector(".plugins-load-error-candidate")?.textContent,
        hostileCandidate
    );
    assert.equal(
        errorPanel.querySelector(".plugins-load-error-meta")?.textContent,
        "legacy-files 0.19.0"
    );
    assert.equal(
        errorPanel.querySelectorAll("img").length,
        0,
        "hostile candidate text must never parse as HTML"
    );

    const searchInput = container.querySelector('[data-action="search-plugins"]');
    searchInput.focus();
    renderPluginsOverview(container, plugins, {
        allowExternalPlugins: true,
        externalPluginErrors: [],
        externalPluginsPath: "/tmp/vault/.stratomicon/plugins",
        globalWasmEnabled: true,
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
    });
    assert.equal(
        doc.activeElement === searchInput,
        true,
        "clearing external plugin load errors must preserve search input focus"
    );
    assert.equal(errorPanel.hidden, true, "load errors panel must hide when cleared");
});

test("plugins and file handling adopt createSearchInput and plugins_card adopts createKeyValueList while preserving hooks", () => {
    const doc = createMockDocument();
    const pluginsContainer = doc.createElement("div");
    const fileContainer = doc.createElement("div");
    doc.body.append(pluginsContainer, fileContainer);

    let lastPluginQuery = null;
    const expandedIds = new Set(["app-docs"]);
    renderPluginsOverview(
        pluginsContainer,
        [
            {
                active: true,
                description: "Document editor",
                enabled: true,
                id: "app-docs",
                name: "Docs",
                origin: "core",
                permissions: ["file:read", "file:write"],
                required: true,
                status: "active",
                version: "0.20.0",
                wasmMode: "none",
            },
            {
                active: true,
                description: "Graph explorer",
                enabled: true,
                id: "app-graph",
                name: "Graph",
                origin: "core",
                permissions: ["file:read"],
                required: false,
                status: "active",
                version: "0.10.0",
                wasmMode: "none",
            },
        ],
        {
            expandedPluginIds: expandedIds,
            globalWasmEnabled: true,
            onSearchChange: (q) => {
                lastPluginQuery = q;
            },
            onToggleExternalApproval() {},
            onToggleGlobalWasm() {},
        }
    );

    const pluginSearchWrapper = pluginsContainer.querySelector(".skit-search-input");
    const pluginSearchInput = pluginsContainer.querySelector('[data-action="search-plugins"]');
    const pluginClearButton = pluginsContainer.querySelector(".skit-search-input-clear");
    assert.equal(
        pluginSearchWrapper !== null && pluginSearchInput !== null && pluginClearButton !== null,
        true,
        "renderPluginsOverview must adopt createSearchInput while preserving data-action hook"
    );
    assert.equal(pluginClearButton.hidden, true);
    pluginSearchInput.value = "graph";
    pluginSearchInput.dispatchEvent({ type: "input" });
    assert.equal(lastPluginQuery, "graph");
    assert.equal(pluginClearButton.hidden, false);
    assert.equal(pluginsContainer.querySelectorAll(".plugin-row-card").length, 1);
    pluginClearButton.click();
    assert.equal(lastPluginQuery, "");
    assert.equal(pluginsContainer.querySelectorAll(".plugin-row-card").length, 2);

    const detailGrid = pluginsContainer.querySelector("dl.skit-kv-list.plugin-detail-grid");
    assert.equal(
        detailGrid !== null,
        true,
        "plugins_card must render expanded metadata via createKeyValueList"
    );
    assert.equal(detailGrid.querySelectorAll(".skit-kv-term").length >= 5, true);
    assert.equal(detailGrid.textContent.includes("app-docs (v0.20.0)"), true);

    let lastFileQuery = null;
    renderFileHandlingOverview(
        fileContainer,
        [
            { availablePlugins: [], effectiveHandler: "none", extension: ".pdf" },
            { availablePlugins: [], effectiveHandler: "none", extension: ".png" },
        ],
        {
            onSearchChange: (q) => {
                lastFileQuery = q;
            },
        }
    );
    const fileSearchWrapper = fileContainer.querySelector(".skit-search-input");
    const fileSearchInput = fileContainer.querySelector('[data-action="search-file-handlers"]');
    const fileClearButton = fileContainer.querySelector(".skit-search-input-clear");
    assert.equal(
        fileSearchWrapper !== null && fileSearchInput !== null && fileClearButton !== null,
        true,
        "renderFileHandlingOverview must adopt createSearchInput while preserving data-action hook"
    );
    fileSearchInput.value = "pdf";
    fileSearchInput.dispatchEvent({ type: "input" });
    assert.equal(lastFileQuery, "pdf");
    assert.equal(fileContainer.querySelectorAll(".file-handling-row").length, 1);
    fileClearButton.click();
    assert.equal(lastFileQuery, "");
    assert.equal(fileContainer.querySelectorAll(".file-handling-row").length, 2);
});
