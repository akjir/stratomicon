// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for plugin enablement, teardown, external policy warning dialogs, and activation.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import {
    disposeAllLazyPluginRuntimes,
    getTrackedLazyPluginIds,
} from "../../frontend/lazy_plugin_runtime.js";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("disabling Core pdf and UI plugins unloads active viewers, stylesheets, and shell slots cleanly while syncing config policy", async () => {
    const appBaseModule = await import("../../plugins/core/app-base/ui/app-base.js");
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
            id: "app-base",
            name: "Base workspace",
            origin: "core",
            permissions: ["config:read", "file:read", "file:write"],
            required: true,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/app-base.js", styles: "ui/app-base.css", tagName: null },
            uiSlots: [{ id: "workspace", region: "viewport", title: "Workspace" }],
            version: "0.1.0",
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
            uiSlots: [{ id: "gadget-status", region: "status_bar", title: "Gadget" }],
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
            uiSlots: [{ id: "widget-status", region: "status_bar", title: "Widget" }],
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
        ["mock-plugin://app-base/ui/app-base.js", appBaseModule],
        ["mock-plugin://pdf/ui/pdf-viewer.js", {}],
        [
            "mock-plugin://core-gadget/ui/gadget.js",
            {
                activate(context) {
                    lifecycleLog.push("activate:core-gadget");
                    const disposeSlot = context.shell.registerStatusItem({
                        align: "right",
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
                    const disposeSlot = context.shell.registerStatusItem({
                        align: "right",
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
        async getConfig() {
            return {
                configPath: "/tmp/config.nom",
                modules: {
                    app: { left_panel_open: true, right_panel_open: true, window_frame: "custom" },
                    global: { theme: "dark" },
                    plugins: {
                        allow_external: allowExternalPlugins,
                        approved_external_wasm: [],
                        disabled: [],
                        wasm_enabled: globalWasmEnabled,
                    },
                },
                plugins: {},
                rawNom: "config {\n}\n",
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

    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        importPluginModule: async (url) => pluginModules.get(url),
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
        const pdfFileButton = doc
            .getElementById("left-panel-body")
            .querySelector('[data-vault-file-path="manual.pdf"]');
        assert.ok(pdfFileButton, "manual.pdf must appear in file tree");
        pdfFileButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            doc.getElementById("viewport-host").querySelector("stratomicon-pdf-viewer"),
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
            doc.getElementById("viewport-host").querySelector("stratomicon-pdf-viewer"),
            null,
            "disabled pdf viewer element must be unmounted"
        );
        assert.ok(
            doc.getElementById("viewport-host").textContent.includes("No plugin is installed for this binary file type."),
            "disabling pdf must fall back to BinaryUnsupported view"
        );

        // Re-enable Core pdf -> PDF viewer remounts cleanly.
        const pdfToggleAfter = pluginsContainer
            .querySelector('[data-plugin-id="pdf"]')
            .querySelector('[data-action="toggle-plugin-enabled"]');
        pdfToggleAfter.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            doc.getElementById("viewport-host").querySelector("stratomicon-pdf-viewer"),
            "re-enabling pdf must restore PDF viewer"
        );

        // Disable non-required Core UI plugin -> disposes cleanly and removes stylesheet + status slot.
        const gadgetToggle = pluginsContainer
            .querySelector('[data-plugin-id="core-gadget"]')
            .querySelector('[data-action="toggle-plugin-enabled"]');
        gadgetToggle.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(lifecycleLog.includes("dispose:core-gadget"));
        assert.equal(doc.head.querySelector('[data-plugin-style="core-gadget"]'), null);
        assert.equal(doc.getElementById("status-bar-right-slot").textContent.includes("Gadget ON"), false);

        // Toggle Allow external plugins ON -> warning modal gates activation; confirm -> ext-widget activates; toggle OFF -> ext-widget disposes cleanly.
        pluginsContainer.querySelector('[data-action="toggle-allow-external"]').dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("external-plugins-warning-modal").hidden, false);
        doc.getElementById("external-plugins-warning-confirm").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(lifecycleLog.includes("activate:ext-widget"));
        assert.ok(doc.head.querySelector('[data-plugin-style="ext-widget"]'));

        pluginsContainer.querySelector('[data-action="toggle-allow-external"]').dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(lifecycleLog.includes("dispose:ext-widget"));
        assert.equal(doc.head.querySelector('[data-plugin-style="ext-widget"]'), null);
    } finally {
        app.dispose();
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
            permissions: ["config:read", "config:write"],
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
        async getConfig() {
            return {
                modules: {
                    app: { left_panel_open: true, right_panel_open: true, window_frame: "custom" },
                    global: { language: "en", theme: "dark" },
                    plugins: { allow_external: allowExternal, wasm_enabled: true },
                },
                plugins: {},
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
        async pluginGetConfig(pluginId, scope, key) {
            assert.equal(pluginId, "mock-external");
            assert.deepEqual(scope, { kind: "plugin", name: "mock-external" });
            return pluginConfigStore.get(key) ?? null;
        },
        async pluginLogEvent(pluginId, level, event, fields, message) {
            pluginLogCalls.push({ event, fields, level, message, pluginId });
            return { recorded: true };
        },
        async pluginSetConfigOption(pluginId, key, value) {
            assert.equal(pluginId, "mock-external");
            pluginConfigStore.set(key, value);
            return Object.fromEntries(pluginConfigStore.entries());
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

    const app = mountApp({
        documentObject: doc,
        globalObject,
        async importPluginModule(url) {
            if (url === "mock-plugin://mock-external/ui/mock-external.js") {
                return mockExternalModule;
            }
            throw new Error(`Unexpected module import: ${url}`);
        },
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
        await flushMicrotasks();
        const pingButton = doc
            .getElementById("settings-plugin-panes")
            .querySelector('[data-action="mock-external-ping"]');
        assert.ok(pingButton, "Mock external settings panel must render ping button");
        pingButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(pluginConfigStore.get("ping_count"), 1);
        assert.ok(
            pluginLogCalls.some((entry) => entry.event === "mock_external.ping"),
            "Mock external button must emit attributed plugin log"
        );

        doc.getElementById("settings-tab-plugins").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        pluginsPane.querySelector('[data-action="toggle-allow-external"]').dispatchEvent({ type: "click" });
        await flushMicrotasks();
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
            uiSlots: [{ id: "gadget-status", region: "status_bar", title: "Gadget" }],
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
        await new Promise((resolve) => setTimeout(resolve, 45));
        assert.equal(trimMemoryCalls, 0, "returning visible must cancel pending idle trimMemory");

        doc.visibilityState = "hidden";
        doc.dispatchEvent({ type: "visibilitychange" });
        await new Promise((resolve) => setTimeout(resolve, 55));
        assert.equal(trimMemoryCalls, 1, "staying hidden past debounce must call trimMemory once");
    } finally {
        app.dispose();
    }
});

test("lazy block-handler plugins invoke disposePluginRuntime on disable and trimPluginMemory on idle hide, leaving zero tracked runtimes", async () => {
    disposeAllLazyPluginRuntimes();
    const appBaseModule = await import("../../plugins/core/app-base/ui/app-base.js");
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
            id: "app-base",
            name: "Base workspace",
            origin: "core",
            permissions: ["config:read", "file:read", "file:write"],
            required: true,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/app-base.js", styles: "ui/app-base.css", tagName: null },
            uiSlots: [{ id: "workspace", region: "viewport", title: "Workspace" }],
            version: "0.1.0",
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
        async getConfig() {
            return {
                configPath: "/tmp/config.nom",
                modules: {
                    app: { left_panel_open: true, right_panel_open: true, window_frame: "custom" },
                    global: { theme: "dark" },
                    plugins: { allow_external: false, approved_external_wasm: [], disabled: [], wasm_enabled: true },
                },
                plugins: {},
                rawNom: "config {}\n",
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
            if (url.startsWith("mock-plugin://app-base/")) {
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

        const viewportHost = doc.getElementById("viewport-host");
        assert.ok(viewportHost.querySelector(".demo-diagram-rendered"));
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
        await new Promise((resolve) => setTimeout(resolve, 40));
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
        assert.equal(viewportHost.querySelector(".demo-diagram-rendered"), null);

        const notice = viewportHost.querySelector(".schema-unsupported-notice");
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
