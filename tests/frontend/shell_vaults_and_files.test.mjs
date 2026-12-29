// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for vault switching, vault management, folder pickers, and file handling settings.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { deriveExternalPluginsPath } from "../../frontend/shell/dom.js";
import { createShellFileRouter } from "../../frontend/shell/file_routing.js";
import { createShellSettingsController } from "../../frontend/views/settings.js";
import { createVaultViewController } from "../../frontend/views/vault.js";
import {
    WELCOME_ENTITY_ID,
    createAppBasePluginDescriptor,
    createDefaultActiveSchema,
    makeBlock,
} from "./helpers/app_base_harness.mjs";
import {
    MockElement,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("Obsidian-style vault switcher popover, Manage vaults popup, logo, language placeholder, and 3-dot vault options work end-to-end", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const clipboardWrites = [];
    const revealedVaultIds = [];
    const openedVaultCalls = [];
    const vaults = [
        {
            id: "vlt-111111111111",
            name: "Enki",
            parentPath: "/home/stefan/Drive/Collections",
            path: "/home/stefan/Drive/Collections/Enki",
        },
        {
            id: "vlt-222222222222",
            name: "TVault",
            parentPath: "/home/stefan",
            path: "/home/stefan/TVault",
        },
    ];
    let activeVaultId = "vlt-111111111111";
    let activeVaultPath = "/home/stefan/Drive/Collections/Enki";

    const buildRegistry = () => ({
        activeVaultId,
        activeVaultPath,
        vaults: structuredClone(vaults),
    });
    const buildSnapshot = (vaultPath) => ({
        entities: [],
        files: [],
        folders: [],
        stats: {
            blockCount: 0,
            brokenLinkCount: 0,
            entityCount: 0,
            entityCountsByDirective: {},
            linkCount: 0,
        },
        vaultPath,
    });

    const transport = createSkeletonTransport({
        async createVault(parentPath, vaultName) {
            const created = {
                id: "vlt-333333333333",
                name: vaultName,
                parentPath,
                path: `${parentPath}/${vaultName}`,
            };
            vaults.push(created);
            activeVaultId = created.id;
            activeVaultPath = created.path;
            return {
                activeVaultChanged: true,
                registry: buildRegistry(),
                snapshot: buildSnapshot(created.path),
                vault: structuredClone(created),
            };
        },
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.4.2",
                health: "ready",
                mode: "local_vault",
                vaultPath: activeVaultPath,
            };
        },
        async listVaults() {
            return buildRegistry();
        },
        async moveVault(vaultId, newParentPath) {
            const target = vaults.find((entry) => entry.id === vaultId);
            target.parentPath = newParentPath;
            target.path = `${newParentPath}/${target.name}`;
            if (activeVaultId === vaultId) {
                activeVaultPath = target.path;
            }
            return {
                activeVaultChanged: activeVaultId === vaultId,
                registry: buildRegistry(),
                snapshot: activeVaultId === vaultId ? buildSnapshot(target.path) : null,
                vault: structuredClone(target),
            };
        },
        async openVault(rawPath, seedIfEmpty, mustExist) {
            openedVaultCalls.push({ mustExist, rawPath, seedIfEmpty });
            const resolved = rawPath ?? activeVaultPath;
            const matched = vaults.find((entry) => entry.path === resolved);
            activeVaultId = matched?.id ?? null;
            activeVaultPath = resolved;
            return buildSnapshot(resolved);
        },
        async removeVaultFromList(vaultId) {
            const index = vaults.findIndex((entry) => entry.id === vaultId);
            if (index !== -1) {
                vaults.splice(index, 1);
            }
            return buildRegistry();
        },
        async renameVault(vaultId, newName) {
            const target = vaults.find((entry) => entry.id === vaultId);
            target.name = newName;
            target.path = `${target.parentPath}/${newName}`;
            if (activeVaultId === vaultId) {
                activeVaultPath = target.path;
            }
            return {
                activeVaultChanged: activeVaultId === vaultId,
                registry: buildRegistry(),
                snapshot: activeVaultId === vaultId ? buildSnapshot(target.path) : null,
                vault: structuredClone(target),
            };
        },
        async revealVaultInExplorer(vaultId) {
            revealedVaultIds.push(vaultId);
            return null;
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            navigator: {
                clipboard: {
                    async writeText(text) {
                        clipboardWrites.push(text);
                    },
                },
            },
            removeEventListener() {},
        },
        transport,
    });

    try {
        await app.ready;

        // 1. Ribbon vault button hover tooltip displays current active vault name.
        const ribbonVaultButton = doc.getElementById("ribbon-vault-button");
        assert.equal(ribbonVaultButton.title, "Switch vault (Current: Enki)");
        assert.equal(ribbonVaultButton.getAttribute("aria-label"), "Switch vault (Current: Enki)");

        // 2. Clicking ribbon button opens quick switcher popover with active checkmark and Manage vaults...
        ribbonVaultButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const popover = doc.getElementById("vault-switcher-popover");
        assert.equal(popover.hidden, false);
        const popoverItems = popover.querySelectorAll(".vault-switcher-item");
        assert.equal(popoverItems.length, 3, "expected 2 known vaults + Manage vaults...");
        assert.ok(popoverItems[0].textContent.includes("Enki"));
        assert.ok(popoverItems[0].querySelector(".vault-switcher-check"), "active vault must display checkmark");
        assert.equal(popoverItems[1].querySelector(".vault-switcher-check"), null);
        assert.ok(popoverItems[2].textContent.includes("Manage vaults..."));

        // Switching vault directly from quick popover updates active vault and ribbon hover tooltip.
        popoverItems[1].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(popover.hidden, true);
        assert.equal(ribbonVaultButton.title, "Switch vault (Current: TVault)");

        // 3. Opening Manage vaults popup shows logo, name, dynamic version, Create, Open, Language, NO Sync, NO close buttons.
        ribbonVaultButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        doc.getElementById("vault-switcher-manage-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const vaultModal = doc.getElementById("vault-modal");
        assert.equal(vaultModal.hidden, false);
        assert.ok(doc.getElementById("vault-logo-host").querySelector("svg"), "Stratomicon SVG logo must render");
        assert.equal(doc.getElementById("vault-manager-version").textContent, "Version 0.4.2");
        assert.ok(vaultModal.textContent.includes("Stratomicon"));
        assert.ok(vaultModal.textContent.includes("Create new vault"));
        assert.ok(vaultModal.textContent.includes("Open folder as vault"));
        assert.equal(
            vaultModal.textContent.toLowerCase().includes("sync"),
            false,
            "Manage vaults must omit any Open vault from sync option"
        );
        const modalButtons = vaultModal.querySelectorAll("button");
        assert.equal(
            modalButtons.some((button) => button.textContent.trim().toLowerCase() === "close"),
            false,
            "Manage vaults popup must not include close buttons"
        );
        assert.equal(
            vaultModal.querySelector(".titlebar-window-controls"),
            null,
            "Manage vaults popup must not render window control buttons"
        );

        // Language placeholder updates global.language in config.nom.
        const languageSelect = doc.getElementById("vault-language-select");
        languageSelect.value = "de";
        languageSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.ok(
            transport.configWrites.some(
                (entry) =>
                    entry.scope.name === "global" &&
                    entry.key === "language" &&
                    entry.value === "de"
            ),
            "Language placeholder change must persist global.language"
        );

        // 4. 3-dot vault context menu exposes exact 5 Obsidian options and executes all of them.
        const firstMenuButton = doc.getElementById("vault-manager-list").querySelector(".vault-list-item-menu-btn");
        firstMenuButton.dispatchEvent({ clientX: 250, clientY: 140, type: "click" });
        const menuItems = doc.querySelectorAll(".context-menu-item");
        assert.deepEqual(
            menuItems.map((item) => item.textContent.trim()),
            [
                "Copy vault ID",
                "Rename vault...",
                "Move vault...",
                "Reveal vault in system explorer",
                "Remove from list",
            ]
        );
        assert.equal(menuItems[4].classList.contains("context-menu-item-danger"), true);

        // Copy vault ID
        menuItems[0].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.deepEqual(clipboardWrites, ["vlt-111111111111"]);

        // Reveal vault in system explorer
        firstMenuButton.dispatchEvent({ clientX: 250, clientY: 140, type: "click" });
        doc.querySelectorAll(".context-menu-item")[3].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.deepEqual(revealedVaultIds, ["vlt-111111111111"]);

        // Rename vault...
        firstMenuButton.dispatchEvent({ clientX: 250, clientY: 140, type: "click" });
        doc.querySelectorAll(".context-menu-item")[1].dispatchEvent({ type: "click" });
        doc.getElementById("vault-rename-input").value = "EnkiRenamed";
        doc.getElementById("vault-rename-submit-button").parentNode.parentNode.dispatchEvent({ type: "submit" });
        await flushMicrotasks();
        assert.ok(doc.getElementById("vault-manager-list").textContent.includes("EnkiRenamed"));

        // Move vault...
        doc.getElementById("vault-manager-list").querySelector(".vault-list-item-menu-btn").dispatchEvent({ type: "click" });
        doc.querySelectorAll(".context-menu-item")[2].dispatchEvent({ type: "click" });
        doc.getElementById("vault-move-location-input").value = "/home/stefan/Archive";
        doc.getElementById("vault-move-submit-button").parentNode.parentNode.dispatchEvent({ type: "submit" });
        await flushMicrotasks();
        assert.ok(doc.getElementById("vault-manager-list").textContent.includes("/home/stefan/Archive"));

        // Remove from list
        doc.getElementById("vault-manager-list").querySelector(".vault-list-item-menu-btn").dispatchEvent({ type: "click" });
        doc.querySelectorAll(".context-menu-item")[4].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(doc.getElementById("vault-manager-list").textContent.includes("EnkiRenamed"), false);

        // 5. Create new vault closes modal and updates ribbon hover tooltip.
        doc.getElementById("vault-create-open-button").dispatchEvent({ type: "click" });
        doc.getElementById("vault-create-name-input").value = "Compendium";
        doc.getElementById("vault-create-location-input").value = "/home/stefan/Drive/Collections";
        doc.getElementById("vault-create-submit-button").parentNode.parentNode.dispatchEvent({ type: "submit" });
        await flushMicrotasks();
        assert.equal(vaultModal.hidden, true);
        assert.equal(ribbonVaultButton.title, "Switch vault (Current: Compendium)");

        // 6. Open folder as vault opens existing folder with mustExist=true and seedIfEmpty=false, and Escape closes modal.
        ribbonVaultButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        doc.getElementById("vault-switcher-manage-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        doc.getElementById("vault-open-folder-button").dispatchEvent({ type: "click" });
        doc.getElementById("vault-open-folder-input").value = "/home/stefan/TVault";
        doc.getElementById("vault-open-folder-submit-button").parentNode.parentNode.dispatchEvent({ type: "submit" });
        await flushMicrotasks();
        assert.equal(vaultModal.hidden, true);
        assert.ok(
            openedVaultCalls.some(
                (call) =>
                    call.rawPath === "/home/stefan/TVault" &&
                    call.mustExist === true &&
                    call.seedIfEmpty === false
            )
        );

        // Escape dismisses Manage vaults modal cleanly.
        ribbonVaultButton.dispatchEvent({ type: "click" });
        doc.getElementById("vault-switcher-manage-button").dispatchEvent({ type: "click" });
        assert.equal(vaultModal.hidden, false);
        doc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(vaultModal.hidden, true);
    } finally {
        app.dispose();
    }
});

test("vault folder picker availability follows platformCapabilities.folderPickerSupported independently of desktop window controls", async () => {
    const pickedFolderCalls = [];
    const runScenario = async ({
        folderPickerSupported,
        omitCapabilities = false,
        platform,
        transportKind,
        windowAvailable,
    }) => {
        const doc = createMockDocumentFromIndexHtml();
        const overrides = {
            kind: transportKind,
            async getWindowState() {
                return {
                    available: windowAvailable,
                    decorated: true,
                    frameMode: "native",
                    maximized: false,
                    platform,
                };
            },
            async listVaults() {
                return {
                    activeVaultId: "vlt-1",
                    activeVaultPath: "/tmp/demo-vault",
                    vaults: [
                        {
                            id: "vlt-1",
                            name: "Demo",
                            parentPath: "/tmp",
                            path: "/tmp/demo-vault",
                        },
                    ],
                };
            },
            async pickFolder(initialPath, title) {
                pickedFolderCalls.push({ initialPath, title });
                return "/storage/emulated/0/Documents/Vault";
            },
        };
        if (!omitCapabilities) {
            overrides.getPlatformCapabilities = async () => ({
                externalOpenSupported: transportKind === "tauri",
                fileChooserSupported: transportKind === "tauri",
                folderPickerSupported,
                iosArchitectedUntested: true,
                platform,
                revealInExplorerSupported: windowAvailable,
            });
        }
        const transport = createSkeletonTransport(overrides);

        const app = mountApp({
            documentObject: doc,
            globalObject: {
                addEventListener() {},
                innerHeight: 860,
                innerWidth: 1344,
                removeEventListener() {},
            },
            transport,
        });

        try {
            await app.ready;
            doc.getElementById("ribbon-vault-button").dispatchEvent({ type: "click" });
            await flushMicrotasks();
            doc.getElementById("vault-switcher-manage-button").dispatchEvent({ type: "click" });
            await flushMicrotasks();
            doc.getElementById("vault-open-folder-button").dispatchEvent({ type: "click" });
            await flushMicrotasks();

            const subview = doc.getElementById("vault-manager-subview");
            const browseButton = subview
                .querySelectorAll("button")
                .find((button) => button.textContent.trim() === "Browse");
            if (browseButton) {
                browseButton.dispatchEvent({ type: "click" });
                await flushMicrotasks();
            }
            return {
                hasBrowseButton: Boolean(browseButton),
                inputValue: doc.getElementById("vault-open-folder-input").value,
            };
        } finally {
            app.dispose();
        }
    };

    // Android/mobile target with folderPickerSupported=true shows Browse even when windowState.available=false.
    const androidSupported = await runScenario({
        folderPickerSupported: true,
        platform: "android",
        transportKind: "tauri",
        windowAvailable: false,
    });
    assert.equal(androidSupported.hasBrowseButton, true);
    assert.equal(androidSupported.inputValue, "/storage/emulated/0/Documents/Vault");
    assert.deepEqual(pickedFolderCalls, [{ initialPath: null, title: "Select vault folder" }]);

    // Android/mobile target with folderPickerSupported=false hides Browse cleanly.
    const androidUnsupported = await runScenario({
        folderPickerSupported: false,
        platform: "android",
        transportKind: "tauri",
        windowAvailable: false,
    });
    assert.equal(androidUnsupported.hasBrowseButton, false);

    // HTTP browser transport hides Browse cleanly.
    const browserMode = await runScenario({
        folderPickerSupported: false,
        platform: "browser",
        transportKind: "http",
        windowAvailable: false,
    });
    assert.equal(browserMode.hasBrowseButton, false);

    // Fallback to windowState.available when getPlatformCapabilities is absent in mock transports.
    const fallbackDesktop = await runScenario({
        folderPickerSupported: false,
        omitCapabilities: true,
        platform: "linux",
        transportKind: "tauri",
        windowAvailable: true,
    });
    assert.equal(fallbackDesktop.hasBrowseButton, true);
});

