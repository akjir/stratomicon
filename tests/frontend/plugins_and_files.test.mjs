// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { renderFileHandlingOverview } from "../../frontend/file_handling_view.js";
import {
    extractVaultFolderPath,
    mountPluginHostView,
    renderBinaryUnsupportedView,
    renderRawTextFileView,
} from "../../frontend/file_views.js";
import { renderPluginsOverview } from "../../frontend/plugins_view.js";
import { buildVaultFileTree, createTabWorkspace, openVaultFileInWorkspace } from "../../plugins/core/app-base/ui/workspace_model.js";
import { StratomiconPdfViewer } from "../../plugins/core/pdf/ui/pdf-viewer.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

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

    const importedUrls = [];
    const activeHost = await mountPluginHostView(
        container,
        {
            fileName: "spec.pdf",
            handler: { extensions: [".pdf"], mimeTypes: ["application/pdf"], mode: "view", priority: 100 },
            hasWasm: true,
            kind: "plugin_handled",
            pluginId: "pdf",
            relativePath: "docs/spec.pdf",
            sizeBytes: 512,
            uiEntry: "ui/pdf-viewer.js",
            uiStyles: "ui/pdf-viewer.css",
            uiTagName: "stratomicon-pdf-viewer",
            wasmEnabled: true,
        },
        {
            async importModule(url) {
                importedUrls.push(url);
            },
            onOpenExternally() {},
            transport,
        }
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(importedUrls, ["stratomicon-plugin://localhost/plugins/pdf/ui/pdf-viewer.js"]);
    assert.equal(doc.head.childNodes.length, 1, "plugin stylesheet must mount into head");
    assert.ok(container.querySelector("iframe"), "PDF viewer must mount iframe preview");
    assert.ok(container.textContent.includes("PDF 1.7"), "WASM metadata version must render");
    assert.ok(container.textContent.includes("3 pages (est.)"), "WASM page estimate must render");
    assert.equal(calls[0].command, "invoke_plugin_command");

    container.querySelector(".pdf-viewer-open-external").click();
    assert.equal(calls[1].command, "open_file_externally");
    assert.equal(calls[1].args.relativePath, "docs/spec.pdf");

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
            pluginId: "pdf",
            relativePath: "docs/spec.pdf",
            sizeBytes: 512,
            uiEntry: "ui/pdf-viewer.js",
            uiStyles: null,
            uiTagName: "stratomicon-pdf-viewer",
            wasmEnabled: false,
        },
        {
            async importModule() {},
            onOpenExternally() {},
            transport,
        }
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls.length, 0, "disabled WASM must not invoke WASM commands");
    assert.ok(container.querySelector("iframe"), "PDF preview must continue working without WASM");
    assert.ok(container.textContent.includes("graceful degradation"));
    degradedHost.dispose();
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
            permissions: ["config:read", "log:manage", "log:read"],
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
            permissions: ["config:read", "file:read", "file:write"],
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

    const workspace = createTabWorkspace();
    const opened = openVaultFileInWorkspace(workspace, "docs/manual.pdf");
    assert.equal(opened.opened, true);
    assert.equal(opened.tab.vaultFilePath, "docs/manual.pdf");
    assert.equal(opened.tab.entityId, null);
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
            if (command === "plugin_get_config") {
                return "dark";
            }
            return { default_zoom: 125 };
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
            transport,
        }
    );

    assert.ok(capturedContext?.config, "pluginContext must expose config interface");
    const theme = await capturedContext.config.get({ kind: "module", name: "global" }, "theme");
    assert.equal(theme, "dark");
    const updated = await capturedContext.config.setOption("default_zoom", 125);
    assert.deepEqual(updated, { default_zoom: 125 });

    assert.deepEqual(calls, [
        {
            args: {
                key: "theme",
                pluginId: "pdf",
                scope: { kind: "module", name: "global" },
            },
            command: "plugin_get_config",
        },
        {
            args: {
                key: "default_zoom",
                pluginId: "pdf",
                value: 125,
            },
            command: "plugin_set_config_option",
        },
    ]);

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
        permissions: ["config:read", "config:write"],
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
