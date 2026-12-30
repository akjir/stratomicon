// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for plugin enablement, teardown, external policy warning dialogs, and activation.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { mountPluginHostView } from "../../frontend/plugin-host/file_views.js";
import {
    disposeAllLazyPluginRuntimes,
    disposeExternalLazyPluginRuntimes,
    getTrackedLazyPluginIds,
} from "../../frontend/plugin-host/lazy_runtime.js";
import { mountNomPluginElement, resolveBlockHandler } from "../../frontend/plugin-host/nom_views.js";
import { createShellPluginManager } from "../../frontend/shell/plugins.js";
import {
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
    MockElement,
    waitForCondition,
} from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
    waitForSandboxCondition,
} from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("disabling Core pdf and UI plugins unloads active viewers, stylesheets, and shell slots cleanly while syncing config policy", async () => {
    const appBaseModule = await import("../../plugins/core/app-docs/ui/app-docs.js");
    const doc = createMockDocumentFromIndexHtml();
    const lifecycleLog = [];
    let pdfDisconnectedCount = 0;

    const originalCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tagName) => {
        const element = originalCreateElement(tagName);
        if (String(tagName).toLowerCase() === "stratomicon-pdf-viewer") {
            element.setPluginContext = (context) => {
                const label = doc.createElement("div");
                label.className = "mock-pdf-viewer";
                label.textContent = `PDF Preview: ${context.file.relativePath}`;
                element.replaceChildren(label);
            };
            element.disconnectedCallback = () => {
                pdfDisconnectedCount += 1;
            };
        }
        return element;
    };

    let allowExternalPlugins = false;
    let globalWasmEnabled = true;
    let pdfEnabled = true;
    let coreExtraEnabled = true;

    const buildPluginList = () => [
        {
            active: true,
            description: "Default workspace.",
            enabled: true,
            fileHandlers: [],
            globalReadDomains: ["core", "editor", "global", "history"],
            globalWriteDomains: ["editor", "history"],
            id: "app-docs",
            name: "Documents",
            origin: "core",
            permissions: ["settings:read", "settings:write", "file:read", "file:write"],
            required: true,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/app-docs.js", styles: "ui/app-docs.css", tagName: null },
            uiSlots: [
                {
                    capabilities: ["nom_entity_host", "vault_file_host"],
                    default: true,
                    icon: "documents",
                    id: "documents",
                    order: 10,
                    placement: "top",
                    region: "window",
                    title: "Documents",
                    windowMode: "multi",
                },
                { id: "editor", order: 20, region: "settings", title: "Editor" },
            ],
            version: "0.10.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
        {
            active: coreExtraEnabled,
            description: "Optional core sidebar gadget.",
            enabled: coreExtraEnabled,
            fileHandlers: [],
            id: "core-gadget",
            name: "Core gadget",
            origin: "core",
            permissions: [],
            required: false,
            riskLevel: "low",
            status: coreExtraEnabled ? "active" : "disabled",
            ui: { entry: "ui/gadget.js", styles: "ui/gadget.css", tagName: null },
            uiSlots: [{ id: "gadget-status", region: "top_bar", title: "Gadget" }],
            version: "0.1.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
        {
            active: allowExternalPlugins,
            description: "External vault widget.",
            enabled: true,
            fileHandlers: [],
            id: "ext-widget",
            name: "External widget",
            origin: "external",
            permissions: [],
            required: false,
            riskLevel: "medium",
            status: allowExternalPlugins ? "active" : "disabled_by_external_policy",
            ui: { entry: "ui/widget.js", styles: "ui/widget.css", tagName: null },
            uiSlots: [{ id: "widget-status", region: "top_bar", title: "Widget" }],
            version: "0.1.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
        {
            active: pdfEnabled,
            description: "Built-in PDF viewer.",
            enabled: pdfEnabled,
            fileHandlers: [{ extensions: [".pdf"], mimeTypes: ["application/pdf"], mode: "view", priority: 100 }],
            id: "pdf",
            name: "PDF viewer",
            origin: "core",
            permissions: ["file:read", "sync:rules", "wasm:execute"],
            required: false,
            riskLevel: "high",
            status: pdfEnabled ? (globalWasmEnabled ? "active" : "active_without_wasm") : "disabled",
            ui: {
                entry: "ui/pdf-viewer.js",
                styles: "ui/pdf-viewer.css",
                tagName: "stratomicon-pdf-viewer",
            },
            uiSlots: [],
            version: "0.1.0",
            wasmDeclared: true,
            wasmEnabled: pdfEnabled && globalWasmEnabled,
            wasmMode: "optional",
        },
    ];

    const pluginModules = new Map([
        ["mock-plugin://app-docs/ui/app-docs.js", appBaseModule],
        ["mock-plugin://pdf/ui/pdf-viewer.js", {}],
        [
            "mock-plugin://core-gadget/ui/gadget.js",
            {
                activate(context) {
                    lifecycleLog.push("activate:core-gadget");
                    const disposeSlot = context.shell.registerTopBarStatusItem({
                        id: "gadget-badge",
                        mount(container) {
                            container.textContent = "Gadget ON";
                        },
                    });
                    return {
                        dispose() {
                            lifecycleLog.push("dispose:core-gadget");
                            disposeSlot();
                        },
                    };
                },
            },
        ],
        [
            "mock-plugin://ext-widget/ui/widget.js",
            {
                activate(context) {
                    lifecycleLog.push("activate:ext-widget");
                    const disposeSlot = context.shell.registerTopBarStatusItem({
                        id: "widget-badge",
                        mount(container) {
                            container.textContent = "Widget ON";
                        },
                    });
                    return {
                        dispose() {
                            lifecycleLog.push("dispose:ext-widget");
                            disposeSlot();
                        },
                    };
                },
            },
        ],
    ]);

    const transport = createSkeletonTransport({
        async getSettings() {
            const globalEntries = {
                app: { window_frame: "custom", window_header_mode: "auto" },
                global: { theme: "dark" },
                plugins: {
                    allow_external: allowExternalPlugins,
                    wasm_enabled: globalWasmEnabled,
                },
            };
            return {
                device: { global: structuredClone(globalEntries), plugins: {} },
                devicePath: "/tmp/settings.json",
                effective: { global: structuredClone(globalEntries), plugins: {} },
                vaultLocal: { global: {}, plugins: {} },
                vaultLocalPath: "/tmp/vault-local/settings.json",
                vaultShared: { global: {}, plugins: {} },
                vaultSharedPath: "/tmp/demo-vault/.stratomicon/config.nom",
                vaultSharedWarning: null,
            };
        },
        async listDocuments() {
            return [];
        },
        async listFolders() {
            return [];
        },
        async listPlugins() {
            return buildPluginList();
        },
        async listVaultFiles() {
            return [
                {
                    documentId: null,
                    fileName: "manual.pdf",
                    isNom: false,
                    relativePath: "manual.pdf",
                    sizeBytes: 512,
                },
            ];
        },
        async openVault() {
            return {
                documents: [],
                files: [
                    {
                        documentId: null,
                        fileName: "manual.pdf",
                        isNom: false,
                        relativePath: "manual.pdf",
                        sizeBytes: 512,
                    },
                ],
                folders: [],
                stats: {
                    blockCount: 0,
                    brokenLinkCount: 0,
                    documentCount: 0,
                    linkCount: 0,
                    templateCount: 0,
                },
                vaultPath: "/tmp/demo-vault",
            };
        },
        async openVaultFile(relativePath) {
            if (relativePath === "manual.pdf" && pdfEnabled) {
                return {
                    fileName: "manual.pdf",
                    handler: { extensions: [".pdf"], mimeTypes: ["application/pdf"], mode: "view", priority: 100 },
                    hasWasm: true,
                    kind: "plugin_handled",
                    pluginId: "pdf",
                    relativePath: "manual.pdf",
                    sizeBytes: 512,
                    uiEntry: "ui/pdf-viewer.js",
                    uiStyles: "ui/pdf-viewer.css",
                    uiTagName: "stratomicon-pdf-viewer",
                    wasmEnabled: globalWasmEnabled,
                };
            }
            return {
                detectedType: "PDF document (.pdf)",
                fileName: "manual.pdf",
                kind: "binary_unsupported",
                relativePath,
                sizeBytes: 512,
            };
        },
        async setAllowExternalPlugins(allowed) {
            allowExternalPlugins = Boolean(allowed);
            return buildPluginList();
        },
        async setGlobalWasmEnabled(enabled) {
            globalWasmEnabled = Boolean(enabled);
            return buildPluginList();
        },
        async setPluginEnabled(pluginId, enabled) {
            if (pluginId === "pdf") {
                pdfEnabled = Boolean(enabled);
            } else if (pluginId === "core-gadget") {
                coreExtraEnabled = Boolean(enabled);
            }
            return buildPluginList().find((entry) => entry.id === pluginId);
        },
    });

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-widget": {
                activate(context) {
                    lifecycleLog.push("activate:ext-widget");
                    const disposeSlot = context.shell.registerTopBarStatusItem({
                        id: "widget-status",
                        mount(container) {
                            container.textContent = "Widget ON";
                        },
                    });
                    return {
                        dispose() {
                            lifecycleLog.push("dispose:ext-widget");
                            disposeSlot();
                        },
                    };
                },
            },
        },
    });

    const app = mountApp({
        documentObject: doc,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async (url) => pluginModules.get(url),
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // External widget must NOT activate on startup when allow_external is false.
        assert.deepEqual(lifecycleLog, ["activate:core-gadget"]);
        assert.ok(doc.head.querySelector('[data-plugin-style="core-gadget"]'));
        assert.equal(doc.head.querySelector('[data-plugin-style="ext-widget"]'), null);

        // Open manual.pdf in app-base -> PDF Web Component and pdf stylesheet mount.
        const pdfFileButton = doc.querySelector('[data-vault-file-path="manual.pdf"]');
        assert.ok(pdfFileButton, "manual.pdf must appear in file tree");
        pdfFileButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            doc.getElementById("tile-stage").querySelector("stratomicon-pdf-viewer"),
            "active PDF plugin must render stratomicon-pdf-viewer"
        );
        assert.ok(doc.head.querySelector('[data-plugin-style="pdf"]'));

        // Open Settings -> Plugins and verify top switches reflect config.nom defaults.
        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        doc.getElementById("settings-tab-plugins").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const pluginsContainer = doc.getElementById("plugins-list-container");
        const allowExternalToggle = pluginsContainer.querySelector('[data-action="toggle-allow-external"]');
        assert.equal(allowExternalToggle.getAttribute("aria-checked"), "false");

        // Disable Core pdf via toggle switch -> active PDF viewer disposes, stylesheet removed, BinaryUnsupported shown.
        const pdfToggle = pluginsContainer
            .querySelector('[data-plugin-id="pdf"]')
            .querySelector('[data-action="toggle-plugin-enabled"]');
        pdfToggle.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(pdfDisconnectedCount, 1, "disabling pdf must invoke disconnectedCallback");
        assert.equal(
            doc.head.querySelector('[data-plugin-style="pdf"]'),
            null,
            "disabling pdf must remove its stylesheet from document.head"
        );
        assert.equal(
            doc.getElementById("tile-stage").querySelector("stratomicon-pdf-viewer"),
            null,
            "disabled pdf viewer element must be unmounted"
        );
        assert.ok(
            doc.getElementById("tile-stage").textContent.includes("No plugin is installed for this binary file type."),
            "disabling pdf must fall back to BinaryUnsupported view"
        );

        // Re-enable Core pdf -> PDF viewer remounts cleanly.
        const pdfToggleAfter = pluginsContainer
            .querySelector('[data-plugin-id="pdf"]')
            .querySelector('[data-action="toggle-plugin-enabled"]');
        pdfToggleAfter.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            doc.getElementById("tile-stage").querySelector("stratomicon-pdf-viewer"),
            "re-enabling pdf must restore PDF viewer"
        );

        // Disable non-required Core UI plugin -> disposes cleanly and removes stylesheet + top-bar status item.
        const gadgetToggle = pluginsContainer
            .querySelector('[data-plugin-id="core-gadget"]')
            .querySelector('[data-action="toggle-plugin-enabled"]');
        gadgetToggle.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(lifecycleLog.includes("dispose:core-gadget"));
        assert.equal(doc.head.querySelector('[data-plugin-style="core-gadget"]'), null);
        assert.equal(doc.getElementById("topbar-status-slot").textContent.includes("Gadget ON"), false);

        // Toggle Allow external plugins ON -> warning modal gates activation; confirm -> ext-widget activates in sandboxed iframe; toggle OFF -> ext-widget disposes cleanly.
        pluginsContainer.querySelector('[data-action="toggle-allow-external"]').dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("external-plugins-warning-modal").hidden, false);
        doc.getElementById("external-plugins-warning-confirm").dispatchEvent({ type: "click" });
        await settleSandboxMessages(25);
        assert.ok(lifecycleLog.includes("activate:ext-widget"));
        assert.ok(
            doc.getElementById("topbar-status-slot").querySelector('iframe[sandbox="allow-scripts"]'),
            "external widget must mount inside sandboxed iframe"
        );
        assert.equal(
            doc.head.querySelector('[data-plugin-style="ext-widget"]'),
            null,
            "external widget stylesheet must never attach to host document.head"
        );

        pluginsContainer.querySelector('[data-action="toggle-allow-external"]').dispatchEvent({ type: "click" });
        await settleSandboxMessages(25);
        assert.equal(
            doc.getElementById("topbar-status-slot").querySelector('[data-plugin-id="ext-widget"]'),
            null,
            "disabling external plugins must tear down sandboxed iframe slot"
        );
        assert.equal(doc.head.querySelector('[data-plugin-style="ext-widget"]'), null);
    } finally {
        app.dispose();
        await settleSandboxMessages(20);
    }
});