test("File handling Settings tab, binary fallback checkbox, and external_open handoff enforce core isolation", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const appBaseModule = await import("../../plugins/core/app-docs/ui/app-docs.js");
    const externalOpenCalls = [];
    const setHandlerCalls = [];
    let failExternalOpen = false;
    let externalPluginFileViews = null;

    let fileHandlers = [
        {
            availablePlugins: [],
            configuredHandler: null,
            defaultPluginId: null,
            effectiveHandler: "none",
            extension: ".bin",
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
            configuredHandler: "external",
            defaultPluginId: "pdf",
            effectiveHandler: "external",
            extension: ".pdf",
            isBinary: true,
        },
    ];

    const welcomeDetail = {
        backlinks: [],
        file: {
            deleted: [],
            entity: {
                blocks: [
                    makeBlock("text", "tXt1", [
                        { arguments: [{ kind: "quoted", value: "Hello world" }], name: "body" },
                    ]),
                ],
                directive: "document",
                fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                id: WELCOME_ENTITY_ID,
                modified: "2026-12-06T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        outgoingLinks: [],
        rawNom: `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n}\n`,
        relativePath: "Welcome.nom",
        rulesetErrors: [],
        stats: {
            blockCount: 1,
            brokenLinkCount: 0,
            entityCount: 1,
            entityCountsByDirective: { document: 1 },
            linkCount: 0,
        },
        title: "Welcome",
        validation: {
            diagnostics: [],
            entityStatus: { kind: "matched", ruleId: "dOc1", rulesetId: "dOcRulE001" },
            hasErrors: false,
            isConformant: true,
            truncated: false,
        },
    };

    const pluginModules = new Map([["mock-plugin://app-docs/ui/app-docs.js", appBaseModule]]);
    const harness = createSandboxTestHarness({
        baseGlobal: {
            HTMLElement: MockElement,
            customElements: doc.customElements,
        },
        modulesByPluginId: {
            "ext-viewer": {
                activate(context) {
                    externalPluginFileViews = context.shell?.fileViews ?? {};
                },
            },
        },
    });

    const transport = createSkeletonTransport({
        async getActiveSchema() {
            return createDefaultActiveSchema();
        },
        async getEntity() {
            return welcomeDetail;
        },
        async listEntities() {
            return [
                {
                    blockCount: 1,
                    directive: "document",
                    fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                    id: WELCOME_ENTITY_ID,
                    modified: "2026-12-06T00:00:00Z",
                    relativePath: "Welcome.nom",
                    titlePlain: "Welcome",
                },
            ];
        },
        async listFileHandlers() {
            return fileHandlers.map((entry) => ({ ...entry }));
        },
        async listFolders() {
            return ["notes", "notes/daily"];
        },
        async listPlugins() {
            return [
                createAppBasePluginDescriptor(),
                {
                    active: true,
                    description: "External viewer",
                    enabled: true,
                    fileHandlers: [],
                    id: "ext-viewer",
                    name: "External Viewer",
                    origin: "external",
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/ext.js", styles: null, tagName: null },
                    uiSlots: [],
                },
            ];
        },
        async listVaultFiles() {
            return [
                {
                    entityDirective: "document",
                    entityId: WELCOME_ENTITY_ID,
                    fileName: "Welcome.nom",
                    isNom: true,
                    relativePath: "Welcome.nom",
                    sizeBytes: 42,
                },
                {
                    entityDirective: null,
                    entityId: null,
                    fileName: "spec.pdf",
                    isNom: false,
                    relativePath: "notes/daily/spec.pdf",
                    sizeBytes: 1024,
                },
                {
                    entityDirective: null,
                    entityId: null,
                    fileName: "archive.bin",
                    isNom: false,
                    relativePath: "notes/daily/archive.bin",
                    sizeBytes: 2048,
                },
            ];
        },
        async openFileExternally(relativePath) {
            externalOpenCalls.push(relativePath);
            if (failExternalOpen) {
                throw new Error("Opening files externally is not supported in server mode.");
            }
            return null;
        },
        async openVault(rawPath) {
            return {
                entities: await this.listEntities(),
                files: await this.listVaultFiles(),
                folders: await this.listFolders(),
                stats: welcomeDetail.stats,
                vaultPath: rawPath ?? "/tmp/demo-vault",
            };
        },
        async openVaultFile(relativePath) {
            if (relativePath === "notes/daily/spec.pdf") {
                return {
                    detectedType: "PDF document (application/pdf)",
                    extension: ".pdf",
                    fileName: "spec.pdf",
                    folderPath: "notes/daily",
                    kind: "external_open",
                    relativePath,
                    sizeBytes: 1024,
                    syncRules: null,
                };
            }
            return {
                detectedType: "Binary file (.bin)",
                extension: ".bin",
                fileName: "archive.bin",
                folderPath: "notes/daily",
                isKnownExtension: true,
                kind: "binary_unsupported",
                relativePath,
                sizeBytes: 2048,
                syncRules: null,
            };
        },
        async setFileHandler(extension, handler) {
            setHandlerCalls.push({ extension, handler });
            fileHandlers = fileHandlers.map((entry) =>
                entry.extension === extension
                    ? {
                          ...entry,
                          configuredHandler: handler === "auto" ? null : handler,
                          effectiveHandler:
                              handler === "auto"
                                  ? entry.defaultPluginId
                                      ? `plugin:${entry.defaultPluginId}`
                                      : "none"
                                  : handler,
                      }
                    : entry
            );
            return fileHandlers.map((entry) => ({ ...entry }));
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
        await settleSandboxMessages(25);

        // Untrusted external plugin must NOT receive setAlwaysOpenExternally helper.
        assert.ok(externalPluginFileViews !== null);
        assert.equal(externalPluginFileViews.setAlwaysOpenExternally, undefined);

        // Open Settings -> File handling tab and update .pdf handler to "none".
        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        doc.getElementById("settings-tab-file-handling").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(doc.getElementById("settings-active-title").textContent, "File handling");
        assert.equal(doc.getElementById("settings-pane-file-handling").hidden, false);
        const fileHandlingContainer = doc.getElementById("file-handling-list-container");
        const pdfSelect = fileHandlingContainer.querySelector(
            'select[data-extension=".pdf"]'
        );
        assert.ok(pdfSelect, "File handling tab must render .pdf dropdown");
        assert.equal(pdfSelect.value, "external");

        pdfSelect.value = "none";
        pdfSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.deepEqual(setHandlerCalls[0], { extension: ".pdf", handler: "none" });
        doc.getElementById("settings-close-button").dispatchEvent({ type: "click" });

        // Clicking an external_open file in the explorer launches externally WITHOUT replacing the open .nom note.
        const treeButtons = doc
            .getElementById("document-list")
            .querySelectorAll("[data-vault-file-path]");
        const pdfTreeButton = treeButtons.find(
            (button) => button.getAttribute("data-vault-file-path") === "notes/daily/spec.pdf"
        );
        const binTreeButton = treeButtons.find(
            (button) => button.getAttribute("data-vault-file-path") === "notes/daily/archive.bin"
        );
        assert.ok(pdfTreeButton && binTreeButton, "file tree must list spec.pdf and archive.bin");

        pdfTreeButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.deepEqual(externalOpenCalls, ["notes/daily/spec.pdf"]);
        const latestToast = doc.querySelectorAll(".tile-toast-message").at(-1);
        assert.equal(latestToast?.textContent, "Opened spec.pdf externally.");
        assert.equal(
            doc.getElementById("vault-file-pane").hidden,
            true,
            "successful external_open must keep the active .nom document open"
        );

        // When external launch fails (e.g., server HTTP mode), display binary fallback with checked Always open externally.
        failExternalOpen = true;
        pdfTreeButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(doc.getElementById("vault-file-pane").hidden, false);
        const fallbackCheckbox = doc
            .getElementById("binary-fallback-pane")
            .querySelector('[data-action="always-open-externally"]');
        assert.ok(fallbackCheckbox, "failed external_open fallback must show Always open externally");
        assert.equal(fallbackCheckbox.checked, true);
        assert.ok(
            doc.getElementById("binary-fallback-pane").textContent.includes("notes/daily"),
            "fallback card must show full parent folder path"
        );

        // Opening a binary fallback file and toggling Always open externally persists external / auto cleanly.
        binTreeButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const binCheckbox = doc
            .getElementById("binary-fallback-pane")
            .querySelector('[data-action="always-open-externally"]');
        assert.ok(binCheckbox);
        assert.equal(binCheckbox.checked, false);
        binCheckbox.checked = true;
        binCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.deepEqual(setHandlerCalls[setHandlerCalls.length - 1], {
            extension: ".bin",
            handler: "external",
        });

        binCheckbox.checked = false;
        binCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.deepEqual(setHandlerCalls[setHandlerCalls.length - 1], {
            extension: ".bin",
            handler: "auto",
        });
    } finally {
        app.dispose();
    }
});

test("startup with no selected vault opens Manage vaults dialog in Obsidian-style required mode and supports create or open folder", async () => {
    const createEmptySnapshot = (vaultPath) => ({
        entities: [],
        files: [],
        folders: [],
        stats: {
            blockCount: 0,
            brokenLinkCount: 0,
            entityCount: 0,
            entityCountsByDirective: {},
            linkCount: 0,
        },
        vaultPath,
    });

    // Sub-case 1: Fresh install -> modal opens automatically, blocks dismissal, and creating a vault activates workspace.
    const docCreate = createMockDocumentFromIndexHtml();
    const createOpenCalls = [];
    const createdVaults = [];
    const createTransport = createSkeletonTransport({
        async createVault(parentPath, vaultName, seedIfEmpty) {
            const created = {
                id: "vlt-created-1",
                name: vaultName,
                parentPath,
                path: `${parentPath}/${vaultName}`,
            };
            createdVaults.push({ ...created, seedIfEmpty });
            return {
                activeVaultChanged: true,
                registry: {
                    activeVaultId: created.id,
                    activeVaultPath: created.path,
                    vaults: [created],
                },
                snapshot: createEmptySnapshot(created.path),
                vault: created,
            };
        },
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                health: "ready",
                mode: "local_vault",
                vaultPath: null,
                vaultState: "closed",
            };
        },
        async listVaults() {
            const latest = createdVaults[createdVaults.length - 1] ?? null;
            return {
                activeVaultId: latest ? latest.id : null,
                activeVaultPath: latest ? latest.path : null,
                vaults: createdVaults.map(({ id, name, parentPath, path }) => ({
                    id,
                    name,
                    parentPath,
                    path,
                })),
            };
        },
        async openVault(rawPath, seedIfEmpty, mustExist) {
            createOpenCalls.push({ mustExist, rawPath, seedIfEmpty });
            return createEmptySnapshot(rawPath ?? "/unexpected");
        },
    });
    const appCreate = mountApp({
        documentObject: docCreate,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport: createTransport,
    });
    try {
        await appCreate.ready;
        await flushMicrotasks();

        assert.equal(
            createOpenCalls.length,
            0,
            "fresh startup with no selected vault must not auto-create or open a hidden default vault"
        );
        const vaultModal = docCreate.getElementById("vault-modal");
        assert.equal(vaultModal.hidden, false, "Manage vaults modal must open automatically");
        assert.equal(vaultModal.classList.contains("vault-modal-required"), true);
        assert.equal(vaultModal.getAttribute("data-vault-required"), "true");
        assert.equal(docCreate.getElementById("ribbon-vault-button").title, "Switch vault");

        // Backdrop click and Escape on overview must not dismiss required vault selection.
        vaultModal.dispatchEvent({ type: "click" });
        docCreate.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(vaultModal.hidden, false, "required Manage vaults modal must stay open");

        // Escape inside Create sub-view returns to overview instead of closing the modal.
        docCreate.getElementById("vault-create-open-button").dispatchEvent({ type: "click" });
        assert.equal(docCreate.getElementById("vault-manager-subview").hidden, false);
        docCreate.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(docCreate.getElementById("vault-manager-subview").hidden, true);
        assert.equal(docCreate.getElementById("vault-manager-overview").hidden, false);
        assert.equal(vaultModal.hidden, false);

        // Creating a vault activates it and closes the modal.
        docCreate.getElementById("vault-create-open-button").dispatchEvent({ type: "click" });
        docCreate.getElementById("vault-create-name-input").value = "Personal";
        docCreate.getElementById("vault-create-location-input").value = "/home/stefan/Vaults";
        docCreate
            .getElementById("vault-create-submit-button")
            .parentNode.parentNode.dispatchEvent({ type: "submit" });
        await flushMicrotasks();

        assert.equal(vaultModal.hidden, true);
        assert.equal(vaultModal.classList.contains("vault-modal-required"), false);
        assert.equal(vaultModal.getAttribute("data-vault-required"), null);
        assert.equal(
            docCreate.getElementById("ribbon-vault-button").title,
            "Switch vault (Current: Personal)"
        );
    } finally {
        appCreate.dispose();
    }

    // Sub-case 2: Fresh install -> user opens an existing folder as vault.
    const docOpen = createMockDocumentFromIndexHtml();
    const openedCalls = [];
    let openedPath = null;
    const openTransport = createSkeletonTransport({
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                health: "ready",
                mode: "local_vault",
                vaultPath: null,
                vaultState: "closed",
            };
        },
        async listVaults() {
            return {
                activeVaultId: openedPath ? "vlt-existing" : null,
                activeVaultPath: openedPath,
                vaults: openedPath
                    ? [
                          {
                              id: "vlt-existing",
                              name: "ExistingNotes",
                              parentPath: "/home/stefan",
                              path: openedPath,
                          },
                      ]
                    : [],
            };
        },
        async openVault(rawPath, seedIfEmpty, mustExist) {
            openedCalls.push({ mustExist, rawPath, seedIfEmpty });
            openedPath = rawPath;
            return createEmptySnapshot(rawPath);
        },
    });
    const appOpen = mountApp({
        documentObject: docOpen,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport: openTransport,
    });
    try {
        await appOpen.ready;
        await flushMicrotasks();

        const vaultModal = docOpen.getElementById("vault-modal");
        assert.equal(vaultModal.hidden, false);
        assert.equal(openedCalls.length, 0);

        docOpen.getElementById("vault-open-folder-button").dispatchEvent({ type: "click" });
        docOpen.getElementById("vault-open-folder-input").value = "/home/stefan/ExistingNotes";
        docOpen
            .getElementById("vault-open-folder-submit-button")
            .parentNode.parentNode.dispatchEvent({ type: "submit" });
        await flushMicrotasks();

        assert.deepEqual(openedCalls, [
            { mustExist: true, rawPath: "/home/stefan/ExistingNotes", seedIfEmpty: false },
        ]);
        assert.equal(vaultModal.hidden, true);
        assert.equal(vaultModal.classList.contains("vault-modal-required"), false);
        assert.equal(
            docOpen.getElementById("ribbon-vault-button").title,
            "Switch vault (Current: ExistingNotes)"
        );
    } finally {
        appOpen.dispose();
    }
});

test("startup opens saved active vault when present and opens required Manage vaults dialog when missing or closed", async () => {
    const createEmptySnapshot = (vaultPath) => ({
        entities: [],
        files: [],
        folders: [],
        stats: {
            blockCount: 0,
            brokenLinkCount: 0,
            entityCount: 0,
            entityCountsByDirective: {},
            linkCount: 0,
        },
        vaultPath,
    });

    // Sub-case 1: Saved active vault exists on disk -> opens directly without modal.
    const docSaved = createMockDocumentFromIndexHtml();
    const savedOpenCalls = [];
    let savedActivePath = null;
    const savedTransport = createSkeletonTransport({
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                health: "ready",
                mode: "local_vault",
                vaultPath: null,
                vaultState: "closed",
            };
        },
        async listVaults() {
            return {
                activeVaultId: "vlt-notes",
                activeVaultPath: savedActivePath,
                vaults: [
                    {
                        id: "vlt-notes",
                        name: "Notes",
                        parentPath: "/home/stefan",
                        path: "/home/stefan/Notes",
                    },
                ],
            };
        },
        async openVault(rawPath, seedIfEmpty, mustExist) {
            savedOpenCalls.push({ mustExist, rawPath, seedIfEmpty });
            savedActivePath = rawPath;
            return createEmptySnapshot(rawPath);
        },
    });
    const appSaved = mountApp({
        documentObject: docSaved,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport: savedTransport,
    });
    try {
        await appSaved.ready;
        await flushMicrotasks();

        assert.deepEqual(savedOpenCalls, [
            { mustExist: true, rawPath: "/home/stefan/Notes", seedIfEmpty: false },
        ]);
        assert.equal(docSaved.getElementById("vault-modal").hidden, true);
        assert.equal(
            docSaved.getElementById("ribbon-vault-button").title,
            "Switch vault (Current: Notes)"
        );
    } finally {
        appSaved.dispose();
    }

    // Sub-case 2: Saved active vault is missing -> opens Manage vaults without marking missing vault active,
    // allows picking another vault, and re-opens required dialog on external vault_closed.
    const docMissing = createMockDocumentFromIndexHtml();
    const subscribers = new Set();
    let currentOpenPath = null;
    const missingTransport = createSkeletonTransport({
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                eventSeq: 0,
                health: "ready",
                mode: "local_vault",
                vaultEpoch: 0,
                vaultPath: null,
                vaultState: "closed",
            };
        },
        async listEntities() {
            return [];
        },
        async listFolders() {
            return [];
        },
        async listVaultFiles() {
            return [];
        },
        async listVaults() {
            return {
                activeVaultId: currentOpenPath === "/home/stefan/Archive" ? "vlt-archive" : "vlt-missing",
                activeVaultPath: currentOpenPath,
                vaults: [
                    {
                        id: "vlt-missing",
                        name: "DeletedVault",
                        parentPath: "/home/stefan",
                        path: "/home/stefan/DeletedVault",
                    },
                    {
                        id: "vlt-archive",
                        name: "Archive",
                        parentPath: "/home/stefan",
                        path: "/home/stefan/Archive",
                    },
                ],
            };
        },
        async openVault(rawPath) {
            if (rawPath === "/home/stefan/DeletedVault") {
                throw new Error("Vault directory was not found.");
            }
            currentOpenPath = rawPath;
            return createEmptySnapshot(rawPath);
        },
        subscribeEvents(handler) {
            subscribers.add(handler);
            return () => subscribers.delete(handler);
        },
    });
    const appMissing = mountApp({
        documentObject: docMissing,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport: missingTransport,
    });
    try {
        await appMissing.ready;
        await flushMicrotasks();

        const vaultModal = docMissing.getElementById("vault-modal");
        assert.equal(vaultModal.hidden, false);
        assert.equal(vaultModal.getAttribute("data-vault-required"), "true");
        assert.equal(
            docMissing.getElementById("ribbon-vault-button").title,
            "Switch vault",
            "missing vault must not be displayed as active"
        );
        const rows = docMissing.getElementById("vault-manager-list").querySelectorAll(".vault-list-row");
        assert.equal(rows.length, 2);
        assert.equal(
            rows[0].classList.contains("vault-list-row-active"),
            false,
            "stale saved active vault must not highlight active when no vault is open"
        );

        // Selecting a valid vault from the sidebar opens it and dismisses the required modal.
        rows[1].querySelector(".vault-list-item-btn").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(vaultModal.hidden, true);
        assert.equal(vaultModal.getAttribute("data-vault-required"), null);
        assert.equal(
            docMissing.getElementById("ribbon-vault-button").title,
            "Switch vault (Current: Archive)"
        );

        // External vault_closed opens Manage vaults in required mode; subsequent vault_opened closes it.
        currentOpenPath = null;
        for (const handler of subscribers) {
            handler({
                event: { previousVaultPath: "/home/stefan/Archive", type: "vault_closed" },
                seq: 1,
                source: "api",
                vaultEpoch: 2,
            });
        }
        await flushMicrotasks();
        assert.equal(vaultModal.hidden, false);
        assert.equal(vaultModal.getAttribute("data-vault-required"), "true");

        currentOpenPath = "/home/stefan/Archive";
        for (const handler of subscribers) {
            handler({
                event: {
                    stats: createEmptySnapshot("/home/stefan/Archive").stats,
                    vaultId: "vlt-archive",
                    vaultPath: "/home/stefan/Archive",
                    type: "vault_opened",
                },
                seq: 2,
                source: "api",
                vaultEpoch: 3,
            });
        }
        await flushMicrotasks();
        assert.equal(vaultModal.hidden, true);
        assert.equal(vaultModal.getAttribute("data-vault-required"), null);
    } finally {
        appMissing.dispose();
    }
});

test("vault view handles Windows backslash paths, guards double-submits and disposal, and hides reveal in explorer when unsupported", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const openedMenus = [];
    const notifications = [];
    const createCalls = [];
    const renameCalls = [];
    const moveCalls = [];
    const openVaultCalls = [];
    const activatedSnapshots = [];

    let resolveCreate = null;
    let resolveOpen = null;
    let resolveRename = null;
    let resolveMove = null;

    const createContextMenuStub = () => ({
        close() {},
        containsNode() {
            return false;
        },
        dispose() {},
        isOpen() {
            return false;
        },
        open(clientX, clientY, items) {
            openedMenus.push({ clientX, clientY, items });
        },
    });

    const queryVaultElements = (documentObject) => ({
        ribbonVaultButton: documentObject.getElementById("ribbon-vault-button"),
        vaultCreateOpenButton: documentObject.getElementById("vault-create-open-button"),
        vaultLanguageSelect: documentObject.getElementById("vault-language-select"),
        vaultLogoHost: documentObject.getElementById("vault-logo-host"),
        vaultManagerList: documentObject.getElementById("vault-manager-list"),
        vaultManagerOverview: documentObject.getElementById("vault-manager-overview"),
        vaultManagerSubview: documentObject.getElementById("vault-manager-subview"),
        vaultManagerVersion: documentObject.getElementById("vault-manager-version"),
        vaultModal: documentObject.getElementById("vault-modal"),
        vaultOpenFolderButton: documentObject.getElementById("vault-open-folder-button"),
        vaultSwitcherPopover: documentObject.getElementById("vault-switcher-popover"),
    });

    const addListener = (target, eventName, handler, capture = false) => {
        target?.addEventListener?.(eventName, handler, capture);
    };

    const windowsVault = {
        id: "vlt-win",
        name: "WinVault",
        parentPath: "C:\\Users\\Stefan\\Vaults",
        path: "C:\\Users\\Stefan\\Vaults\\WinVault",
    };

    const controller = createVaultViewController({
        addListener,
        contextMenu: createContextMenuStub(),
        documentObject: doc,
        elements: queryVaultElements(doc),
        globalObject: { addEventListener() {}, removeEventListener() {} },
        onLanguageChange() {},
        onNotify(message, tone) {
            notifications.push({ message, tone });
        },
        onOpenVault(rawPath) {
            openVaultCalls.push(rawPath);
            return new Promise((resolve) => {
                resolveOpen = resolve;
            });
        },
        async onVaultActivated(snapshot, statusMessage) {
            activatedSnapshots.push({ snapshot, statusMessage });
        },
    });

    controller.setTransport({
        kind: "tauri",
        async createVault(parentPath, vaultName, seedIfEmpty) {
            createCalls.push({ parentPath, seedIfEmpty, vaultName });
            return new Promise((resolve) => {
                resolveCreate = resolve;
            });
        },
        async getPlatformCapabilities() {
            return {
                externalOpenSupported: true,
                fileChooserSupported: true,
                folderPickerSupported: false,
                iosArchitectedUntested: true,
                platform: "android",
                revealInExplorerSupported: false,
            };
        },
        async listVaults() {
            return {
                activeVaultId: windowsVault.id,
                activeVaultPath: windowsVault.path,
                vaults: [windowsVault],
            };
        },
        async moveVault(vaultId, destination) {
            moveCalls.push({ destination, vaultId });
            return new Promise((resolve) => {
                resolveMove = resolve;
            });
        },
        async renameVault(vaultId, nextName) {
            renameCalls.push({ nextName, vaultId });
            return new Promise((resolve) => {
                resolveRename = resolve;
            });
        },
    });

    await flushMicrotasks();

    // 1. Windows path short name in ribbon tooltip and default parent in Create subview.
    controller.setVaultPath("C:\\Users\\Stefan\\Vaults\\MyWinNotes\\");
    assert.equal(
        doc.getElementById("ribbon-vault-button").title,
        "Switch vault (Current: MyWinNotes)",
        "ribbon tooltip must extract short vault name from Windows backslash path"
    );
    controller.openVaultManager();
    await flushMicrotasks();

    // After refreshVaults(), active vault is WinVault with backslash path.
    doc.getElementById("vault-create-open-button").click();
    const createLocationInput = doc.getElementById("vault-create-location-input");
    assert.equal(createLocationInput.value, "C:\\Users\\Stefan\\Vaults");
    const createNameInput = doc.getElementById("vault-create-name-input");
    createNameInput.value = "SecondVault";
    createNameInput.dispatchEvent({ type: "input" });
    assert.ok(
        doc
            .getElementById("vault-manager-subview")
            .textContent.includes("Target folder: C:\\Users\\Stefan\\Vaults\\SecondVault"),
        "Windows path preview must join using backslash cleanly"
    );

    // 2. Double-submitting Create while in flight sends only one createVault IPC call.
    const createForm = doc.getElementById("vault-create-submit-button").parentNode.parentNode;
    createForm.dispatchEvent({ type: "submit" });
    createForm.dispatchEvent({ type: "submit" });
    assert.equal(createCalls.length, 1, "double-submitting Create must be guarded by in-flight flag");
    resolveCreate({
        activeVaultChanged: true,
        registry: { activeVaultId: "vlt-2", activeVaultPath: "C:\\Users\\Stefan\\Vaults\\SecondVault", vaults: [windowsVault] },
        snapshot: { entities: [], files: [], folders: [], stats: {}, vaultPath: "C:\\Users\\Stefan\\Vaults\\SecondVault" },
        vault: { id: "vlt-2", name: "SecondVault", parentPath: "C:\\Users\\Stefan\\Vaults", path: "C:\\Users\\Stefan\\Vaults\\SecondVault" },
    });
    await flushMicrotasks();
    assert.equal(activatedSnapshots.length, 1);

    // 3. Context menu hides "Reveal vault in system explorer" when revealInExplorerSupported is false
    //    and leaves no duplicate adjacent separators.
    controller.openVaultManager();
    await flushMicrotasks();
    const menuBtn = doc.getElementById("vault-manager-list").querySelector(".vault-list-item-menu-btn");
    menuBtn.click();
    const lastMenu = openedMenus[openedMenus.length - 1];
    assert.ok(lastMenu, "context menu must open");
    const labels = lastMenu.items.filter((item) => item.type !== "separator").map((item) => item.label);
    assert.equal(
        labels.includes("Reveal vault in system explorer"),
        false,
        "Reveal vault in system explorer must be hidden when revealInExplorerSupported is false"
    );
    for (let i = 1; i < lastMenu.items.length; i += 1) {
        assert.equal(
            lastMenu.items[i - 1].type === "separator" && lastMenu.items[i].type === "separator",
            false,
            "hiding reveal option must not leave consecutive separators"
        );
    }

    // 4. Double-submitting Open, Rename, and Move sends only one request each.
    doc.getElementById("vault-open-folder-button").click();
    doc.getElementById("vault-open-folder-input").value = "C:\\Users\\Stefan\\Existing";
    const openForm = doc.getElementById("vault-open-folder-submit-button").parentNode.parentNode;
    openForm.dispatchEvent({ type: "submit" });
    openForm.dispatchEvent({ type: "submit" });
    assert.equal(openVaultCalls.length, 1, "double-submitting Open must be guarded");
    resolveOpen(null);
    await flushMicrotasks();

    // Trigger Rename from context menu
    const renameItem = lastMenu.items.find((item) => item.label === "Rename vault...");
    renameItem.onSelect();
    doc.getElementById("vault-rename-input").value = "RenamedWin";
    const renameForm = doc.getElementById("vault-rename-submit-button").parentNode.parentNode;
    renameForm.dispatchEvent({ type: "submit" });
    renameForm.dispatchEvent({ type: "submit" });
    assert.equal(renameCalls.length, 1, "double-submitting Rename must be guarded");
    resolveRename({
        activeVaultChanged: false,
        registry: { activeVaultId: windowsVault.id, activeVaultPath: windowsVault.path, vaults: [windowsVault] },
        snapshot: null,
        vault: { ...windowsVault, name: "RenamedWin" },
    });
    await flushMicrotasks();

    // Trigger Move and dispose controller mid-flight -> post-await continuation must abort cleanly!
    const moveItem = lastMenu.items.find((item) => item.label === "Move vault...");
    moveItem.onSelect();
    doc.getElementById("vault-move-location-input").value = "D:\\Archive\\";
    const moveForm = doc.getElementById("vault-move-submit-button").parentNode.parentNode;
    moveForm.dispatchEvent({ type: "submit" });
    moveForm.dispatchEvent({ type: "submit" });
    assert.equal(moveCalls.length, 1, "double-submitting Move must be guarded");

    const notificationsBeforeDispose = notifications.length;
    controller.dispose();
    resolveMove({
        activeVaultChanged: true,
        registry: { activeVaultId: windowsVault.id, activeVaultPath: "D:\\Archive\\WinVault", vaults: [windowsVault] },
        snapshot: { entities: [], files: [], folders: [], stats: {}, vaultPath: "D:\\Archive\\WinVault" },
        vault: { ...windowsVault, path: "D:\\Archive\\WinVault" },
    });
    await flushMicrotasks();
    assert.equal(
        activatedSnapshots.length,
        1,
        "disposed vault controller must abort post-await onVaultActivated"
    );
    assert.equal(
        notifications.length,
        notificationsBeforeDispose,
        "disposed vault controller must not emit post-await notifications"
    );
});