test("Allow external plugins shows path, gates enablement behind security warning dialog, and activates mock-external plugin", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = {
        addEventListener() {},
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener() {},
    };
    const mockExternalModule = await import("../../plugins/examples/mock-external/ui/mock-external.js");

    let allowExternal = false;
    let mockExternalEnabled = true;
    const allowExternalCalls = [];
    const pluginConfigStore = new Map();
    const pluginLogCalls = [];

    const buildPluginsList = () => [
        {
            active: allowExternal && mockExternalEnabled,
            description: "Minimal external test plugin.",
            enabled: mockExternalEnabled,
            fileHandlers: [],
            id: "mock-external",
            name: "Mock external plugin",
            origin: "external",
            permissions: ["settings:read", "settings:write"],
            required: false,
            riskLabel: "Medium",
            riskLevel: "medium",
            status: !mockExternalEnabled
                ? "disabled"
                : allowExternal
                  ? "active"
                  : "disabled_by_external_policy",
            ui: { entry: "ui/mock-external.js", styles: "ui/mock-external.css", tagName: null },
            uiSlots: [
                {
                    id: "mock-external-settings",
                    order: 50,
                    region: "settings",
                    title: "Mock external",
                },
            ],
            version: "0.1.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
    ];

    const transport = {
        kind: "tauri",
        async getSettings() {
            const globalEntries = {
                app: { window_frame: "custom", window_header_mode: "auto" },
                global: { language: "en", theme: "dark" },
                plugins: { allow_external: allowExternal, wasm_enabled: true },
            };
            return {
                device: { global: structuredClone(globalEntries), plugins: {} },
                devicePath: "/tmp/settings.json",
                effective: { global: structuredClone(globalEntries), plugins: {} },
                vaultLocal: { global: {}, plugins: {} },
                vaultLocalPath: "/tmp/vault-local/settings.json",
                vaultShared: { global: {}, plugins: {} },
                vaultSharedPath: "/vault/test/.stratomicon/config.nom",
                vaultSharedWarning: null,
            };
        },
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                eventSeq: 1,
                externalPluginsPath: "/vault/test/.stratomicon/plugins",
                health: "ready",
                mode: "local_vault",
                vaultEpoch: 1,
                vaultPath: "/vault/test",
                vaultState: "open",
            };
        },
        async listFileHandlers() {
            return [];
        },
        async listPlugins() {
            return buildPluginsList();
        },
        async listVaults() {
            return { activeVaultId: "vlt-1", activeVaultPath: "/vault/test", vaults: [] };
        },
        async openVault() {
            return {
                documents: [],
                files: [],
                folders: [],
                stats: {
                    blockCount: 0,
                    brokenLinkCount: 0,
                    documentCount: 0,
                    linkCount: 0,
                    templateCount: 0,
                },
                vaultPath: "/vault/test",
            };
        },
        async pluginSettingsGet(request) {
            assert.equal(request.pluginId, "mock-external");
            assert.deepEqual(request.scope, { kind: "plugin", name: "mock-external" });
            const view = request.view ?? "effective";
            if (typeof request.key === "string" && request.key.length > 0) {
                return { entries: {}, value: pluginConfigStore.get(request.key) ?? null, view };
            }
            return { entries: Object.fromEntries(pluginConfigStore.entries()), value: null, view };
        },
        async pluginLogEvent(pluginId, level, event, fields, message) {
            pluginLogCalls.push({ event, fields, level, message, pluginId });
            return { recorded: true };
        },
        async pluginSettingsSet(request) {
            assert.equal(request.pluginId, "mock-external");
            pluginConfigStore.set(request.key, request.value);
            const entries = Object.fromEntries(pluginConfigStore.entries());
            return {
                bucket: request.bucket,
                bucketEntries: entries,
                effectiveEntries: entries,
                scope: request.scope,
            };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
        async setAllowExternalPlugins(nextAllowed) {
            allowExternal = Boolean(nextAllowed);
            allowExternalCalls.push(allowExternal);
            return buildPluginsList();
        },
        async setPluginEnabled(pluginId, enabled) {
            if (pluginId === "mock-external") {
                mockExternalEnabled = Boolean(enabled);
            }
            return buildPluginsList()[0];
        },
    };

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "mock-external": mockExternalModule,
        },
    });

    const app = mountApp({
        documentObject: doc,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        async importPluginModule(url) {
            throw new Error(`External plugin must never load via main-realm import(): ${url}`);
        },
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        doc.getElementById("settings-tab-plugins").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const pluginsPane = doc.getElementById("plugins-list-container");
        const pathNode = pluginsPane.querySelector('[data-role="external-plugins-path"]');
        assert.ok(pathNode, "Plugins view must display external plugins path");
        assert.equal(pathNode.textContent, "/vault/test/.stratomicon/plugins");

        const lockedCard = pluginsPane.querySelector('[data-plugin-id="mock-external"]');
        assert.ok(lockedCard, "mock-external must appear in Plugins overview at startup");
        assert.equal(
            lockedCard.querySelector('[data-action="toggle-plugin-enabled"]').disabled,
            true,
            "external plugin toggle must stay locked while Allow external plugins is off"
        );
        assert.equal(
            doc.getElementById("settings-plugin-nav-section").hidden,
            true,
            "locked external plugin must not mount Plugin options section"
        );

        const allowSwitch = pluginsPane.querySelector('[data-action="toggle-allow-external"]');
        allowSwitch.dispatchEvent({ type: "click" });
        const warningModal = doc.getElementById("external-plugins-warning-modal");
        assert.ok(warningModal, "warning modal must exist in shell DOM");
        assert.equal(warningModal.hidden, false, "warning modal must open before enabling external plugins");
        assert.equal(
            doc.getElementById("external-plugins-warning-path").textContent,
            "/vault/test/.stratomicon/plugins"
        );
        assert.deepEqual(allowExternalCalls, [], "enabling must wait for explicit confirmation");

        doc.dispatchEvent({ key: "Escape", preventDefault() {}, type: "keydown" });
        assert.equal(warningModal.hidden, true);
        assert.equal(doc.getElementById("settings-modal").hidden, false);
        assert.deepEqual(allowExternalCalls, []);

        pluginsPane.querySelector('[data-action="toggle-allow-external"]').dispatchEvent({ type: "click" });
        assert.equal(warningModal.hidden, false);
        doc.getElementById("external-plugins-warning-cancel").dispatchEvent({ type: "click" });
        assert.equal(warningModal.hidden, true);
        assert.deepEqual(allowExternalCalls, []);

        pluginsPane.querySelector('[data-action="toggle-allow-external"]').dispatchEvent({ type: "click" });
        doc.getElementById("external-plugins-warning-confirm").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(warningModal.hidden, true);
        assert.deepEqual(allowExternalCalls, [true]);

        const unlockedCard = pluginsPane.querySelector('[data-plugin-id="mock-external"]');
        assert.equal(
            unlockedCard.querySelector('[data-action="toggle-plugin-enabled"]').disabled,
            false,
            "confirming warning must unlock external plugin toggle"
        );
        assert.equal(
            doc.getElementById("settings-plugin-nav-section").hidden,
            false,
            "active mock-external plugin must appear under Plugin options"
        );

        const mockTab = doc
            .getElementById("settings-plugin-nav-list")
            .querySelector('[data-plugin-id="mock-external"]');
        assert.ok(mockTab, "Mock external tab must exist under Plugin options");
        mockTab.dispatchEvent({ type: "click" });
        await waitForSandboxCondition(() =>
            Boolean(
                harness.frames[0]?.frameDocument?.querySelector('[data-action="mock-external-ping"]')
            )
        );
        assert.ok(
            doc
                .getElementById("settings-plugin-panes")
                .querySelector('iframe[sandbox="allow-scripts"]'),
            "Mock external settings panel must mount inside sandboxed iframe"
        );
        const pingButton = harness.frames[0].frameDocument.querySelector(
            '[data-action="mock-external-ping"]'
        );
        assert.ok(pingButton, "Mock external settings panel must render ping button inside sandbox");
        pingButton.dispatchEvent({ type: "click" });
        await waitForSandboxCondition(
            () =>
                pluginConfigStore.get("ping_count") === 1 &&
                pluginLogCalls.some((entry) => entry.event === "mock_external.ping")
        );
        assert.equal(pluginConfigStore.get("ping_count"), 1);
        assert.ok(
            pluginLogCalls.some((entry) => entry.event === "mock_external.ping"),
            "Mock external button must emit attributed plugin log"
        );

        doc.getElementById("settings-tab-plugins").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        pluginsPane.querySelector('[data-action="toggle-allow-external"]').dispatchEvent({ type: "click" });
        await settleSandboxMessages(25);
        assert.equal(warningModal.hidden, true, "disabling external plugins must not show warning dialog");
        assert.deepEqual(allowExternalCalls, [true, false]);
        assert.equal(
            doc.getElementById("settings-plugin-nav-section").hidden,
            true,
            "disabling external plugins must unmount mock-external cleanly"
        );
    } finally {
        app.dispose();
    }
});