test("settings controller supports dispose(), guards post-await continuations, null-checks transport on server toggle, and avoids TDZ on tab/section updates", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const notifications = [];
    let pluginsChangedCalls = 0;
    let resolveSetPluginEnabled = null;

    const elements = {
        externalPluginsWarningCancel: doc.getElementById("external-plugins-warning-cancel"),
        externalPluginsWarningConfirm: doc.getElementById("external-plugins-warning-confirm"),
        externalPluginsWarningModal: doc.getElementById("external-plugins-warning-modal"),
        externalPluginsWarningPath: doc.getElementById("external-plugins-warning-path"),
        fileHandlingListContainer: doc.getElementById("file-handling-list-container"),
        pluginsListContainer: doc.getElementById("plugins-list-container"),
        ribbonSettingsButton: doc.getElementById("ribbon-settings-button"),
        serverAutoStartCheckbox: doc.getElementById("server-autostart-checkbox"),
        serverBindForm: doc.getElementById("server-bind-form"),
        serverBindInput: doc.getElementById("server-bind-input"),
        serverControlsSection: doc.getElementById("server-controls-section"),
        serverMcpUrlLabel: doc.getElementById("server-mcp-url-label"),
        serverRemoteVaultSwitchCheckbox: doc.getElementById("server-remote-vault-switch-checkbox"),
        serverRemoteVaultSwitchRow: doc.getElementById("server-remote-vault-switch-row"),
        serverStatusBadge: doc.getElementById("server-status-badge"),
        serverToggleButton: doc.getElementById("server-toggle-button"),
        serverUnavailableNote: doc.getElementById("server-unavailable-note"),
        settingsActiveTitle: doc.getElementById("settings-active-title"),
        settingsCloseButton: doc.getElementById("settings-close-button"),
        settingsCoreNavList: doc.getElementById("settings-core-nav-list"),
        settingsModal: doc.getElementById("settings-modal"),
        settingsPaneAppearance: doc.getElementById("settings-pane-appearance"),
        settingsPaneFileHandling: doc.getElementById("settings-pane-file-handling"),
        settingsPanePlugins: doc.getElementById("settings-pane-plugins"),
        settingsPaneServer: doc.getElementById("settings-pane-server"),
        settingsPluginNavList: doc.getElementById("settings-plugin-nav-list"),
        settingsPluginNavSection: doc.getElementById("settings-plugin-nav-section"),
        settingsPluginPanes: doc.getElementById("settings-plugin-panes"),
        settingsResetWorkspaceStateButton: doc.getElementById("settings-reset-workspace-state-button"),
        settingsRestoreWorkspaceStateCheckbox: doc.getElementById("settings-restore-workspace-state-checkbox"),
        settingsTabAppearance: doc.getElementById("settings-tab-appearance"),
        settingsTabFileHandling: doc.getElementById("settings-tab-file-handling"),
        settingsTabPlugins: doc.getElementById("settings-tab-plugins"),
        settingsTabServer: doc.getElementById("settings-tab-server"),
        settingsThemeSelect: doc.getElementById("settings-theme-select"),
        settingsWindowFrameRow: doc.getElementById("settings-window-frame-row"),
        settingsWindowFrameSelect: doc.getElementById("settings-window-frame-select"),
    };

    const controller = createShellSettingsController({
        addListener(target, eventName, handler, capture = false) {
            target?.addEventListener?.(eventName, handler, capture);
        },
        documentObject: doc,
        elements,
        onNotify(message, tone) {
            notifications.push({ message, tone });
        },
        async onPluginsChanged() {
            pluginsChangedCalls += 1;
        },
        onThemeChange() {},
        async onWindowFrameChange() {},
    });

    assert.equal(typeof controller.dispose, "function", "settingsController must expose dispose()");

    const samplePlugin = {
        active: true,
        description: "PDF",
        enabled: true,
        id: "pdf",
        name: "PDF viewer",
        origin: "core",
        required: false,
        riskLevel: "high",
        status: "active",
        uiSlots: [],
        wasmMode: "optional",
    };

    controller.setTransport({
        async getServerStatus() {
            return {
                allowRemoteVaultSwitch: false,
                autoStart: false,
                bindAddress: "127.0.0.1:3847",
                listenAddress: null,
                mcpEnabled: true,
                mcpUrl: null,
                mode: "embedded",
                state: "stopped",
            };
        },
        async listPlugins() {
            return [samplePlugin];
        },
        async setPluginEnabled() {
            return new Promise((resolve) => {
                resolveSetPluginEnabled = resolve;
            });
        },
        async startServer() {
            return { mode: "embedded", state: "running" };
        },
        async stopServer() {
            return { mode: "embedded", state: "stopped" };
        },
    });

    // Load embedded server status, then clear transport and click toggle -> must NOT throw!
    await controller.refreshServerStatus();
    controller.setTransport(null);
    elements.serverToggleButton.click();
    await flushMicrotasks();
    assert.equal(
        notifications.filter((entry) => entry.tone === "error").length,
        0,
        "handleToggleEmbeddedServer must guard null state.transport without emitting error"
    );

    // Re-attach transport, trigger plugin enable toggle, then dispose mid-flight.
    controller.setTransport({
        async listPlugins() {
            return [samplePlugin];
        },
        async setPluginEnabled() {
            return new Promise((resolve) => {
                resolveSetPluginEnabled = resolve;
            });
        },
    });
    controller.openSettings("plugins");
    await flushMicrotasks();
    const pdfCard = doc.querySelector('[data-plugin-id="pdf"]');
    assert.ok(pdfCard);
    const toggleBtn = pdfCard.querySelector('[data-action="toggle-plugin-enabled"]');
    assert.ok(toggleBtn);
    toggleBtn.click();
    assert.ok(resolveSetPluginEnabled, "setPluginEnabled must be in flight");

    controller.dispose();
    assert.equal(elements.settingsModal.hidden, true, "dispose() must close settings modal");
    resolveSetPluginEnabled({ ...samplePlugin, active: false, enabled: false, status: "disabled" });
    await flushMicrotasks();
    assert.equal(
        pluginsChangedCalls,
        0,
        "disposed settingsController must not invoke onPluginsChanged after in-flight await resolves"
    );

    // Clicking ribbon settings button after dispose() must not reopen settings modal.
    elements.ribbonSettingsButton.click();
    assert.equal(
        elements.settingsModal.hidden,
        true,
        "dispose() must detach listeners so ribbon settings click no longer opens modal"
    );
});

test("createVault, moveVault, and renameVault route through openingVaultPath guard so async vault_closed from outgoing vault cannot abort activation", async () => {
    const doc = createMockDocumentFromIndexHtml();
    let coreEventHandler = null;
    let activeVaultId = "vlt-a";
    let activeVaultPath = "/vaults/Alpha";
    let vaultEpoch = 1;
    let eventSeq = 1;
    const vaults = [
        { id: "vlt-a", name: "Alpha", parentPath: "/vaults", path: "/vaults/Alpha" },
    ];
    let pendingRuntimeResolve = null;

    const buildRegistry = () => ({
        activeVaultId,
        activeVaultPath,
        vaults: structuredClone(vaults),
    });
    const buildSnapshot = (vaultPath) => ({
        entities: [],
        files: [],
        folders: [],
        stats: {
            blockCount: 0,
            brokenLinkCount: 0,
            entityCount: 0,
            entityCountsByDirective: {},
            linkCount: 0,
        },
        vaultPath,
    });

    const transport = createSkeletonTransport({
        async createVault(parentPath, vaultName) {
            const previousPath = activeVaultPath;
            const created = {
                id: "vlt-b",
                name: vaultName,
                parentPath,
                path: `${parentPath}/${vaultName}`,
            };
            vaults.push(created);
            activeVaultId = created.id;
            activeVaultPath = created.path;
            vaultEpoch += 1;
            eventSeq += 1;
            // Emit outgoing Vault A vault_closed asynchronously while createVault is returning!
            coreEventHandler?.({
                event: { previousVaultPath: previousPath, type: "vault_closed" },
                seq: eventSeq,
                source: "core",
                vaultEpoch,
            });
            return {
                activeVaultChanged: true,
                registry: buildRegistry(),
                snapshot: buildSnapshot(created.path),
                vault: structuredClone(created),
            };
        },
        async getRuntimeStatus() {
            if (pendingRuntimeResolve === "hold") {
                return new Promise((resolve) => {
                    pendingRuntimeResolve = () =>
                        resolve({
                            applicationName: "Stratomicon",
                            coreVersion: "0.4.2",
                            eventSeq,
                            health: "ready",
                            mode: "local_vault",
                            vaultEpoch,
                            vaultPath: activeVaultPath,
                            vaultState: "open",
                        });
                });
            }
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.4.2",
                eventSeq,
                health: "ready",
                mode: "local_vault",
                vaultEpoch,
                vaultPath: activeVaultPath,
                vaultState: "open",
            };
        },
        async listVaults() {
            return buildRegistry();
        },
        async moveVault(vaultId, newParentPath) {
            const target = vaults.find((entry) => entry.id === vaultId);
            const previousPath = target.path;
            target.parentPath = newParentPath;
            target.path = `${newParentPath}/${target.name}`;
            activeVaultPath = target.path;
            vaultEpoch += 1;
            eventSeq += 1;
            const closeSeq = eventSeq;
            const closeEpoch = vaultEpoch;
            queueMicrotask(() => {
                coreEventHandler?.({
                    event: { previousVaultPath: previousPath, type: "vault_closed" },
                    seq: closeSeq,
                    source: "core",
                    vaultEpoch: closeEpoch,
                });
            });
            return {
                activeVaultChanged: true,
                registry: buildRegistry(),
                snapshot: buildSnapshot(target.path),
                vault: structuredClone(target),
            };
        },
        async openVault(rawPath) {
            activeVaultPath = rawPath ?? activeVaultPath;
            return buildSnapshot(activeVaultPath);
        },
        async renameVault(vaultId, newName) {
            const target = vaults.find((entry) => entry.id === vaultId);
            const previousPath = target.path;
            target.name = newName;
            target.path = `${target.parentPath}/${newName}`;
            activeVaultPath = target.path;
            vaultEpoch += 1;
            eventSeq += 1;
            const closeSeq = eventSeq;
            const closeEpoch = vaultEpoch;
            queueMicrotask(() => {
                coreEventHandler?.({
                    event: { previousVaultPath: previousPath, type: "vault_closed" },
                    seq: closeSeq,
                    source: "core",
                    vaultEpoch: closeEpoch,
                });
            });
            return {
                activeVaultChanged: true,
                registry: buildRegistry(),
                snapshot: buildSnapshot(target.path),
                vault: structuredClone(target),
            };
        },
        subscribeEvents(handler) {
            coreEventHandler = handler;
            return () => {
                coreEventHandler = null;
            };
        },
    });

    let coreShell = null;
    const vaultOpenedPaths = [];
    const transportWithProbe = {
        ...transport,
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "vault-probe",
                    name: "Vault probe",
                    origin: "core",
                    permissions: ["file:read"],
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/probe.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            id: "probe-main",
                            placement: "top",
                            region: "window",
                            title: "Probe",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
            ];
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };

    const app = mountApp({
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        importPluginModule: async () => ({
            activate(context) {
                coreShell = context.shell;
                context.shell.registerWindowType({
                    default: true,
                    id: "vault-probe:probe-main",
                    mount() {},
                    title: "Probe",
                    windowMode: "multi",
                });
                context.shell.on("vault:opened", (snapshot) => {
                    vaultOpenedPaths.push(snapshot?.vaultPath ?? null);
                });
                return { dispose() {} };
            },
        }),
        transport: transportWithProbe,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const ribbonVaultBtn = doc.getElementById("ribbon-vault-button");
        const vaultModal = doc.getElementById("vault-modal");
        assert.equal(ribbonVaultBtn.title, "Switch vault (Current: Alpha)");
        assert.deepEqual(vaultOpenedPaths, ["/vaults/Alpha"]);

        // 1. Create new vault while getRuntimeStatus holds mid-activation and Vault A vault_closed fires.
        ribbonVaultBtn.click();
        await flushMicrotasks();
        doc.getElementById("vault-switcher-manage-button").click();
        await flushMicrotasks();
        doc.getElementById("vault-create-open-button").click();
        doc.getElementById("vault-create-name-input").value = "Beta";
        doc.getElementById("vault-create-location-input").value = "/vaults";
        pendingRuntimeResolve = "hold";
        doc.getElementById("vault-create-submit-button").parentNode.parentNode.dispatchEvent({
            type: "submit",
        });
        await flushMicrotasks();
        assert.equal(typeof pendingRuntimeResolve, "function");
        // Emit another delayed vault_closed for Alpha while Beta's activateVaultSnapshot is awaiting Promise.all.
        eventSeq += 1;
        coreEventHandler({
            event: { previousVaultPath: "/vaults/Alpha", type: "vault_closed" },
            seq: eventSeq,
            source: "core",
            vaultEpoch,
        });
        pendingRuntimeResolve();
        pendingRuntimeResolve = null;
        await flushMicrotasks();
        await flushMicrotasks();
        assert.equal(vaultModal.hidden, true, "createVault must close modal after activation completes");
        assert.equal(
            ribbonVaultBtn.title,
            "Switch vault (Current: Beta)",
            "async vault_closed for Alpha must NOT abort or wipe Beta activation on createVault"
        );
        assert.equal(
            coreShell.getVaultSnapshot()?.vaultPath,
            "/vaults/Beta",
            "state.vaultSnapshot must remain /vaults/Beta after createVault"
        );
        assert.ok(
            vaultOpenedPaths.includes("/vaults/Beta"),
            "activateVaultSnapshot must complete and emit vault:opened for /vaults/Beta"
        );
        assert.equal(
            (doc.getElementById("toast-host")?.textContent ?? "").includes("Vault closed."),
            false,
            "createVault must not trigger spurious Vault closed notification"
        );

        // 2. Rename active vault Beta -> Gamma while async vault_closed for Beta arrives during activation.
        ribbonVaultBtn.click();
        await flushMicrotasks();
        doc.getElementById("vault-switcher-manage-button").click();
        await flushMicrotasks();
        const betaMenuBtn = doc
            .getElementById("vault-manager-list")
            .querySelectorAll(".vault-list-item-menu-btn")[1];
        betaMenuBtn.dispatchEvent({ clientX: 200, clientY: 140, type: "click" });
        doc.querySelectorAll(".context-menu-item")[1].click();
        doc.getElementById("vault-rename-input").value = "Gamma";
        doc.getElementById("vault-rename-submit-button").parentNode.parentNode.dispatchEvent({
            type: "submit",
        });
        await flushMicrotasks();
        await flushMicrotasks();
        assert.equal(
            ribbonVaultBtn.title,
            "Switch vault (Current: Gamma)",
            "async vault_closed for old path must NOT wipe active vault on renameVault"
        );
        assert.equal(coreShell.getVaultSnapshot()?.vaultPath, "/vaults/Gamma");
        assert.ok(vaultOpenedPaths.includes("/vaults/Gamma"));

        // 3. Move active vault Gamma -> /archive/Gamma while async vault_closed arrives during activation.
        const gammaMenuBtn = doc
            .getElementById("vault-manager-list")
            .querySelectorAll(".vault-list-item-menu-btn")[1];
        gammaMenuBtn.dispatchEvent({ clientX: 200, clientY: 140, type: "click" });
        doc.querySelectorAll(".context-menu-item")[2].click();
        doc.getElementById("vault-move-location-input").value = "/archive";
        doc.getElementById("vault-move-submit-button").parentNode.parentNode.dispatchEvent({
            type: "submit",
        });
        await flushMicrotasks();
        await flushMicrotasks();
        assert.equal(
            ribbonVaultBtn.title,
            "Switch vault (Current: Gamma)",
            "async vault_closed for pre-move path must NOT wipe active vault on moveVault"
        );
        assert.equal(coreShell.getVaultSnapshot()?.vaultPath, "/archive/Gamma");
        assert.ok(vaultOpenedPaths.includes("/archive/Gamma"));
        assert.equal(
            vaultModal.classList.contains("vault-modal-required"),
            false,
            "vault modal must not enter required closed-vault mode after moveVault"
        );
    } finally {
        app.dispose();
    }
});

test("deriveExternalPluginsPath preserves Windows backslash separators and trims trailing slashes across path styles", () => {
    assert.equal(deriveExternalPluginsPath(null), null);
    assert.equal(deriveExternalPluginsPath(undefined), null);
    assert.equal(deriveExternalPluginsPath(""), null);
    assert.equal(deriveExternalPluginsPath("   "), null);
    assert.equal(deriveExternalPluginsPath("/"), null);
    assert.equal(deriveExternalPluginsPath("\\\\"), null);

    assert.equal(
        deriveExternalPluginsPath("/home/alice/vault"),
        "/home/alice/vault/.stratomicon/plugins"
    );
    assert.equal(
        deriveExternalPluginsPath("/home/alice/vault///"),
        "/home/alice/vault/.stratomicon/plugins"
    );
    assert.equal(
        deriveExternalPluginsPath("C:/Users/Alice/Vault"),
        "C:/Users/Alice/Vault/.stratomicon/plugins"
    );
    assert.equal(
        deriveExternalPluginsPath("C:/Users/Alice/Vault/"),
        "C:/Users/Alice/Vault/.stratomicon/plugins"
    );
    assert.equal(
        deriveExternalPluginsPath("C:\\Users\\Alice\\Vault"),
        "C:\\Users\\Alice\\Vault\\.stratomicon\\plugins"
    );
    assert.equal(
        deriveExternalPluginsPath("C:\\Users\\Alice\\Vault\\"),
        "C:\\Users\\Alice\\Vault\\.stratomicon\\plugins"
    );
    assert.equal(
        deriveExternalPluginsPath("C:\\Users\\Alice\\Vault\\\\"),
        "C:\\Users\\Alice\\Vault\\.stratomicon\\plugins"
    );
    assert.equal(
        deriveExternalPluginsPath("C:\\"),
        "C:\\.stratomicon\\plugins"
    );
    assert.equal(
        deriveExternalPluginsPath("\\\\fileserver\\share\\Vault\\"),
        "\\\\fileserver\\share\\Vault\\.stratomicon\\plugins"
    );
});