test("shell host provides AbortSignal, hash-scoped plugin URLs, lazy handler-only activation, and idle visibilitychange trimMemory", async () => {
    const doc = createMockDocumentFromIndexHtml();
    doc.visibilityState = "visible";

    const importedUrls = [];
    const capturedSignals = [];
    let trimMemoryCalls = 0;
    let gadgetEnabled = true;
    let gadgetHash = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

    const buildPlugins = () => [
        {
            active: gadgetEnabled,
            blockHandlers: [],
            description: "Hash-versioned core gadget.",
            enabled: gadgetEnabled,
            entityHandlers: [],
            fileHandlers: [],
            id: "core-gadget",
            name: "Core gadget",
            origin: "core",
            packageSha256: gadgetHash,
            permissions: [],
            required: false,
            riskLevel: "low",
            status: gadgetEnabled ? "active" : "disabled",
            ui: { entry: "ui/gadget.js", styles: "ui/gadget.css", tagName: null },
            uiSlots: [{ id: "gadget-status", region: "top_bar", title: "Gadget" }],
            version: "0.1.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
        {
            active: true,
            blockHandlers: [],
            description: "Lazy entity-handler-only plugin.",
            enabled: true,
            entityHandlers: [{ directives: ["custom_entity"], mode: "view", priority: 100 }],
            fileHandlers: [],
            id: "lazy-entity-plugin",
            name: "Lazy entity plugin",
            origin: "core",
            packageSha256: "9999888877776666555544443333222211110000aaaabbbbccccddddeeeeffff",
            permissions: [],
            required: false,
            riskLevel: "low",
            status: "active",
            ui: { entry: "ui/entity.js", styles: "ui/entity.css", tagName: "stratomicon-custom-entity" },
            uiSlots: [],
            version: "0.1.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
    ];

    const transport = createSkeletonTransport({
        async listPlugins() {
            return buildPlugins();
        },
        async setPluginEnabled(pluginId, enabled) {
            if (pluginId === "core-gadget") {
                gadgetEnabled = Boolean(enabled);
                if (gadgetEnabled) {
                    gadgetHash = "1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff";
                }
            }
            return buildPlugins().find((entry) => entry.id === pluginId);
        },
        async trimMemory() {
            trimMemoryCalls += 1;
            return { clearedWasmModules: 1, trimmedIndex: true };
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        idleMemoryTrimDelayMs: 25,
        async importPluginModule(url) {
            importedUrls.push(url);
            if (url.startsWith("mock-plugin://core-gadget/ui/gadget.js")) {
                return {
                    activate(context) {
                        capturedSignals.push(context.signal);
                        return { dispose() {} };
                    },
                };
            }
            return {};
        },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // Hash-scoped entry and style URLs; lazy entity-handler plugin stays unimported on startup.
        assert.deepEqual(importedUrls, ["mock-plugin://core-gadget/ui/gadget.js?v=abcdef012345"]);
        const styleLink = doc.head.querySelector('[data-plugin-style="core-gadget"]');
        assert.ok(styleLink, "core-gadget stylesheet link must be mounted");
        assert.equal(
            styleLink.getAttribute("href"),
            "mock-plugin://core-gadget/ui/gadget.css?v=abcdef012345"
        );
        assert.equal(doc.head.querySelector('[data-plugin-style="lazy-entity-plugin"]'), null);
        assert.equal(capturedSignals.length, 1);
        assert.ok(capturedSignals[0] instanceof AbortSignal);
        assert.equal(capturedSignals[0].aborted, false);

        // Disabling plugin aborts context.signal; re-enabling with new hash loads updated ?v= URL.
        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        doc.getElementById("settings-tab-plugins").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const pluginsPane = doc.getElementById("plugins-list-container");
        pluginsPane
            .querySelector('[data-plugin-id="core-gadget"]')
            .querySelector('[data-action="toggle-plugin-enabled"]')
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(capturedSignals[0].aborted, true, "unloading plugin must abort context.signal");

        pluginsPane
            .querySelector('[data-plugin-id="core-gadget"]')
            .querySelector('[data-action="toggle-plugin-enabled"]')
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(importedUrls.length, 2);
        assert.equal(importedUrls[1], "mock-plugin://core-gadget/ui/gadget.js?v=111122223333");
        assert.equal(capturedSignals.length, 2);
        assert.equal(capturedSignals[1].aborted, false);

        // Returning to visible before debounce cancels trimMemory; staying hidden triggers it once.
        doc.visibilityState = "hidden";
        doc.dispatchEvent({ type: "visibilitychange" });
        doc.visibilityState = "visible";
        doc.dispatchEvent({ type: "visibilitychange" });
        await new Promise((resolve) => setTimeout(resolve, 90));
        assert.equal(trimMemoryCalls, 0, "returning visible must cancel pending idle trimMemory");

        doc.visibilityState = "hidden";
        doc.dispatchEvent({ type: "visibilitychange" });
        await waitForCondition(() => trimMemoryCalls >= 1);
        assert.equal(trimMemoryCalls, 1, "staying hidden past debounce must call trimMemory once");
    } finally {
        app.dispose();
    }
});

test("lazy block-handler plugins invoke disposePluginRuntime on disable and trimPluginMemory on idle hide, leaving zero tracked runtimes", async () => {
    disposeAllLazyPluginRuntimes();
    const appBaseModule = await import("../../plugins/core/app-docs/ui/app-docs.js");
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = {
        HTMLElement: doc.createElement("div").constructor,
        addEventListener() {},
        customElements: doc.customElements,
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener() {},
    };

    let diagramEnabled = true;
    let runtimeDisposeCalls = 0;
    let runtimeTrimCalls = 0;
    let renderCount = 0;
    let lastThemeSeen = null;

    const diagramDetail = {
        backlinks: [],
        file: {
            deleted: [],
            entity: {
                blocks: [
                    {
                        children: [
                            {
                                arguments: [{ kind: "quoted", value: "flowchart TD\nA --> B" }],
                                kind: "field",
                                name: "body",
                            },
                        ],
                        directive: "demo_diagram",
                        id: "dIaG",
                    },
                ],
                directive: "document",
                fields: [],
                id: "4wElC0mE1a",
            },
            nomVersion: "1.0.0",
        },
        outgoingLinks: [],
        rawNom: 'NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-01-01T00:00:00Z {\n  demo_diagram dIaG {\n    body "flowchart TD\\nA --> B"\n  }\n}\n',
        relativePath: "Diagram.nom",
        rulesetErrors: [],
        stats: { blockCount: 1, brokenLinkCount: 0, entityCount: 1, linkCount: 0 },
        title: "Diagram",
        validation: { diagnostics: [], hasErrors: false, hasWarnings: false },
    };

    const buildPlugins = () => [
        {
            active: true,
            blockHandlers: [],
            description: "Default workspace.",
            enabled: true,
            entityHandlers: [],
            fileHandlers: [],
            globalReadDomains: ["core", "editor", "global", "history"],
            globalWriteDomains: ["editor", "history"],
            id: "app-docs",
            name: "Documents",
            origin: "core",
            permissions: ["settings:read", "settings:write", "file:read", "file:write"],
            required: true,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/app-docs.js", styles: "ui/app-docs.css", tagName: null },
            uiSlots: [
                {
                    capabilities: ["nom_entity_host", "vault_file_host"],
                    default: true,
                    icon: "documents",
                    id: "documents",
                    order: 10,
                    placement: "top",
                    region: "window",
                    title: "Documents",
                    windowMode: "multi",
                },
                { id: "editor", order: 20, region: "settings", title: "Editor" },
            ],
            version: "0.10.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
        {
            active: diagramEnabled,
            blockHandlers: [
                {
                    appliesTo: ["*"],
                    directive: "demo_diagram",
                    priority: 100,
                    tagName: "demo-diagram-block",
                },
            ],
            description: "Optional diagram block.",
            enabled: diagramEnabled,
            entityHandlers: [],
            fileHandlers: [],
            id: "demo",
            name: "Demo diagrams",
            origin: "core",
            packageSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            permissions: [],
            required: false,
            riskLevel: "low",
            status: diagramEnabled ? "active" : "disabled",
            ui: { entry: "ui/demo-diagram.js", styles: "ui/demo-diagram.css", tagName: null },
            uiSlots: [],
            version: "0.1.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
    ];

    const demoDiagramModule = {
        disposePluginRuntime() {
            runtimeDisposeCalls += 1;
        },
        registerNomComponents(scope) {
            if (scope.customElements.get("demo-diagram-block")) {
                return;
            }
            scope.customElements.define(
                "demo-diagram-block",
                class DemoDiagramBlock extends scope.HTMLElement {
                    setPluginContext(context) {
                        renderCount += 1;
                        lastThemeSeen = context.nom.theme ?? null;
                        const box = this.ownerDocument.createElement("div");
                        box.className = "demo-diagram-rendered";
                        box.textContent = `Diagram (${context.nom.theme})`;
                        this.replaceChildren(box);
                    }
                }
            );
        },
        trimPluginMemory() {
            runtimeTrimCalls += 1;
        },
    };

    const transport = createSkeletonTransport({
        async getActiveSchema() {
            return {
                blockRules: diagramEnabled
                    ? [
                          {
                              anyField: null,
                              appliesTo: ["*"],
                              description: "Demo diagram",
                              directive: "demo_diagram",
                              fields: [],
                              id: "blk-demo-diagram",
                              maxStmts: 16,
                              namespace: "core",
                              subBlocksMode: "closed",
                              unknownFields: "preserve",
                          },
                      ]
                    : [],
                entityRules: [
                    {
                        anyField: null,
                        description: "Document",
                        directive: "document",
                        fields: [],
                        id: "ent-document",
                        maxStmts: 64,
                        namespace: "core",
                        unknownFields: "preserve",
                    },
                ],
                subBlockRules: [],
            };
        },
        async getSettings() {
            const globalEntries = {
                app: { window_frame: "custom", window_header_mode: "auto" },
                global: { theme: "dark" },
                plugins: { allow_external: false, wasm_enabled: true },
            };
            return {
                device: { global: structuredClone(globalEntries), plugins: {} },
                devicePath: "/tmp/settings.json",
                effective: { global: structuredClone(globalEntries), plugins: {} },
                vaultLocal: { global: {}, plugins: {} },
                vaultLocalPath: "/tmp/vault-local/settings.json",
                vaultShared: { global: {}, plugins: {} },
                vaultSharedPath: "/tmp/demo-vault/.stratomicon/config.nom",
                vaultSharedWarning: null,
            };
        },
        async getEntity() {
            return diagramDetail;
        },
        async listEntities() {
            return [
                {
                    blockCount: 1,
                    directive: "document",
                    id: "4wElC0mE1a",
                    relativePath: "Diagram.nom",
                    tags: [],
                    titlePlain: "Diagram",
                },
            ];
        },
        async listPlugins() {
            return buildPlugins();
        },
        async openVault() {
            return {
                entities: [
                    {
                        blockCount: 1,
                        directive: "document",
                        id: "4wElC0mE1a",
                        relativePath: "Diagram.nom",
                        tags: [],
                        titlePlain: "Diagram",
                    },
                ],
                files: [],
                folders: [],
                stats: { blockCount: 1, brokenLinkCount: 0, entityCount: 1, linkCount: 0 },
                vaultPath: "/tmp/demo-vault",
            };
        },
        async setPluginEnabled(pluginId, enabled) {
            if (pluginId === "demo") {
                diagramEnabled = Boolean(enabled);
            }
            return buildPlugins().find((entry) => entry.id === pluginId);
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject,
        idleMemoryTrimDelayMs: 15,
        importPluginModule: async (url) => {
            if (url.startsWith("mock-plugin://app-docs/")) {
                return appBaseModule;
            }
            if (url.startsWith("mock-plugin://demo/")) {
                return demoDiagramModule;
            }
            return {};
        },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const stageHost = doc.getElementById("tile-stage");
        assert.ok(stageHost.querySelector(".demo-diagram-rendered"));
        assert.equal(lastThemeSeen, "dark");
        assert.deepEqual(getTrackedLazyPluginIds(), ["demo"]);

        // Switching theme re-renders the mounted block with the updated theme.
        const themeSelect = doc.getElementById("settings-theme-select");
        themeSelect.value = "light";
        themeSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(lastThemeSeen, "light");
        assert.ok(renderCount >= 2);

        // Background visibility hide triggers trimPluginMemory on active lazy runtimes.
        doc.visibilityState = "hidden";
        doc.dispatchEvent({ type: "visibilitychange" });
        await waitForCondition(() => runtimeTrimCalls >= 1);
        assert.equal(runtimeTrimCalls, 1, "idle hide must invoke trimPluginMemory on lazy plugins");
        doc.visibilityState = "visible";
        doc.dispatchEvent({ type: "visibilitychange" });

        // Disabling the plugin disposes its lazy runtime, removes its stylesheet, and shows the disabled-plugin card.
        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        doc.getElementById("settings-tab-plugins").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        doc.getElementById("plugins-list-container")
            .querySelector('[data-plugin-id="demo"]')
            .querySelector('[data-action="toggle-plugin-enabled"]')
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(runtimeDisposeCalls, 1, "disabling lazy block plugin must invoke disposePluginRuntime");
        assert.deepEqual(getTrackedLazyPluginIds(), [], "disabling plugin must leave zero tracked lazy runtimes");
        assert.equal(doc.head.querySelector('[data-plugin-style="demo"]'), null);
        assert.equal(stageHost.querySelector(".demo-diagram-rendered"), null);

        const notice = stageHost.querySelector(".schema-unsupported-notice");
        assert.ok(notice, "disabled plugin block must render a distinct unsupported notice");
        assert.ok(notice.textContent.includes("Demo diagrams"));
        assert.ok(notice.textContent.includes("demo"));
        assert.ok(notice.textContent.includes("Plugin disabled"));

        // Clicking Open plugin settings from the notice card opens Settings on the Plugins tab.
        doc.getElementById("settings-close-button").dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("settings-modal").hidden, true);
        const openSettingsBtn = notice.querySelector(".schema-unsupported-action");
        assert.ok(openSettingsBtn, "disabled plugin notice must include Open plugin settings button");
        openSettingsBtn.dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("settings-modal").hidden, false);
        assert.equal(doc.getElementById("settings-pane-plugins").hidden, false);
    } finally {
        app.dispose();
        disposeAllLazyPluginRuntimes();
    }
});

test("mid-load host-permission revocation, dispose/vault-close teardown, overlay cleanup, and drawer side validation", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = {
        HTMLElement: MockElement,
        addEventListener() {},
        customElements: doc.customElements,
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener() {},
    };
    let coreEventListener = null;
    let resolveFirstActivate = null;
    let resolveSecondImport = null;
    let resolveDisposeActivate = null;
    let overlayCleanedUp = false;
    let disposeOverlayCleanedUp = false;
    const activationSnapshots = [];
    const disposedIds = [];
    const extPermRace = {
        active: true,
        approvedHostPermissions: ["system_fs:read"],
        enabled: true,
        hostPermissionsDeclared: true,
        id: "ext-perm-race",
        name: "Perm race",
        origin: "core",
        permissions: ["system_fs:read"],
        required: false,
        riskLevel: "high",
        status: "active",
        ui: { entry: "ui/perm-race.js", styles: "ui/perm-race.css", tagName: null },
        uiSlots: [{ default: true, id: "perm-vp", order: 10, region: "window", title: "Perm", windowMode: "multi" }],
        wasmMode: "none",
    };
    const extCloseRace = {
        active: true,
        enabled: true,
        id: "ext-close-race",
        name: "Close race",
        origin: "core",
        permissions: [],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/close-race.js", styles: "ui/close-race.css", tagName: null },
        uiSlots: [{ id: "close-status", order: 20, region: "top_bar", title: "Close" }],
        wasmMode: "none",
    };
    const extDisposeRace = {
        active: true,
        enabled: true,
        id: "ext-dispose-race",
        name: "Dispose race",
        origin: "core",
        permissions: [],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/dispose-race.js", styles: "ui/dispose-race.css", tagName: null },
        uiSlots: [{ default: true, id: "dispose-vp", order: 10, region: "window", title: "Dispose", windowMode: "multi" }],
        wasmMode: "none",
    };
    let currentPlugins = [];

    const transport = createSkeletonTransport({
        async listPlugins() {
            return structuredClone(currentPlugins);
        },
        async pluginSystemFsListDirectory() {
            return { entries: [], parentPath: null, path: "/", truncated: false };
        },
        subscribeEvents(handler) {
            coreEventListener = handler;
            return () => {
                coreEventListener = null;
            };
        },
    });

    let permLoadAttempt = 0;
    let capturedPermShell = null;
    const app = mountApp({
        documentObject: doc,
        globalObject,
        async importPluginModule(url) {
            if (url.includes("perm-race")) {
                permLoadAttempt += 1;
                const attempt = permLoadAttempt;
                return {
                    async activate(context) {
                        capturedPermShell = context.shell;
                        const hasRead = typeof context.systemFs?.listDirectory === "function";
                        activationSnapshots.push({ attempt, hasRead });
                        context.shell.mountWindowSlot("perm-vp", ({ container }) => {
                            container.textContent = `Attempt ${attempt}`;
                        });
                        if (attempt === 1) {
                            context.shell.showDialog({
                                body() {
                                    return () => {
                                        overlayCleanedUp = true;
                                    };
                                },
                                title: "Mid-load dialog",
                            });
                            await new Promise((resolve) => {
                                resolveFirstActivate = resolve;
                            });
                        }
                        return {
                            dispose() {
                                disposedIds.push(`perm-${attempt}`);
                            },
                        };
                    },
                };
            }
            if (url.includes("close-race")) {
                await new Promise((resolve) => {
                    resolveSecondImport = resolve;
                });
                return {
                    activate() {
                        activationSnapshots.push({ attempt: 1, closeRaceActivated: true });
                        return {
                            dispose() {
                                disposedIds.push("close-race");
                            },
                        };
                    },
                };
            }
            if (url.includes("dispose-race")) {
                return {
                    async activate(context) {
                        context.shell.mountWindowSlot("dispose-vp", () => {});
                        context.shell.showDialog({
                            body() {
                                return () => {
                                    disposeOverlayCleanedUp = true;
                                };
                            },
                            title: "Mid-dispose dialog",
                        });
                        await new Promise((resolve) => {
                            resolveDisposeActivate = resolve;
                        });
                        return {
                            dispose() {
                                disposedIds.push("dispose-race");
                            },
                        };
                    },
                };
            }
            return {};
        },
        transport,
    });

    try {
        await app.ready;
        assert.equal(typeof coreEventListener, "function", "core event listener must be subscribed");

        // 1. Mid-load host-permission revocation during activate() with an open overlay.
        currentPlugins = [extPermRace];
        coreEventListener({
            event: { type: "plugins_changed" },
            seq: 4,
            source: "api",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        assert.equal(typeof resolveFirstActivate, "function", "first activate must be paused");
        assert.equal(doc.body.querySelectorAll(".shell-overlay-backdrop").length, 1);

        currentPlugins = [{ ...extPermRace, approvedHostPermissions: [] }];
        coreEventListener({
            event: { type: "plugins_changed" },
            seq: 5,
            source: "api",
            vaultEpoch: 1,
        });
        await flushMicrotasks();

        resolveFirstActivate();
        await flushMicrotasks();
        await flushMicrotasks();

        assert.equal(overlayCleanedUp, true, "stale mid-load teardown must close plugin overlays");
        assert.equal(doc.body.querySelectorAll(".shell-overlay-backdrop").length, 0);
        assert.ok(disposedIds.includes("perm-1"), "stale mid-load activation must dispose");
        assert.equal(
            activationSnapshots.some((entry) => entry.attempt === 2 && entry.hasRead === false),
            true,
            "mid-load permission revocation must re-activate plugin with updated revoked permissions"
        );
        assert.ok(capturedPermShell, "must capture plugin shell API");

        // 2. Mid-load plugin disable aborts pending plugin import cleanly.
        currentPlugins = [{ ...extPermRace, approvedHostPermissions: [] }, extCloseRace];
        coreEventListener({
            event: { type: "plugins_changed" },
            seq: 6,
            source: "api",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        assert.equal(typeof resolveSecondImport, "function", "close-race import must be paused");

        currentPlugins = [];
        coreEventListener({
            event: { type: "plugins_changed" },
            seq: 7,
            source: "api",
            vaultEpoch: 2,
        });
        await flushMicrotasks();
        resolveSecondImport();
        await flushMicrotasks();
        assert.equal(
            activationSnapshots.some((entry) => entry.closeRaceActivated),
            false,
            "mid-load disable must abort pending plugin import"
        );

        // 3. Mid-load host dispose() aborts and tears down pending activation & its overlay.
        currentPlugins = [extDisposeRace];
        coreEventListener({
            event: { type: "plugins_changed" },
            seq: 8,
            source: "api",
            vaultEpoch: 3,
        });
        await flushMicrotasks();
        assert.equal(typeof resolveDisposeActivate, "function", "dispose-race activate must be paused");
        assert.equal(doc.body.querySelectorAll(".shell-overlay-backdrop").length, 1);

        app.dispose();
        resolveDisposeActivate();
        await flushMicrotasks();
        assert.equal(disposeOverlayCleanedUp, true, "host dispose mid-load must close plugin overlays");
        assert.equal(doc.body.querySelectorAll(".shell-overlay-backdrop").length, 0);
        assert.ok(disposedIds.includes("dispose-race"), "host dispose mid-load must dispose plugin");
    } finally {
        app.dispose();
    }

    // Dedicated Window Shell invalid drawer side ("top") isolation check on a clean active plugin.
    const panelDoc = createMockDocumentFromIndexHtml();
    let capturedWindowShell = null;
    const panelApp = mountApp({
        documentObject: panelDoc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        importPluginModule: async () => ({
            activate(context) {
                context.shell.mountWindowSlot("panel-check", ({ windowShell }) => {
                    capturedWindowShell = windowShell;
                    windowShell.registerDrawerView("right", {
                        default: true,
                        id: "right-only-view",
                        mount(container) {
                            container.textContent = "Right view";
                        },
                        title: "Right view",
                    });
                    windowShell.registerDrawerView("bottom", {
                        default: true,
                        id: "bottom-only-view",
                        mount(container) {
                            container.textContent = "Bottom view";
                        },
                        title: "Bottom view",
                    });
                    windowShell.registerDrawerView(/** @type {any} */ ("top"), {
                        id: "illegal-top-view",
                        mount(container) {
                            container.textContent = "Illegal top view";
                        },
                        title: "Top view",
                    });
                    windowShell.setDrawerOpen("right", true);
                    windowShell.setDrawerOpen("bottom", true);
                    windowShell.setDrawerOpen(/** @type {any} */ ("top"), true);
                    windowShell.activateDrawerView(/** @type {any} */ ("top"), "right-only-view");
                });
                return { dispose() {} };
            },
        }),
        transport: createSkeletonTransport({
            async listPlugins() {
                return [
                    {
                        active: true,
                        enabled: true,
                        id: "panel-tester",
                        name: "Panel tester",
                        origin: "core",
                        permissions: [],
                        required: true,
                        riskLevel: "low",
                        status: "active",
                        ui: { entry: "ui/panel-tester.js", styles: null, tagName: null },
                        uiSlots: [{ default: true, id: "panel-check", region: "window", title: "Panel check", windowMode: "multi" }],
                        wasmMode: "none",
                    },
                ];
            },
        }),
    });
    try {
        await panelApp.ready;
        assert.ok(capturedWindowShell, "windowShell handle must be provided to window mount");
        assert.equal(panelDoc.getElementById("tile-stage").textContent.includes("Illegal top"), false);
        assert.ok(panelDoc.querySelector(".tile-drawer-right").textContent.includes("Right view"));
        assert.ok(panelDoc.querySelector(".tile-drawer-bottom").textContent.includes("Bottom view"));
    } finally {
        panelApp.dispose();
    }
});

test("disposeExternalLazyPluginRuntimes disposes external Web Components without lifecycle exports and keeps core mounts", async () => {
    disposeAllLazyPluginRuntimes();
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = {
        HTMLElement: MockElement,
        customElements: doc.customElements,
    };
    const events = [];
    const transport = {
        kind: "tauri",
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };

    const defineViewer = (tagName, label) => {
        doc.registerCustomElement(
            tagName,
            class extends MockElement {
                setPluginContext(ctx) {
                    this._ctx = ctx;
                    ctx.signal?.addEventListener("abort", () => events.push(`${label}:abort`), { once: true });
                }

                disconnectedCallback() {
                    events.push(`${label}:disconnect`);
                }
            }
        );
    };
    defineViewer("ext-plain-file-viewer", "ext-file");
    defineViewer("ext-plain-block-viewer", "ext-block");
    defineViewer("core-plain-block-viewer", "core-block");

    const extFileContainer = doc.createElement("div");
    const extBlockContainer = doc.createElement("div");
    const coreBlockContainer = doc.createElement("div");

    await mountPluginHostView(
        extFileContainer,
        {
            fileName: "sample.ext",
            handler: { extensions: [".ext"], mimeTypes: [], mode: "view", priority: 100 },
            hasWasm: false,
            kind: "plugin_handled",
            pluginId: "ext-no-hooks-file",
            relativePath: "sample.ext",
            sizeBytes: 10,
            syncRules: null,
            uiEntry: "ui/file.js",
            uiStyles: "ui/file.css",
            uiTagName: "ext-plain-file-viewer",
            wasmEnabled: false,
        },
        {
            fetchAssetText: async () => "export function activate() {}",
            async importModule() {
                return {};
            },
            plugin: { id: "ext-no-hooks-file", origin: "external", permissions: ["file:read"] },
            transport,
        }
    );

    const extBlockPlugin = {
        active: true,
        blockHandlers: [{ appliesTo: ["*"], directive: "plain_ext", priority: 100, tagName: "ext-plain-block-viewer" }],
        id: "ext-no-hooks-block",
        origin: "external",
        permissions: [],
        ui: { entry: "ui/block.js", styles: "ui/block.css", tagName: null },
    };
    const coreBlockPlugin = {
        active: true,
        blockHandlers: [{ appliesTo: ["*"], directive: "plain_core", priority: 100, tagName: "core-plain-block-viewer" }],
        id: "core-no-hooks-block",
        origin: "core",
        permissions: [],
        ui: { entry: "ui/core.js", styles: "ui/core.css", tagName: null },
    };

    const extMatch = resolveBlockHandler([extBlockPlugin], "document", "plain_ext");
    const coreMatch = resolveBlockHandler([coreBlockPlugin], "document", "plain_core");
    await mountNomPluginElement(extBlockContainer, extMatch, {}, {
        fetchAssetText: async () => "export function activate() {}",
        globalObject,
        importModule: async () => ({}),
        transport,
    });
    const coreHandle = await mountNomPluginElement(coreBlockContainer, coreMatch, {}, {
        globalObject,
        importModule: async () => ({}),
        transport,
    });

    assert.ok(extFileContainer.querySelector('iframe[sandbox="allow-scripts"]'));
    assert.ok(extBlockContainer.querySelector('iframe[sandbox="allow-scripts"]'));
    assert.equal(doc.head.querySelectorAll('[data-plugin-style="ext-no-hooks-file"]').length, 0);
    assert.equal(doc.head.querySelectorAll('[data-plugin-style="ext-no-hooks-block"]').length, 0);
    assert.equal(doc.head.querySelectorAll('[data-plugin-style="core-no-hooks-block"]').length, 1);

    const disposedIds = disposeExternalLazyPluginRuntimes();
    assert.ok(disposedIds.includes("ext-no-hooks-file"), "external file_handler sandbox mount must dispose");
    assert.ok(disposedIds.includes("ext-no-hooks-block"), "external block_handler sandbox mount must dispose");
    assert.equal(disposedIds.includes("core-no-hooks-block"), false, "core mount must survive external disposal");
    assert.equal(extFileContainer.querySelector("iframe"), null);
    assert.equal(extBlockContainer.querySelector("iframe"), null);
    assert.equal(events.includes("core-block:disconnect"), false);
    assert.equal(doc.head.querySelectorAll('[data-plugin-style="ext-no-hooks-file"]').length, 0);
    assert.equal(doc.head.querySelectorAll('[data-plugin-style="ext-no-hooks-block"]').length, 0);
    assert.equal(doc.head.querySelectorAll('[data-plugin-style="core-no-hooks-block"]').length, 1);

    coreHandle?.dispose();
    disposeAllLazyPluginRuntimes();
});

test("external warning dialog and per-plugin external JS UI enablement require explicit informed consent", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const warningBody = doc.getElementById("external-plugins-warning-modal").textContent;
    assert.ok(
        warningBody.includes("sandboxed iframe"),
        "warning modal must describe sandboxed iframe isolation for external JS UI plugins"
    );
    assert.ok(
        warningBody.includes("plugin-bridge/1"),
        "warning modal must identify the permission-checked plugin-bridge/1 RPC boundary"
    );
    assert.ok(
        warningBody.includes("UI phishing"),
        "warning modal must disclose remaining risks including UI phishing inside plugin panels"
    );
    assert.ok(
        warningBody.includes("isolated WASM sandbox"),
        "warning modal must distinguish isolated WASM sandbox from sandboxed JS UI"
    );

    const globalObject = {
        addEventListener() {},
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener() {},
    };
    let extUiEnabled = false;
    const toggleCalls = [];

    const buildPlugins = () => [
        {
            active: extUiEnabled,
            codeAuditability: "inspectable_script",
            description: "External sandboxed UI plugin.",
            enabled: extUiEnabled,
            executionModel: "isolated_iframe_context",
            fileHandlers: [],
            id: "ext-shared-ui",
            isolationLevel: "iframe_sandbox",
            name: "External sandboxed UI",
            origin: "external",
            permissions: ["settings:read"],
            required: false,
            riskCategory: "isolated_ui_context",
            riskLabel: "Medium (Sandboxed UI)",
            riskLevel: "medium",
            status: extUiEnabled ? "active" : "disabled",
            trustRequirement: "explicit_user_trust",
            ui: { entry: "ui/ext.js", styles: null, tagName: null },
            uiSlots: [{ id: "ext-settings", order: 50, region: "settings", title: "External UI" }],
            version: "0.1.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
    ];

    const app = mountApp({
        documentObject: doc,
        globalObject,
        async importPluginModule() {
            return { activate() { return { dispose() {} }; } };
        },
        transport: {
            kind: "tauri",
            async getSettings() {
                const globalEntries = {
                    app: { window_frame: "custom", window_header_mode: "auto" },
                    global: { language: "en", theme: "dark" },
                    plugins: { allow_external: true, wasm_enabled: true },
                };
                return {
                    device: { global: structuredClone(globalEntries), plugins: {} },
                    devicePath: "/tmp/settings.json",
                    effective: { global: structuredClone(globalEntries), plugins: {} },
                    vaultLocal: { global: {}, plugins: {} },
                    vaultLocalPath: "/tmp/vault-local/settings.json",
                    vaultShared: { global: {}, plugins: {} },
                    vaultSharedPath: "/vault/test/.stratomicon/config.nom",
                    vaultSharedWarning: null,
                };
            },
            async getRuntimeStatus() {
                return {
                    applicationName: "Stratomicon",
                    coreVersion: "0.1.0",
                    eventSeq: 1,
                    externalPluginsPath: "/vault/test/.stratomicon/plugins",
                    health: "ready",
                    mode: "local_vault",
                    vaultEpoch: 1,
                    vaultPath: "/vault/test",
                    vaultState: "open",
                };
            },
            async listFileHandlers() {
                return [];
            },
            async listPlugins() {
                return buildPlugins();
            },
            async listVaults() {
                return { activeVaultId: "vlt-1", activeVaultPath: "/vault/test", vaults: [] };
            },
            async openVault() {
                return {
                    documents: [],
                    files: [],
                    folders: [],
                    stats: { blockCount: 0, brokenLinkCount: 0, documentCount: 0, linkCount: 0, templateCount: 0 },
                    vaultPath: "/vault/test",
                };
            },
            resolvePluginAssetUrl(pluginId, assetPath) {
                return `mock-plugin://${pluginId}/${assetPath}`;
            },
            async setPluginEnabled(pluginId, enabled) {
                toggleCalls.push({ enabled, pluginId });
                extUiEnabled = Boolean(enabled);
                return buildPlugins()[0];
            },
        },
    });

    try {
        await app.ready;
        await flushMicrotasks();

        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        doc.getElementById("settings-tab-plugins").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const pluginsPane = doc.getElementById("plugins-list-container");
        const toggle = pluginsPane
            .querySelector('[data-plugin-id="ext-shared-ui"]')
            .querySelector('[data-action="toggle-plugin-enabled"]');

        // Clicking enable opens a confirmation dialog explaining sandboxed iframe isolation and remaining risks; canceling keeps it off.
        toggle.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const cancelOverlay = doc.body.querySelector(".shell-overlay-backdrop");
        assert.ok(cancelOverlay, "enabling external JS UI plugin must open a confirmation dialog");
        assert.ok(
            cancelOverlay.textContent.includes("sandboxed iframe"),
            "confirmation dialog must explain sandboxed iframe isolation"
        );
        assert.ok(
            cancelOverlay.textContent.includes("declared permissions"),
            "confirmation dialog must disclose remaining permission risks"
        );
        assert.deepEqual(toggleCalls, [], "setPluginEnabled must wait for explicit confirmation");
        cancelOverlay.querySelector('[data-shell-dialog-cancel="true"]').dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.deepEqual(toggleCalls, [], "canceling must not enable the external JS UI plugin");

        // Confirming enables the plugin.
        pluginsPane
            .querySelector('[data-plugin-id="ext-shared-ui"]')
            .querySelector('[data-action="toggle-plugin-enabled"]')
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const confirmOverlay = doc.body.querySelector(".shell-overlay-backdrop");
        assert.ok(confirmOverlay);
        confirmOverlay.querySelector('[data-shell-dialog-confirm="true"]').dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.deepEqual(toggleCalls, [{ enabled: true, pluginId: "ext-shared-ui" }]);
    } finally {
        app.dispose();
    }
});

test("reconcileUiPlugins serializes overlapping calls, skips side-effects for revoked candidates, and top_bar cleanup runs in finally", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = {
        HTMLElement: MockElement,
        addEventListener() {},
        customElements: doc.customElements,
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener() {},
    };
    const importedUrls = [];
    let resolvePluginAImport = null;
    let coreEventListener = null;

    const makeCorePlugin = (id, order, extra = {}) => ({
        active: true,
        enabled: true,
        fileHandlers: [],
        id,
        name: id,
        origin: "core",
        permissions: [],
        required: false,
        riskLevel: "low",
        status: "active",
        ui: { entry: `ui/${id}.js`, styles: `ui/${id}.css`, tagName: null },
        uiSlots: [{ id: `${id}-slot`, order, region: "top_bar", title: id }],
        version: "0.1.0",
        wasmMode: "none",
        ...extra,
    });

    let currentPlugins = [makeCorePlugin("throwing-pill", 5)];

    const transport = createSkeletonTransport({
        async listPlugins() {
            return structuredClone(currentPlugins);
        },
        subscribeEvents(handler) {
            coreEventListener = handler;
            return () => {
                coreEventListener = null;
            };
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject,
        async importPluginModule(url) {
            importedUrls.push(url);
            if (url.includes("throwing-pill")) {
                return {
                    activate(context) {
                        context.shell.registerTopBarStatusItem({
                            id: "bad-pill",
                            mount(container) {
                                container.textContent = "Throwing pill";
                                return () => {
                                    throw new Error("top_bar cleanup failed");
                                };
                            },
                        });
                        return { dispose() {} };
                    },
                };
            }
            if (url.includes("plugin-a")) {
                await new Promise((resolve) => {
                    resolvePluginAImport = resolve;
                });
                return { activate: () => ({ dispose() {} }) };
            }
            if (url.includes("plugin-b")) {
                return { activate: () => ({ dispose() {} }) };
            }
            if (url.includes("plugin-c")) {
                return { activate: () => ({ dispose() {} }) };
            }
            return {};
        },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // 1. Throwing top_bar cleanup must still remove entry and hide #topbar-status-slot.
        assert.ok(doc.getElementById("topbar-status-slot").textContent.includes("Throwing pill"));
        currentPlugins = [];
        coreEventListener({
            event: { type: "plugins_changed" },
            seq: 2,
            source: "api",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        assert.equal(
            doc.getElementById("topbar-status-slot").querySelector('[data-plugin-id="throwing-pill"]'),
            null,
            "throwing top_bar cleanup must still remove the status item container"
        );
        assert.equal(doc.getElementById("topbar-status-slot").hidden, true);

        // 2. While plugin-a is mid-import, overlapping plugins_changed disables plugin-b and adds plugin-c:
        //    plugin-b must NEVER attach stylesheet or call importPluginModule, and plugin-c must load after plugin-a finishes.
        importedUrls.length = 0;
        currentPlugins = [makeCorePlugin("plugin-a", 10), makeCorePlugin("plugin-b", 20)];
        coreEventListener({
            event: { type: "plugins_changed" },
            seq: 3,
            source: "api",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        assert.equal(typeof resolvePluginAImport, "function", "plugin-a import must be paused");

        currentPlugins = [makeCorePlugin("plugin-a", 10), makeCorePlugin("plugin-c", 30)];
        coreEventListener({
            event: { type: "plugins_changed" },
            seq: 4,
            source: "api",
            vaultEpoch: 1,
        });
        await flushMicrotasks();

        resolvePluginAImport();
        await flushMicrotasks();
        await flushMicrotasks();

        assert.equal(
            importedUrls.some((url) => url.includes("plugin-b")),
            false,
            "revoked candidate plugin-b must never trigger importPluginModule side-effect"
        );
        assert.equal(
            doc.head.querySelector('[data-plugin-style="plugin-b"]'),
            null,
            "revoked candidate plugin-b must never attach stylesheet"
        );
        assert.equal(
            importedUrls.some((url) => url.includes("plugin-c")),
            true,
            "coalesced follow-up reconcile must activate plugin-c cleanly"
        );
    } finally {
        app.dispose();
    }
});

test("shell_plugins isolates throwing overlay/contextMenu teardown, freezes pluginContext.plugin, skips empty styles, protects loading lock, serializes loadUiPlugins, and disposes stale external lazy mounts", async () => {
    disposeAllLazyPluginRuntimes();
    const doc = createMockDocumentFromIndexHtml();
    const closedContextMenus = [];
    const unloadedWindowPlugins = [];
    const resolvedStylePaths = [];
    const serializeOrder = [];
    let revokedCapability = false;
    let capturedCorePluginObj = null;

    const state = {
        activeVaultEpoch: 1,
        disposed: false,
        externalPluginSessionGeneration: 0,
        loadedPlugins: new Map(),
        loadingPlugins: new Set(),
        pluginDescriptors: new Map(),
        pluginSessionGeneration: 0,
        ribbonActions: [],
        ribbonBottomActions: [],
        theme: "dark",
        topBarItems: [],
        transport: {
            kind: "tauri",
            resolvePluginAssetUrl(pluginId, assetPath) {
                resolvedStylePaths.push({ assetPath, pluginId });
                return `mock-plugin://${pluginId}/${assetPath}`;
            },
        },
        vaultSnapshot: null,
    };

    let resolveFirstLoad;
    let resolveSerializedA;
    let loadAttemptCount = 0;
    const manager = createShellPluginManager({
        closeWindowById: async () => false,
        contextMenu: {
            close() {},
            closeForOwner(ownerId) {
                closedContextMenus.push(ownerId);
                throw new Error("contextMenu teardown boom");
            },
            containsNode: () => false,
            dispose() {},
            isOpen: () => false,
            open() {},
        },
        documentObject: doc,
        elements: {},
        emit() {},
        ensureDefaultWindowOpen() {},
        focusWindowById: () => false,
        getFocusedPluginId: () => null,
        globalObject: { addEventListener() {}, removeEventListener() {} },
        async importPluginModule(url) {
            if (url.includes("empty-style")) {
                return {
                    activate(ctx) {
                        capturedCorePluginObj = ctx.plugin;
                        return { dispose() {} };
                    },
                };
            }
            if (url.includes("lock-race")) {
                loadAttemptCount += 1;
                if (loadAttemptCount === 1) {
                    await new Promise((resolve) => {
                        resolveFirstLoad = resolve;
                    });
                    return { activate: () => ({ dispose() {} }) };
                }
                return { activate: () => ({ dispose() {} }) };
            }
            if (url.includes("serial-a")) {
                serializeOrder.push("start:serial-a");
                await new Promise((resolve) => {
                    resolveSerializedA = resolve;
                });
                serializeOrder.push("end:serial-a");
                return { activate: () => ({ dispose() {} }) };
            }
            if (url.includes("serial-b")) {
                serializeOrder.push("start:serial-b");
                return { activate: () => ({ dispose() {} }) };
            }
            return { activate: () => ({ dispose() {} }) };
        },
        notify() {},
        on: () => () => {},
        openEntity: () => false,
        openVaultPath: async () => null,
        overlayController: {
            closeForOwner() {
                throw new Error("overlay teardown boom");
            },
            dispose() {},
            isModalOpen: () => false,
            isPopoverOpen: () => false,
            showConfirm: async () => false,
            showDialog: () => ({ close() {} }),
            showPopover: () => ({ close() {} }),
            showPrompt: async () => null,
        },
        reconcileShellView() {},
        renderRibbon() {},
        renderTopBar() {},
        setTheme() {},
        settingsController: {
            closeSettings() {},
            dispose() {},
            getActiveSectionPluginId: () => null,
            openSettings() {},
            refreshFileHandlers: async () => [],
            refreshPluginsList: async () => [],
            refreshServerStatus: async () => {},
            registerPluginSection: () => () => {},
            setExternalPluginsPath() {},
            setFileHandlers() {},
            setPluginPolicy() {},
            setPlugins() {},
            setTheme() {},
            setTransport() {},
            setWindowState() {},
        },
        spawnWindowByType: () => null,
        state,
        toggleTheme() {},
        triggerRebuildIndex: async () => null,
        vaultController: {
            closeQuickSwitcher() {},
            closeVaultManager() {},
            dispose() {},
            openQuickSwitcher() {},
            openVaultManager() {},
            refreshVaults: async () => null,
            setCoreVersion() {},
            setFolderPickerAvailable() {},
            setLanguage() {},
            setTransport() {},
            setVaultPath() {},
        },
        workspaceStore: {
            getActiveWorkspace: () => ({ focusedWindowId: null }),
            getAllWindows: () => [],
            getWindow: () => null,
            getWindowType: () => null,
            unloadPluginWindows(pluginId) {
                unloadedWindowPlugins.push(pluginId);
                return 1;
            },
        },
    });

    // 1. Empty ui.styles "" must NOT resolve asset URL or append <link>; pluginContext.plugin must be frozen clone.
    const emptyStylePlugin = {
        active: true,
        enabled: true,
        id: "empty-style",
        name: "Empty style",
        origin: "core",
        permissions: ["settings:read"],
        required: false,
        riskLevel: "low",
        status: "active",
        ui: { entry: "ui/empty-style.js", styles: "", tagName: null },
        uiSlots: [{ id: "empty-slot", region: "top_bar", title: "Empty" }],
        wasmMode: "none",
    };
    await manager.loadUiPlugins([emptyStylePlugin]);
    assert.equal(
        resolvedStylePaths.some((entry) => entry.assetPath === ""),
        false,
        "empty ui.styles must not call resolvePluginAssetUrl"
    );
    assert.ok(capturedCorePluginObj);
    assert.equal(Object.isFrozen(capturedCorePluginObj), true, "pluginContext.plugin must be frozen");
    assert.equal(
        Object.isFrozen(capturedCorePluginObj.permissions),
        true,
        "pluginContext.plugin.permissions must be frozen"
    );
    assert.notEqual(capturedCorePluginObj, emptyStylePlugin, "pluginContext.plugin must be a clone");
    assert.throws(() => {
        capturedCorePluginObj.permissions.push("file:write");
    });
    assert.deepEqual(emptyStylePlugin.permissions, ["settings:read"]);

    // 2. Throwing overlayController.closeForOwner AND contextMenu.closeForOwner must NEVER abort unload cleanup.
    const styleLink = doc.createElement("link");
    doc.head.appendChild(styleLink);
    const revoker = () => {
        revokedCapability = true;
    };
    revoker.isRevocation = true;
    state.loadedPlugins.set("throwing-unload", {
        abortController: new AbortController(),
        dispose: null,
        origin: "core",
        registrationDisposers: new Set([revoker]),
        styleLink,
    });
    assert.doesNotThrow(() => manager.unloadPluginById("throwing-unload"));
    assert.deepEqual(closedContextMenus, ["throwing-unload"]);
    assert.equal(revokedCapability, true, "capability revocation must run even when overlay/menu close throws");
    assert.ok(unloadedWindowPlugins.includes("throwing-unload"), "windows must unload even when overlay/menu close throws");
    assert.equal(styleLink.parentNode, null, "stylesheet must detach even when overlay/menu close throws");

    // 3. Stale loadSingleUiPlugin finally after unloadAllPlugins must NOT delete newer load's loadingPlugins lock.
    const lockRacePlugin = {
        active: true,
        enabled: true,
        id: "lock-race",
        name: "Lock race",
        origin: "core",
        permissions: [],
        required: false,
        riskLevel: "low",
        status: "active",
        ui: { entry: "ui/lock-race.js", styles: null, tagName: null },
        uiSlots: [{ id: "lr-slot", region: "top_bar", title: "LR" }],
        wasmMode: "none",
    };
    const firstLoadPromise = manager.loadUiPlugins([lockRacePlugin]);
    await flushMicrotasks();
    assert.equal(state.loadingPlugins.has("lock-race"), true);

    manager.unloadAllPlugins();
    state.loadingPlugins.add("lock-race");
    resolveFirstLoad();
    await firstLoadPromise;
    assert.equal(
        state.loadingPlugins.has("lock-race"),
        true,
        "stale loadSingleUiPlugin finally must not clear a newer load's lock in state.loadingPlugins"
    );
    state.loadingPlugins.clear();

    // 4. loadUiPlugins serializes through activeReconcilePromise against overlapping reconcileUiPlugins.
    const serialA = {
        ...lockRacePlugin,
        id: "serial-a",
        ui: { entry: "ui/serial-a.js", styles: null, tagName: null },
    };
    const serialB = {
        ...lockRacePlugin,
        id: "serial-b",
        ui: { entry: "ui/serial-b.js", styles: null, tagName: null },
    };
    const loadAPromise = manager.loadUiPlugins([serialA]);
    await flushMicrotasks();
    const reconcileBPromise = manager.reconcileUiPlugins([serialA, serialB]);
    await flushMicrotasks();
    assert.deepEqual(
        serializeOrder,
        ["start:serial-a"],
        "overlapping reconcileUiPlugins must wait for active loadUiPlugins pass to finish"
    );
    resolveSerializedA();
    await Promise.all([loadAPromise, reconcileBPromise]);
    assert.deepEqual(serializeOrder, ["start:serial-a", "end:serial-a", "start:serial-b"]);

    // 5. reconcileUiPlugins disposes active external lazy iframe mounts when hostPermissions change.
    const extLazyPlugin = {
        active: true,
        approvedHostPermissions: ["system_fs:read"],
        blockHandlers: [{ appliesTo: ["*"], directive: "lazy_ext", priority: 100, tagName: "lazy-ext-blk" }],
        enabled: true,
        id: "lazy-ext-perm",
        name: "Lazy ext perm",
        origin: "external",
        packageSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        permissions: ["system_fs:read"],
        required: false,
        riskLevel: "high",
        status: "active",
        ui: { entry: "ui/lazy-ext.js", styles: null, tagName: null },
        uiSlots: [],
        wasmMode: "none",
    };
    const extMatch = resolveBlockHandler([extLazyPlugin], "document", "lazy_ext");
    const lazyContainer = doc.createElement("div");
    await mountNomPluginElement(lazyContainer, extMatch, {}, {
        fetchAssetText: async () => "export function registerNomComponents() {}",
        transport: state.transport,
    });
    assert.ok(lazyContainer.querySelector("iframe"));
    await manager.reconcileUiPlugins([{ ...extLazyPlugin, approvedHostPermissions: [] }]);
    assert.equal(
        lazyContainer.querySelector("iframe"),
        null,
        "reconcileUiPlugins must dispose external lazy iframe mounts when approvedHostPermissions change"
    );

    manager.unloadAllPlugins();
    disposeAllLazyPluginRuntimes();
});

test("window blur schedules backend-only trimMemory without blanking visible plugins, cancels on focus, and workspace switches dispatch tile visibility", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const globalListeners = new Map();
    const globalObject = {
        addEventListener(type, handler) {
            if (!globalListeners.has(type)) {
                globalListeners.set(type, new Set());
            }
            globalListeners.get(type).add(handler);
        },
        dispatch(type) {
            for (const handler of [...(globalListeners.get(type) ?? [])]) {
                handler({ type });
            }
        },
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener(type, handler) {
            globalListeners.get(type)?.delete(handler);
        },
    };

    let backendTrimCalls = 0;
    let pluginTrimCalls = 0;
    const tileVisibilityEvents = [];

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "vis-core",
                    name: "Vis core",
                    origin: "core",
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/vis.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            id: "vis-win",
                            placement: "top",
                            region: "window",
                            title: "Vis",
                            windowMode: "multi",
                        },
                    ],
                },
            ];
        },
        async trimMemory() {
            backendTrimCalls += 1;
            return { clearedWasmModules: 0, trimmedIndex: true };
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject,
        idleMemoryTrimDelayMs: 20,
        importPluginModule: async () => ({
            activate(context) {
                const disposeWindow = context.shell.mountWindowSlot("vis-win", ({ container }) => {
                    const onVisibility = (event) => {
                        tileVisibilityEvents.push(Boolean(event?.detail?.visible));
                    };
                    container.addEventListener("stratomicon:tile-visibility", onVisibility);
                    return () =>
                        container.removeEventListener(
                            "stratomicon:tile-visibility",
                            onVisibility
                        );
                });
                return {
                    dispose() {
                        disposeWindow();
                    },
                    trimMemory() {
                        pluginTrimCalls += 1;
                    },
                };
            },
        }),
        transport,
        unfocusedMemoryTrimDelayMs: 25,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    // Blur while focus is inside an embedded plugin iframe must not trigger unfocused trimMemory.
    const embeddedIframe = doc.createElement("iframe");
    doc.activeElement = embeddedIframe;
    globalObject.dispatch("blur");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(
        backendTrimCalls,
        0,
        "blur caused by focusing an embedded plugin iframe must not trigger backend trimMemory"
    );
    doc.activeElement = null;

    // Blur followed by prompt focus must cancel backend-only trimMemory.
    globalObject.dispatch("blur");
    globalObject.dispatch("focus");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(backendTrimCalls, 0, "regaining focus must cancel unfocused backend trimMemory");

    // Sustained blur triggers backend-only trimMemory without blanking visible plugin UI.
    globalObject.dispatch("blur");
    await waitForCondition(() => backendTrimCalls >= 1);
    assert.equal(backendTrimCalls, 1, "sustained blur must run backend transport.trimMemory()");
    assert.equal(
        pluginTrimCalls,
        0,
        "unfocused visible window must not blank visible plugin surfaces"
    );

    // Switching workspaces emits stratomicon:tile-visibility false then true on the tile surface.
    const workspace2Button = doc.querySelector('.tile-ws-pill[data-workspace-id="2"]');
    const workspace1Button = doc.querySelector('.tile-ws-pill[data-workspace-id="1"]');
    assert.ok(workspace2Button && workspace1Button, "workspace pills must exist");
    workspace2Button.click();
    workspace1Button.click();
    assert.deepEqual(
        tileVisibilityEvents,
        [false, true],
        "switching away and back must emit tile visibility false then true"
    );
});