test("authoritative Shell file routing opens window_slot handlers without Ribbon icons, respects external_open without hijacking app-docs, and falls back to vault_file_host", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const openVaultFileCalls = [];
    const externalLaunchCalls = [];
    const viewerWindowOpens = [];
    const docsVaultFileOpens = [];
    let activeHandlerMode = "plugin";
    let galleryShellApi = null;

    const plugins = [
        {
            ...createAppBasePluginDescriptor(),
            id: "app-docs",
            ui: { entry: "ui/app-docs.js", styles: null, tagName: null },
            uiSlots: [
                {
                    capabilities: ["nom_entity_host", "vault_file_host"],
                    default: true,
                    id: "documents",
                    order: 10,
                    placement: "top",
                    region: "window",
                    title: "Documents",
                    windowMode: "multi",
                },
            ],
        },
        {
            active: true,
            enabled: true,
            fileHandlers: [
                {
                    extensions: [".jpg", ".png"],
                    mimeTypes: ["image/jpeg", "image/png"],
                    mode: "view",
                    priority: 100,
                    windowSlot: "viewer",
                },
            ],
            id: "app-images",
            missingDependencies: [],
            name: "Images",
            origin: "core",
            permissions: ["config:read", "config:write", "file:read"],
            required: false,
            requires: [],
            riskLevel: "low",
            status: "active",
            ui: { entry: "ui/app-images.js", styles: null, tagName: "stratomicon-image-viewer" },
            uiSlots: [
                {
                    id: "viewer",
                    order: 20,
                    placement: "none",
                    region: "window",
                    title: "Image viewer",
                    windowMode: "multi",
                },
            ],
            version: "0.10.0",
        },
        {
            active: true,
            enabled: true,
            fileHandlers: [],
            id: "app-gallery",
            missingDependencies: [],
            name: "Gallery",
            origin: "core",
            permissions: ["config:read", "config:write", "file:read", "file:write"],
            required: false,
            requires: ["app-images"],
            riskLevel: "low",
            status: "active",
            ui: { entry: "ui/app-gallery.js", styles: null, tagName: null },
            uiSlots: [
                {
                    icon: "gallery",
                    id: "gallery",
                    order: 20,
                    placement: "top",
                    region: "window",
                    title: "Gallery",
                    windowMode: "single",
                },
            ],
            version: "0.1.0",
        },
    ];

    const transport = createSkeletonTransport({
        async listPlugins() {
            return structuredClone(plugins);
        },
        async openFileExternally(relativePath) {
            externalLaunchCalls.push(relativePath);
            return null;
        },
        async openVaultFile(relativePath) {
            openVaultFileCalls.push(relativePath);
            if (activeHandlerMode === "external") {
                return {
                    detectedType: "JPEG image",
                    extension: ".jpg",
                    fileName: relativePath.split("/").pop(),
                    folderPath: "assets",
                    kind: "external_open",
                    relativePath,
                    sizeBytes: 4096,
                    syncRules: null,
                };
            }
            if (activeHandlerMode === "none") {
                return {
                    detectedType: "JPEG image",
                    extension: ".jpg",
                    fileName: relativePath.split("/").pop(),
                    folderPath: "assets",
                    kind: "binary_unsupported",
                    relativePath,
                    sizeBytes: 4096,
                    syncRules: {
                        pluginId: null,
                        rules: {
                            memoryAuthority: "disk_first",
                            onConflict: "keep_both",
                            strategy: "binary_atomic",
                            watchExternalChanges: "reload",
                        },
                    },
                };
            }
            return {
                fileName: relativePath.split("/").pop(),
                handler: {
                    extensions: [".jpg"],
                    mimeTypes: ["image/jpeg"],
                    mode: "view",
                    priority: 100,
                    windowSlot: "viewer",
                },
                hasWasm: false,
                kind: "plugin_handled",
                pluginId: "app-images",
                relativePath,
                sizeBytes: 4096,
                syncRules: {
                    pluginId: "app-images",
                    rules: {
                        memoryAuthority: "disk_first",
                        onConflict: "keep_both",
                        strategy: "binary_atomic",
                        watchExternalChanges: "reload",
                    },
                },
                uiEntry: "ui/app-images.js",
                uiStyles: null,
                uiTagName: "stratomicon-image-viewer",
                wasmEnabled: false,
            };
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        importPluginModule: async (url) => {
            if (url === "mock-plugin://app-docs/ui/app-docs.js") {
                return {
                    activate(ctx) {
                        ctx.shell.registerWindowType({
                            capabilities: ["nom_entity_host", "vault_file_host"],
                            default: true,
                            id: "app-docs:documents",
                            mount({ container }) {
                                container.textContent = "Documents";
                            },
                            onOpenVaultFile(payload) {
                                docsVaultFileOpens.push(payload);
                            },
                            order: 10,
                            placement: "top",
                            title: "Documents",
                            windowMode: "multi",
                        });
                        return { dispose() {} };
                    },
                };
            }
            if (url === "mock-plugin://app-images/ui/app-images.js") {
                return {
                    activate(ctx) {
                        ctx.shell.registerWindowType({
                            icon: "image",
                            id: "app-images:viewer",
                            mount({ container, windowId }) {
                                container.textContent = `Viewer ${windowId}`;
                                return () => {};
                            },
                            onOpenVaultFile(payload) {
                                viewerWindowOpens.push(payload);
                            },
                            order: 20,
                            placement: "none",
                            ribbonVisible: false,
                            title: "Image viewer",
                            windowMode: "multi",
                        });
                        return { dispose() {} };
                    },
                };
            }
            if (url === "mock-plugin://app-gallery/ui/app-gallery.js") {
                return {
                    activate(ctx) {
                        galleryShellApi = ctx.shell;
                        ctx.shell.registerWindowType({
                            icon: "gallery",
                            id: "app-gallery:gallery",
                            mount({ container }) {
                                container.textContent = "Gallery";
                            },
                            order: 20,
                            placement: "top",
                            title: "Gallery",
                            windowMode: "single",
                        });
                        return { dispose() {} };
                    },
                };
            }
            throw new Error(`Unexpected module import: ${url}`);
        },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // Image viewer must NOT register a Ribbon icon, while Gallery MUST register a top Ribbon icon.
        const ribbonActions = doc.getElementById("tile-ribbon-actions");
        assert.equal(
            ribbonActions.querySelector('[data-type-id="app-images:viewer"]'),
            null,
            "app-images:viewer must not register a Ribbon icon"
        );
        assert.ok(
            ribbonActions.querySelector('[data-type-id="app-gallery:gallery"]'),
            "app-gallery:gallery must register a top Ribbon icon"
        );

        // 1. Opening assets/hero.jpg routes via CoreApi::open_vault_file -> app-images:viewer Tile Window.
        const firstOpened = await galleryShellApi.openVaultFile("assets/hero.jpg", {
            siblings: ["assets/a.jpg", "assets/hero.jpg"],
        });
        assert.equal(firstOpened, true);
        assert.deepEqual(openVaultFileCalls, ["assets/hero.jpg"]);
        assert.equal(docsVaultFileOpens.length, 0, "app-docs must NOT receive plugin window_slot files");
        assert.equal(viewerWindowOpens.length, 1);
        assert.equal(viewerWindowOpens[0].relativePath, "assets/hero.jpg");
        assert.deepEqual(viewerWindowOpens[0].siblings, ["assets/a.jpg", "assets/hero.jpg"]);
        const firstViewerId = viewerWindowOpens[0].windowId;

        // 2. Opening a different image spawns a separate Image viewer window without overwriting the first.
        await galleryShellApi.openVaultFile("assets/second.jpg");
        assert.equal(viewerWindowOpens.length, 2);
        const secondViewerId = viewerWindowOpens[1].windowId;
        assert.notEqual(secondViewerId, firstViewerId);
        assert.equal(
            galleryShellApi.getOpenWindows().filter((win) => win.typeId === "app-images:viewer").length,
            2
        );

        // 3. Re-opening an already-open image also spawns a new Image viewer window when no findWindowForVaultFile is declared.
        await galleryShellApi.openVaultFile("assets/hero.jpg");
        assert.equal(viewerWindowOpens.length, 3);
        const thirdViewerId = viewerWindowOpens[2].windowId;
        assert.notEqual(thirdViewerId, firstViewerId);
        assert.notEqual(thirdViewerId, secondViewerId);
        assert.equal(
            galleryShellApi.getOpenWindows().filter((win) => win.typeId === "app-images:viewer").length,
            3
        );

        // 4. Settings -> File handling override ("external") launches externally without focusing app-docs.
        activeHandlerMode = "external";
        const focusedBeforeExternal = galleryShellApi.getFocusedWindowId();
        const externalResult = await galleryShellApi.openVaultFile("assets/photo.jpg");
        assert.equal(externalResult, true);
        assert.deepEqual(externalLaunchCalls, ["assets/photo.jpg"]);
        assert.equal(docsVaultFileOpens.length, 0);
        assert.equal(galleryShellApi.getFocusedWindowId(), focusedBeforeExternal);

        // 5. Settings -> File handling override ("none") falls back to app-docs (vault_file_host).
        activeHandlerMode = "none";
        const fallbackResult = await galleryShellApi.openVaultFile("assets/raw.jpg");
        assert.equal(fallbackResult, true);
        assert.equal(docsVaultFileOpens.length, 1);
        assert.equal(docsVaultFileOpens[0].relativePath, "assets/raw.jpg");
        assert.equal(docsVaultFileOpens[0].opened?.kind, "binary_unsupported");
    } finally {
        app.dispose();
    }
});

test("multi-window file_handler with findWindowForVaultFile spawns per-file windows while focusing exact matches, and single-window file_handler reuses its singleton", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const pdfOpens = [];
    const pdfWindowsByPath = new Map();
    const singleOpens = [];
    let callerShellApi = null;

    const plugins = [
        {
            ...createAppBasePluginDescriptor(),
            id: "app-docs",
            ui: { entry: "ui/app-docs.js", styles: null, tagName: null },
            uiSlots: [
                {
                    capabilities: ["nom_entity_host", "vault_file_host"],
                    default: true,
                    id: "documents",
                    order: 10,
                    placement: "top",
                    region: "window",
                    title: "Documents",
                    windowMode: "multi",
                },
            ],
        },
        {
            active: true,
            enabled: true,
            fileHandlers: [
                {
                    extensions: [".pdf"],
                    mimeTypes: ["application/pdf"],
                    mode: "view",
                    priority: 100,
                    windowSlot: "viewer",
                },
            ],
            id: "app-pdf",
            missingDependencies: [],
            name: "PDF viewer",
            origin: "core",
            permissions: ["file:read"],
            required: false,
            requires: [],
            riskLevel: "low",
            status: "active",
            ui: { entry: "ui/app-pdf.js", styles: null, tagName: "stratomicon-pdf-viewer" },
            uiSlots: [
                {
                    id: "viewer",
                    order: 22,
                    placement: "none",
                    region: "window",
                    title: "PDF viewer",
                    windowMode: "multi",
                },
            ],
            version: "0.11.0",
        },
        {
            active: true,
            enabled: true,
            fileHandlers: [
                {
                    extensions: [".binx"],
                    mimeTypes: ["application/octet-stream"],
                    mode: "view",
                    priority: 100,
                    windowSlot: "inspector",
                },
            ],
            id: "single-inspector",
            missingDependencies: [],
            name: "Single inspector",
            origin: "core",
            permissions: ["file:read"],
            required: false,
            requires: [],
            riskLevel: "low",
            status: "active",
            ui: { entry: "ui/single.js", styles: null, tagName: null },
            uiSlots: [
                {
                    id: "inspector",
                    order: 24,
                    placement: "none",
                    region: "window",
                    title: "Inspector",
                    windowMode: "single",
                },
            ],
            version: "0.1.0",
        },
    ];

    const transport = createSkeletonTransport({
        async listPlugins() {
            return structuredClone(plugins);
        },
        async openVaultFile(relativePath) {
            if (relativePath.endsWith(".pdf")) {
                return {
                    fileName: relativePath.split("/").pop(),
                    handler: {
                        extensions: [".pdf"],
                        mimeTypes: ["application/pdf"],
                        mode: "view",
                        priority: 100,
                        windowSlot: "viewer",
                    },
                    hasWasm: false,
                    kind: "plugin_handled",
                    pluginId: "app-pdf",
                    relativePath,
                    sizeBytes: 2048,
                    syncRules: null,
                    uiEntry: "ui/app-pdf.js",
                    uiStyles: null,
                    uiTagName: "stratomicon-pdf-viewer",
                    wasmEnabled: false,
                };
            }
            return {
                fileName: relativePath.split("/").pop(),
                handler: {
                    extensions: [".binx"],
                    mimeTypes: ["application/octet-stream"],
                    mode: "view",
                    priority: 100,
                    windowSlot: "inspector",
                },
                hasWasm: false,
                kind: "plugin_handled",
                pluginId: "single-inspector",
                relativePath,
                sizeBytes: 512,
                syncRules: null,
                uiEntry: "ui/single.js",
                uiStyles: null,
                uiTagName: null,
                wasmEnabled: false,
            };
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        importPluginModule: async (url) => {
            if (url === "mock-plugin://app-docs/ui/app-docs.js") {
                return {
                    activate(ctx) {
                        callerShellApi = ctx.shell;
                        ctx.shell.registerWindowType({
                            capabilities: ["nom_entity_host", "vault_file_host"],
                            default: true,
                            id: "app-docs:documents",
                            mount({ container }) {
                                container.textContent = "Documents";
                            },
                            order: 10,
                            placement: "top",
                            title: "Documents",
                            windowMode: "multi",
                        });
                        return { dispose() {} };
                    },
                };
            }
            if (url === "mock-plugin://app-pdf/ui/app-pdf.js") {
                return {
                    activate(ctx) {
                        ctx.shell.registerWindowType({
                            findWindowForVaultFile(relativePath) {
                                return pdfWindowsByPath.get(relativePath) ?? null;
                            },
                            icon: "file-text",
                            id: "app-pdf:viewer",
                            mount({ container, launchParams, windowId }) {
                                container.textContent = `PDF ${windowId}`;
                                if (launchParams?.relativePath) {
                                    pdfWindowsByPath.set(launchParams.relativePath, windowId);
                                }
                                return () => {
                                    for (const [pathKey, id] of pdfWindowsByPath.entries()) {
                                        if (id === windowId) {
                                            pdfWindowsByPath.delete(pathKey);
                                        }
                                    }
                                };
                            },
                            onOpenVaultFile(payload) {
                                pdfOpens.push(payload);
                                pdfWindowsByPath.set(payload.relativePath, payload.windowId);
                            },
                            order: 22,
                            placement: "none",
                            ribbonVisible: false,
                            title: "PDF viewer",
                            windowMode: "multi",
                        });
                        return { dispose() {} };
                    },
                };
            }
            if (url === "mock-plugin://single-inspector/ui/single.js") {
                return {
                    activate(ctx) {
                        ctx.shell.registerWindowType({
                            icon: "info",
                            id: "single-inspector:inspector",
                            mount({ container, windowId }) {
                                container.textContent = `Inspector ${windowId}`;
                                return () => {};
                            },
                            onOpenVaultFile(payload) {
                                singleOpens.push(payload);
                            },
                            order: 24,
                            placement: "none",
                            ribbonVisible: false,
                            title: "Inspector",
                            windowMode: "single",
                        });
                        return { dispose() {} };
                    },
                };
            }
            throw new Error(`Unexpected module import: ${url}`);
        },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    // Multi-window handler with findWindowForVaultFile opens distinct files in separate windows.
    await callerShellApi.openVaultFile("docs/first.pdf");
    await callerShellApi.openVaultFile("docs/second.pdf");
    assert.equal(pdfOpens.length, 2);
    assert.notEqual(
        pdfOpens[0].windowId,
        pdfOpens[1].windowId,
        "Opening a different file must spawn a new viewer window rather than reusing an unrelated window"
    );
    assert.equal(
        callerShellApi.getOpenWindows().filter((win) => win.typeId === "app-pdf:viewer").length,
        2
    );

    // Re-opening an already-open path focuses the matched window unless newWindow: true is requested.
    await callerShellApi.openVaultFile("docs/first.pdf");
    assert.equal(pdfOpens[2].windowId, pdfOpens[0].windowId);
    assert.equal(
        callerShellApi.getOpenWindows().filter((win) => win.typeId === "app-pdf:viewer").length,
        2
    );
    await callerShellApi.openVaultFile("docs/first.pdf", { newWindow: true });
    assert.notEqual(pdfOpens[3].windowId, pdfOpens[0].windowId);
    assert.equal(
        callerShellApi.getOpenWindows().filter((win) => win.typeId === "app-pdf:viewer").length,
        3
    );

    // Single-window file_handler still reuses its sole singleton window across different files.
    await callerShellApi.openVaultFile("data/one.binx");
    await callerShellApi.openVaultFile("data/two.binx");
    assert.equal(singleOpens.length, 2);
    assert.equal(singleOpens[0].windowId, singleOpens[1].windowId);
    assert.equal(
        callerShellApi
            .getOpenWindows()
            .filter((win) => win.typeId === "single-inspector:inspector").length,
        1
    );
});

test("shell.openExternalLink routes URLs and local paths across OS external, none, and registered link_handler plugin windows", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const openedUrls = [];
    const revealedPaths = [];
    const pluginLinkPayloads = [];
    let callerShellApi = null;
    let urlHandlerAction = "external";
    let localHandlerAction = "external";
    let emitCoreEvent = null;

    const buildLinkHandlers = () => [
        {
            availablePlugins: [
                {
                    handlerId: "plugin:link-viewer",
                    origin: "core",
                    pluginId: "link-viewer",
                    pluginName: "Link viewer",
                    windowSlot: "viewer",
                },
            ],
            configuredHandler: urlHandlerAction,
            defaultPluginId: "link-viewer",
            effectiveHandler: urlHandlerAction,
            target: "url",
        },
        {
            availablePlugins: [
                {
                    handlerId: "plugin:link-viewer",
                    origin: "core",
                    pluginId: "link-viewer",
                    pluginName: "Link viewer",
                    windowSlot: "viewer",
                },
            ],
            configuredHandler: localHandlerAction,
            defaultPluginId: "link-viewer",
            effectiveHandler: localHandlerAction,
            target: "local_path",
        },
    ];

    const plugins = [
        {
            active: true,
            enabled: true,
            id: "app-docs",
            name: "Documents",
            origin: "core",
            required: true,
            riskLevel: "low",
            status: "active",
            ui: { entry: "ui/app-docs.js", styles: null, tagName: null },
            uiSlots: [
                {
                    capabilities: ["nom_entity_host", "vault_file_host"],
                    default: true,
                    icon: "documents",
                    id: "documents",
                    minHeight: 180,
                    minWidth: 280,
                    order: 10,
                    placement: "top",
                    region: "window",
                    tagName: null,
                    title: "Documents",
                    windowMode: "multi",
                },
            ],
            wasmMode: "none",
        },
        {
            active: true,
            enabled: true,
            id: "link-viewer",
            linkHandlers: [{ priority: 150, targets: ["url", "local_path"], windowSlot: "viewer" }],
            name: "Link viewer",
            origin: "core",
            required: false,
            riskLevel: "low",
            status: "active",
            ui: { entry: "ui/link-viewer.js", styles: null, tagName: null },
            uiSlots: [
                {
                    capabilities: [],
                    default: false,
                    icon: "globe",
                    id: "viewer",
                    minHeight: 180,
                    minWidth: 280,
                    order: 20,
                    placement: "none",
                    region: "window",
                    tagName: null,
                    title: "Link viewer",
                    windowMode: "multi",
                },
            ],
            wasmMode: "none",
        },
    ];

    const transport = createSkeletonTransport({
        async listLinkHandlers() {
            return buildLinkHandlers();
        },
        async listPlugins() {
            return structuredClone(plugins);
        },
        async openExternalUrl(url) {
            openedUrls.push(url);
        },
        async openLocalPathInFileManager(targetPath) {
            revealedPaths.push(targetPath);
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
        async setLinkHandler(target, handler) {
            if (target === "url") {
                urlHandlerAction = handler;
            } else if (target === "local_path") {
                localHandlerAction = handler;
            }
            return buildLinkHandlers();
        },
        async subscribeEvents(handler) {
            emitCoreEvent = handler;
            return () => {
                emitCoreEvent = null;
            };
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        async importPluginModule(url) {
            if (url === "mock-plugin://app-docs/ui/app-docs.js") {
                return {
                    activate(ctx) {
                        callerShellApi = ctx.shell;
                        ctx.shell.registerWindowType({
                            capabilities: ["nom_entity_host", "vault_file_host"],
                            default: true,
                            id: "app-docs:documents",
                            mount() {
                                return () => {};
                            },
                            placement: "top",
                            title: "Documents",
                            windowMode: "multi",
                        });
                        return { dispose() {} };
                    },
                };
            }
            if (url === "mock-plugin://link-viewer/ui/link-viewer.js") {
                return {
                    activate(ctx) {
                        ctx.shell.registerWindowType({
                            id: "link-viewer:viewer",
                            mount() {
                                return () => {};
                            },
                            onOpenLink(payload) {
                                pluginLinkPayloads.push(payload);
                            },
                            placement: "none",
                            title: "Link viewer",
                            windowMode: "multi",
                        });
                        return { dispose() {} };
                    },
                };
            }
            throw new Error(`Unexpected module import: ${url}`);
        },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // 1. Default "external" routes URLs to OS browser and local paths to reveal-only file manager.
        assert.equal(await callerShellApi.openExternalLink("url", "https://example.com/guide", { label: "Guide" }), true);
        assert.equal(await callerShellApi.openExternalLink("local_path", "/home/user/docs", { label: "Docs" }), true);
        assert.deepEqual(openedUrls, ["https://example.com/guide"]);
        assert.deepEqual(revealedPaths, ["/home/user/docs"]);
        assert.equal(pluginLinkPayloads.length, 0);

        // 2. "none" (synced via CoreEvent config_changed link-handling) suppresses opening without invoking OS or plugins.
        urlHandlerAction = "none";
        localHandlerAction = "none";
        emitCoreEvent?.({
            event: { scope: { kind: "module", name: "link-handling" }, type: "config_changed" },
            seq: 10,
            source: "core",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        assert.equal(await callerShellApi.openExternalLink("url", "https://example.com/blocked"), false);
        assert.equal(await callerShellApi.openExternalLink("local_path", "/home/user/blocked"), false);
        assert.equal(openedUrls.length, 1);
        assert.equal(revealedPaths.length, 1);

        // 3. "plugin:link-viewer" spawns the plugin's window_slot and delivers payload to onOpenLink.
        urlHandlerAction = "plugin:link-viewer";
        localHandlerAction = "plugin:link-viewer";
        emitCoreEvent?.({
            event: { scope: { kind: "module", name: "link-handling" }, type: "config_changed" },
            seq: 11,
            source: "core",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        assert.equal(
            await callerShellApi.openExternalLink("url", "https://example.com/in-plugin", { label: "Spec" }),
            true
        );
        assert.equal(
            await callerShellApi.openExternalLink("local_path", "~/notes/readme.txt", { label: "Readme" }),
            true
        );
        assert.equal(openedUrls.length, 1, "plugin link_handler must bypass OS browser");
        assert.equal(revealedPaths.length, 1, "plugin link_handler must bypass OS file manager");
        assert.equal(pluginLinkPayloads.length, 2);
        assert.equal(pluginLinkPayloads[0].kind, "url");
        assert.equal(pluginLinkPayloads[0].target, "https://example.com/in-plugin");
        assert.equal(pluginLinkPayloads[0].label, "Spec");
        assert.equal(pluginLinkPayloads[1].kind, "local_path");
        assert.equal(pluginLinkPayloads[1].target, "~/notes/readme.txt");

        // 4. Unsafe URLs and traversal paths fail closed without calling OS or plugins.
        assert.equal(await callerShellApi.openExternalLink("url", "javascript:alert(1)"), false);
        assert.equal(await callerShellApi.openExternalLink("local_path", "/home/../etc/passwd"), false);
        assert.equal(pluginLinkPayloads.length, 2);
    } finally {
        app.dispose();
    }
});

test("shell.openSystemFile routes in-vault, plugin-handled, external, none, and unsupported-slot files with security gates", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const openedVaultFiles = [];
    const externalAppOpens = [];
    const revokedTokens = [];
    const imageSystemOpens = [];
    let resolveMode = "plugin_images";
    let userActivationActive = true;
    let filesPluginShellApi = null;
    let unapprovedPluginShellApi = null;

    const grantTokenWebp = "W".repeat(44);
    const grantTokenPdf = "P".repeat(44);

    const plugins = [
        {
            ...createAppBasePluginDescriptor(),
            id: "app-docs",
            ui: { entry: "ui/app-docs.js", styles: null, tagName: null },
            uiSlots: [
                {
                    capabilities: ["nom_entity_host", "vault_file_host"],
                    default: true,
                    id: "documents",
                    order: 10,
                    placement: "top",
                    region: "window",
                    title: "Documents",
                    windowMode: "multi",
                },
            ],
        },
        {
            active: true,
            approvedHostPermissions: [],
            enabled: true,
            fileHandlers: [
                {
                    extensions: [".webp", ".png"],
                    mimeTypes: ["image/webp", "image/png"],
                    mode: "view",
                    priority: 100,
                    windowSlot: "viewer",
                },
            ],
            id: "app-images",
            missingDependencies: [],
            name: "Images",
            origin: "core",
            permissions: ["file:read"],
            required: false,
            requires: [],
            riskLevel: "low",
            status: "active",
            ui: { entry: "ui/app-images.js", styles: null, tagName: "stratomicon-image-viewer" },
            uiSlots: [
                {
                    id: "viewer",
                    order: 20,
                    placement: "none",
                    region: "window",
                    title: "Image viewer",
                    windowMode: "multi",
                },
            ],
            version: "0.3.0",
        },
        {
            active: true,
            approvedHostPermissions: [],
            enabled: true,
            fileHandlers: [
                {
                    extensions: [".pdf"],
                    mimeTypes: ["application/pdf"],
                    mode: "view",
                    priority: 100,
                    windowSlot: "viewer",
                },
            ],
            id: "app-pdf",
            missingDependencies: [],
            name: "PDF",
            origin: "core",
            permissions: ["file:read"],
            required: false,
            requires: [],
            riskLevel: "low",
            status: "active",
            ui: { entry: "ui/app-pdf.js", styles: null, tagName: "stratomicon-pdf-viewer" },
            uiSlots: [
                {
                    id: "viewer",
                    order: 22,
                    placement: "none",
                    region: "window",
                    title: "PDF viewer",
                    windowMode: "multi",
                },
            ],
            version: "0.11.0",
        },
        {
            active: true,
            approvedHostPermissions: ["system_fs:read", "os:launch"],
            enabled: true,
            fileHandlers: [],
            id: "files-core-caller",
            missingDependencies: [],
            name: "Files Caller",
            origin: "core",
            permissions: ["file:read", "system_fs:read", "os:launch"],
            required: false,
            requires: [],
            riskLevel: "high",
            status: "active",
            ui: { entry: "ui/files-caller.js", styles: null, tagName: null },
            uiSlots: [
                {
                    id: "browser",
                    order: 30,
                    placement: "top",
                    region: "window",
                    title: "Files Caller",
                    windowMode: "multi",
                },
            ],
            version: "0.1.0",
        },
        {
            active: true,
            approvedHostPermissions: [],
            enabled: true,
            fileHandlers: [],
            id: "unapproved-caller",
            missingDependencies: [],
            name: "Unapproved Caller",
            origin: "core",
            permissions: ["system_fs:read"],
            required: false,
            requires: [],
            riskLevel: "high",
            status: "active",
            ui: { entry: "ui/unapproved-caller.js", styles: null, tagName: null },
            uiSlots: [],
            version: "0.1.0",
        },
    ];

    const transport = createSkeletonTransport({
        async listPlugins() {
            return structuredClone(plugins);
        },
        async openVaultFile(relativePath) {
            openedVaultFiles.push(relativePath);
            return {
                fileName: relativePath.split("/").pop(),
                handler: {
                    extensions: [".webp"],
                    mimeTypes: ["image/webp"],
                    mode: "view",
                    priority: 100,
                    windowSlot: "viewer",
                },
                hasWasm: false,
                kind: "plugin_handled",
                pluginId: "app-images",
                relativePath,
                sizeBytes: 1024,
                syncRules: null,
                uiEntry: "ui/app-images.js",
                uiStyles: null,
                uiTagName: "stratomicon-image-viewer",
                wasmEnabled: false,
            };
        },
        async pluginResolveSystemFileOpen(pluginId, absolutePath) {
            if (resolveMode === "vault_file") {
                return { kind: "vault_file", relativePath: "photos/inside.webp" };
            }
            if (resolveMode === "external") {
                return {
                    absolutePath,
                    fileName: "photo.webp",
                    kind: "external_open",
                    mimeType: "image/webp",
                };
            }
            if (resolveMode === "none") {
                return { kind: "unhandled" };
            }
            if (resolveMode === "plugin_pdf_unsupported") {
                return {
                    displayPath: absolutePath,
                    fileName: "doc.pdf",
                    grantToken: grantTokenPdf,
                    kind: "plugin_handled",
                    mimeType: "application/pdf",
                    pluginId: "app-pdf",
                    sizeBytes: 4096,
                    windowSlot: "viewer",
                };
            }
            return {
                displayPath: absolutePath,
                fileName: "photo.webp",
                grantToken: grantTokenWebp,
                kind: "plugin_handled",
                mimeType: "image/webp",
                pluginId: "app-images",
                sizeBytes: 2048,
                windowSlot: "viewer",
            };
        },
        async pluginSystemFsOpenWithApp(pluginId, absolutePath, appId) {
            externalAppOpens.push({ absolutePath, appId, pluginId });
            return null;
        },
        async readSystemFileGrantBase64(token) {
            return {
                bytesBase64: Buffer.from("webp-bytes").toString("base64"),
                fileName: "photo.webp",
                mimeType: "image/webp",
                sizeBytes: 10,
            };
        },
        resolveSystemFileUrl(token) {
            return `stratomicon-plugin://localhost/system-file/${token}`;
        },
        async revokeSystemFileGrant(token) {
            revokedTokens.push(token);
            return true;
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            navigator: {
                get userActivation() {
                    return { isActive: userActivationActive };
                },
            },
            removeEventListener() {},
        },
        importPluginModule: async (url) => {
            if (url === "mock-plugin://app-docs/ui/app-docs.js") {
                return {
                    activate(ctx) {
                        ctx.shell.registerWindowType({
                            capabilities: ["nom_entity_host", "vault_file_host"],
                            default: true,
                            id: "app-docs:documents",
                            mount: () => () => {},
                            title: "Documents",
                        });
                        return { dispose() {} };
                    },
                };
            }
            if (url === "mock-plugin://app-images/ui/app-images.js") {
                return {
                    activate(ctx) {
                        ctx.shell.registerWindowType({
                            id: "app-images:viewer",
                            mount: () => () => {},
                            onOpenSystemFile: (payload) => imageSystemOpens.push(payload),
                            onOpenVaultFile: () => {},
                            placement: "none",
                            title: "Image viewer",
                            windowMode: "multi",
                        });
                        return { dispose() {} };
                    },
                };
            }
            if (url === "mock-plugin://app-pdf/ui/app-pdf.js") {
                return {
                    activate(ctx) {
                        ctx.shell.registerWindowType({
                            id: "app-pdf:viewer",
                            mount: () => () => {},
                            onOpenVaultFile: () => {},
                            placement: "none",
                            title: "PDF viewer",
                            windowMode: "multi",
                        });
                        return { dispose() {} };
                    },
                };
            }
            if (url === "mock-plugin://files-core-caller/ui/files-caller.js") {
                return {
                    activate(ctx) {
                        filesPluginShellApi = ctx.shell;
                        return { dispose() {} };
                    },
                };
            }
            if (url === "mock-plugin://unapproved-caller/ui/unapproved-caller.js") {
                return {
                    activate(ctx) {
                        unapprovedPluginShellApi = ctx.shell;
                        return { dispose() {} };
                    },
                };
            }
            throw new Error(`Unexpected module import: ${url}`);
        },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    // 1. Caller lacking hash-pinned approved system_fs:read is denied.
    assert.equal(
        await unapprovedPluginShellApi.openSystemFile("/home/stefan/Pictures/photo.webp"),
        false
    );

    // 2. Out-of-vault .webp routed to app-images:viewer with host-brokered single-file descriptor.
    resolveMode = "plugin_images";
    assert.equal(
        await filesPluginShellApi.openSystemFile("/home/stefan/Pictures/photo.webp"),
        true
    );
    assert.equal(imageSystemOpens.length, 1);
    assert.equal(imageSystemOpens[0].systemFile.grantToken, grantTokenWebp);
    assert.equal(
        imageSystemOpens[0].systemFile.fileUrl,
        `stratomicon-plugin://localhost/system-file/${grantTokenWebp}`
    );
    const b64 = await imageSystemOpens[0].systemFile.readBase64();
    assert.equal(b64.mimeType, "image/webp");

    // 3. In-vault path delegates directly to openVaultFile without minting a grant.
    resolveMode = "vault_file";
    assert.equal(
        await filesPluginShellApi.openSystemFile("/vault/photos/inside.webp", {
            siblings: ["photos/inside.webp"],
        }),
        true
    );
    assert.deepEqual(openedVaultFiles, ["photos/inside.webp"]);

    // 4. Settings -> File handling = "external" invokes OS default opener and returns true.
    resolveMode = "external";
    assert.equal(
        await filesPluginShellApi.openSystemFile("/home/stefan/Pictures/photo.webp"),
        true
    );
    assert.deepEqual(externalAppOpens, [
        {
            absolutePath: "/home/stefan/Pictures/photo.webp",
            appId: null,
            pluginId: "files-core-caller",
        },
    ]);

    // 5. Settings -> File handling = "none" returns false for clean caller fallback.
    resolveMode = "none";
    assert.equal(
        await filesPluginShellApi.openSystemFile("/home/stefan/Pictures/photo.webp"),
        false
    );

    // 6. Plugin handler without onOpenSystemFile revokes grant immediately and returns false.
    resolveMode = "plugin_pdf_unsupported";
    assert.equal(
        await filesPluginShellApi.openSystemFile("/home/stefan/Documents/doc.pdf"),
        false
    );
    assert.deepEqual(revokedTokens, [grantTokenPdf]);
});

test("createShellFileRouter enforces userActivation and approved os:launch for external openSystemFile external_open overrides", async () => {
    const launched = [];
    const notifications = [];
    const router = createShellFileRouter({
        emit() {},
        notify(message, tone) {
            notifications.push({ message, tone });
        },
        openEntity() {
            return false;
        },
        spawnWindowByType() {
            return null;
        },
        state: {
            activeVaultEpoch: 1,
            disposed: false,
            pluginDescriptors: new Map(),
            transport: {
                kind: "tauri",
                async pluginResolveSystemFileOpen(_pluginId, absolutePath) {
                    return {
                        absolutePath,
                        fileName: "photo.webp",
                        kind: "external_open",
                        mimeType: "image/webp",
                    };
                },
                async pluginSystemFsOpenWithApp(pluginId, absolutePath, appId) {
                    launched.push({ absolutePath, appId, pluginId });
                    return null;
                },
            },
        },
        workspaceStore: {
            findVaultFileHostWindowType: () => null,
            getWindowType: () => null,
        },
    });

    const externalWithoutOsLaunch = {
        active: true,
        approvedHostPermissions: ["system_fs:read"],
        enabled: true,
        id: "stratomicon-files",
        origin: "external",
        permissions: ["system_fs:read", "os:launch"],
        status: "active",
    };
    const externalWithOsLaunch = {
        ...externalWithoutOsLaunch,
        approvedHostPermissions: ["system_fs:read", "os:launch"],
    };

    // Inactive user activation must fail closed with permission_denied.
    await assert.rejects(
        () =>
            router.openSystemFile(
                externalWithOsLaunch,
                "/home/stefan/Pictures/photo.webp",
                {},
                { hasActiveUserActivation: false }
            ),
        (error) => error?.code === "permission_denied"
    );

    // Unapproved os:launch must fail closed with permission_denied even with active gesture.
    await assert.rejects(
        () =>
            router.openSystemFile(
                externalWithoutOsLaunch,
                "/home/stefan/Pictures/photo.webp",
                {},
                { hasActiveUserActivation: true }
            ),
        (error) => error?.code === "permission_denied"
    );

    // Active gesture + approved os:launch invokes OS default opener and returns true.
    assert.equal(
        await router.openSystemFile(
            externalWithOsLaunch,
            "/home/stefan/Pictures/photo.webp",
            {},
            { hasActiveUserActivation: true }
        ),
        true
    );
    assert.deepEqual(launched, [
        {
            absolutePath: "/home/stefan/Pictures/photo.webp",
            appId: null,
            pluginId: "stratomicon-files",
        },
    ]);
    assert.equal(notifications.length, 1);
});

test("shell.openSystemFile routes out-of-vault PDFs into the real app-pdf:viewer plugin and revokes grants on close", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const appPdfModule = await import("../../plugins/core/app-pdf/ui/app-pdf.js");
    const revokedTokens = [];
    const grantTokenPdf = "Z".repeat(44);
    let filesPluginShellApi = null;

    const plugins = [
        {
            ...createAppBasePluginDescriptor(),
            id: "app-docs",
            ui: { entry: "ui/app-docs.js", styles: null, tagName: null },
            uiSlots: [
                {
                    capabilities: ["nom_entity_host", "vault_file_host"],
                    default: true,
                    id: "documents",
                    order: 10,
                    placement: "top",
                    region: "window",
                    title: "Documents",
                    windowMode: "multi",
                },
            ],
        },
        {
            active: true,
            approvedHostPermissions: ["clipboard:write"],
            enabled: true,
            fileHandlers: [
                {
                    extensions: [".pdf"],
                    mimeTypes: ["application/pdf"],
                    mode: "view",
                    priority: 100,
                    windowSlot: "viewer",
                },
            ],
            id: "app-pdf",
            missingDependencies: [],
            name: "PDF viewer",
            origin: "core",
            permissions: [
                "clipboard:write",
                "config:read",
                "config:write",
                "file:read",
                "file:write",
                "sync:rules",
                "wasm:execute",
            ],
            required: false,
            requires: [],
            riskLevel: "high",
            status: "active",
            ui: { entry: "ui/app-pdf.js", styles: null, tagName: "stratomicon-pdf-viewer" },
            uiSlots: [
                {
                    id: "viewer",
                    order: 22,
                    placement: "none",
                    region: "window",
                    title: "PDF viewer",
                    windowMode: "multi",
                },
            ],
            version: "0.14.0",
            wasmEnabled: true,
            wasmMode: "optional",
        },
        {
            active: true,
            approvedHostPermissions: ["system_fs:read", "os:launch"],
            enabled: true,
            fileHandlers: [],
            id: "files-core-caller",
            missingDependencies: [],
            name: "Files Caller",
            origin: "core",
            permissions: ["file:read", "system_fs:read", "os:launch"],
            required: false,
            requires: [],
            riskLevel: "high",
            status: "active",
            ui: { entry: "ui/files-caller.js", styles: null, tagName: null },
            uiSlots: [
                {
                    id: "browser",
                    order: 30,
                    placement: "top",
                    region: "window",
                    title: "Files Caller",
                    windowMode: "multi",
                },
            ],
            version: "0.1.0",
        },
    ];

    const transport = createSkeletonTransport({
        async listPlugins() {
            return structuredClone(plugins);
        },
        async pluginResolveSystemFileOpen(_pluginId, absolutePath) {
            return {
                displayPath: absolutePath,
                fileName: "report.pdf",
                grantToken: grantTokenPdf,
                kind: "plugin_handled",
                mimeType: "application/pdf",
                pluginId: "app-pdf",
                sizeBytes: 4096,
                windowSlot: "viewer",
            };
        },
        async readSystemFileGrantBase64() {
            return {
                bytesBase64: Buffer.from("%PDF-1.7\n%%EOF\n").toString("base64"),
                fileName: "report.pdf",
                mimeType: "application/pdf",
                sizeBytes: 15,
            };
        },
        resolveSystemFileUrl(token) {
            return `stratomicon-plugin://localhost/system-file/${token}`;
        },
        async revokeSystemFileGrant(token) {
            revokedTokens.push(token);
            return true;
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: {
            HTMLElement: MockElement,
            addEventListener() {},
            atob: globalThis.atob,
            btoa: globalThis.btoa,
            customElements: doc.customElements,
            document: doc,
            innerHeight: 860,
            innerWidth: 1344,
            navigator: { pdfViewerEnabled: true },
            removeEventListener() {},
        },
        importPluginModule: async (url) => {
            if (url === "mock-plugin://app-docs/ui/app-docs.js") {
                return {
                    activate(ctx) {
                        ctx.shell.registerWindowType({
                            capabilities: ["nom_entity_host", "vault_file_host"],
                            default: true,
                            id: "app-docs:documents",
                            mount: () => () => {},
                            title: "Documents",
                        });
                        return { dispose() {} };
                    },
                };
            }
            if (url === "mock-plugin://app-pdf/ui/app-pdf.js") {
                return appPdfModule;
            }
            if (url === "mock-plugin://files-core-caller/ui/files-caller.js") {
                return {
                    activate(ctx) {
                        filesPluginShellApi = ctx.shell;
                        return { dispose() {} };
                    },
                };
            }
            throw new Error(`Unexpected module import: ${url}`);
        },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    const opened = await filesPluginShellApi.openSystemFile("/home/stefan/Documents/report.pdf");
    await flushMicrotasks();
    assert.equal(opened, true, "real app-pdf:viewer must accept out-of-vault system PDFs");
    assert.deepEqual(revokedTokens, [], "live system PDF grant must remain active while viewer is open");

    const pdfWindows = filesPluginShellApi
        .getOpenWindows()
        .filter((entry) => entry.typeId === "app-pdf:viewer");
    assert.equal(pdfWindows.length, 1);
    assert.equal(pdfWindows[0].title, "report.pdf");

    const iframe = doc.querySelector("iframe.app-pdf-frame");
    assert.equal(
        iframe?.getAttribute("src"),
        `stratomicon-plugin://localhost/system-file/${grantTokenPdf}`
    );

    // Closing the viewer window revokes the single-file host grant cleanly.
    await filesPluginShellApi.closeWindow(pdfWindows[0].windowId);
    await flushMicrotasks();
    assert.deepEqual(revokedTokens, [grantTokenPdf]);
});

test("createShellFileRouter exposes sibling metadata and epoch-guarded navigateSibling on ShellSystemFileDescriptor", async () => {
    const tokenOne = "A".repeat(44);
    const tokenTwo = "B".repeat(44);
    const tokenMismatch = "C".repeat(44);
    const tokenStale = "D".repeat(44);
    const resolveCalls = [];
    const stepCalls = [];
    const revokedTokens = [];
    const deliveredPayloads = [];
    const state = {
        activeVaultEpoch: 3,
        disposed: false,
        pluginDescriptors: new Map([
            [
                "app-images",
                {
                    active: true,
                    enabled: true,
                    fileHandlers: [{ extensions: [".png"], mode: "view", windowSlot: "viewer" }],
                    id: "app-images",
                    origin: "core",
                    status: "active",
                },
            ],
        ]),
        transport: {
            kind: "tauri",
            async pluginResolveSystemFileOpen(pluginId, path, mimeType, siblings) {
                resolveCalls.push({ mimeType, path, pluginId, siblings });
                return {
                    displayPath: path,
                    fileName: "a.png",
                    grantToken: tokenOne,
                    kind: "plugin_handled",
                    mimeType: "image/png",
                    pluginId: "app-images",
                    siblingCount: 2,
                    siblingIndex: 0,
                    sizeBytes: 512,
                    windowSlot: "viewer",
                };
            },
            resolveSystemFileUrl(token) {
                return `stratomicon-plugin://localhost/system-file/${token}`;
            },
            async revokeSystemFileGrant(token) {
                revokedTokens.push(token);
                return true;
            },
            async stepSystemFileGrantSibling(token, offset) {
                stepCalls.push({ offset, token });
                if (token === tokenOne && offset === 1) {
                    return {
                        displayPath: "/home/stefan/Pictures/b.png",
                        fileName: "b.png",
                        grantToken: tokenTwo,
                        kind: "plugin_handled",
                        mimeType: "image/png",
                        pluginId: "app-images",
                        siblingCount: 2,
                        siblingIndex: 1,
                        sizeBytes: 1024,
                        windowSlot: "viewer",
                    };
                }
                if (token === tokenTwo && offset === 1) {
                    return { kind: "unhandled" };
                }
                if (token === tokenTwo && offset === -1) {
                    return {
                        displayPath: "/home/stefan/Pictures/evil.pdf",
                        fileName: "evil.pdf",
                        grantToken: tokenMismatch,
                        kind: "plugin_handled",
                        mimeType: "application/pdf",
                        pluginId: "app-pdf",
                        siblingCount: 2,
                        siblingIndex: 0,
                        sizeBytes: 2048,
                        windowSlot: "viewer",
                    };
                }
                state.activeVaultEpoch = 4;
                return {
                    displayPath: "/home/stefan/Pictures/stale.png",
                    fileName: "stale.png",
                    grantToken: tokenStale,
                    kind: "plugin_handled",
                    mimeType: "image/png",
                    pluginId: "app-images",
                    siblingCount: 2,
                    siblingIndex: 0,
                    sizeBytes: 256,
                    windowSlot: "viewer",
                };
            },
        },
    };

    const targetType = {
        onOpenSystemFile(payload) {
            deliveredPayloads.push(payload);
        },
        pluginId: "app-images",
        typeId: "app-images:viewer",
    };

    const router = createShellFileRouter({
        emit() {},
        notify() {},
        openEntity() {
            return false;
        },
        spawnWindowByType() {
            return { windowId: "win-img-1" };
        },
        state,
        workspaceStore: {
            findVaultFileHostWindowType: () => null,
            getWindowType: (typeId) => (typeId === "app-images:viewer" ? targetType : null),
        },
    });

    const callerPlugin = {
        active: true,
        approvedHostPermissions: ["system_fs:read"],
        enabled: true,
        id: "stratomicon-files",
        origin: "external",
        permissions: ["system_fs:read"],
        status: "active",
    };

    const ok = await router.openSystemFile(callerPlugin, "/home/stefan/Pictures/a.png", {
        siblings: ["/home/stefan/Pictures/a.png", "/home/stefan/Pictures/b.png"],
    });
    assert.equal(ok, true);
    assert.deepEqual(resolveCalls, [
        {
            mimeType: null,
            path: "/home/stefan/Pictures/a.png",
            pluginId: "stratomicon-files",
            siblings: ["/home/stefan/Pictures/a.png", "/home/stefan/Pictures/b.png"],
        },
    ]);
    assert.equal(deliveredPayloads.length, 1);

    const firstDescriptor = deliveredPayloads[0].systemFile;
    assert.equal(firstDescriptor.siblingIndex, 0);
    assert.equal(firstDescriptor.siblingCount, 2);
    assert.equal(typeof firstDescriptor.navigateSibling, "function");

    // Stepping +1 returns a fresh frozen descriptor for b.png.
    const secondDescriptor = await firstDescriptor.navigateSibling(1);
    assert.ok(secondDescriptor !== null, "stepping forward must return next system descriptor");
    assert.equal(secondDescriptor.grantToken, tokenTwo);
    assert.equal(secondDescriptor.fileName, "b.png");
    assert.equal(secondDescriptor.siblingIndex, 1);
    assert.equal(secondDescriptor.siblingCount, 2);
    assert.equal(secondDescriptor.fileUrl, `stratomicon-plugin://localhost/system-file/${tokenTwo}`);

    // Boundary Unhandled returns null cleanly.
    const pastEnd = await secondDescriptor.navigateSibling(1);
    assert.equal(pastEnd, null);

    // Target plugin/slot mismatch revokes the returned grant immediately and returns null.
    const mismatched = await secondDescriptor.navigateSibling(-1);
    assert.equal(mismatched, null);
    assert.deepEqual(revokedTokens, [tokenMismatch]);

    // Vault epoch drift during async step revokes the newly minted token and returns null.
    const staleResult = await firstDescriptor.navigateSibling(-1);
    assert.equal(staleResult, null);
    assert.deepEqual(revokedTokens, [tokenMismatch, tokenStale]);

    // Further steps on a stale epoch do not even invoke transport.
    const stepCountBefore = stepCalls.length;
    assert.equal(await firstDescriptor.navigateSibling(1), null);
    assert.equal(stepCalls.length, stepCountBefore);
});
