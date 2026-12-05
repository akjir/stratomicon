// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for vault switching, vault management, folder pickers, and file handling settings.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";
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
    const appBaseModule = await import("../../plugins/core/app-base/ui/app-base.js");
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
        document: {
            blocks: [{ body: "Hello world", id: "blk-1", type: "text" }],
            id: "doc-welcome",
            kind: "note",
            tags: [],
            templateId: null,
        },
        outgoingLinks: [],
        queryResults: [],
        rawNom: 'document "doc-welcome" {\n    kind "note"\n}\n',
        relativePath: "Welcome.nom",
        stats: {
            blockCount: 1,
            brokenLinkCount: 0,
            documentCount: 1,
            linkCount: 0,
            templateCount: 0,
        },
        title: "Welcome",
    };

    const pluginModules = new Map([
        ["mock-plugin://app-base/ui/app-base.js", appBaseModule],
        [
            "mock-plugin://ext-viewer/ui/ext.js",
            {
                activate(context) {
                    externalPluginFileViews = context.shell.fileViews;
                },
            },
        ],
    ]);

    const transport = createSkeletonTransport({
        async getDocument() {
            return welcomeDetail;
        },
        async listDocuments() {
            return [
                {
                    blockCount: 1,
                    id: "doc-welcome",
                    kind: "note",
                    relativePath: "Welcome.nom",
                    tags: [],
                    templateId: null,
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
                {
                    active: true,
                    description: "Core workspace",
                    enabled: true,
                    fileHandlers: [],
                    id: "app-base",
                    name: "Stratomicon Base",
                    origin: "core",
                    permissions: ["config:read", "config:write", "file:read", "file:write"],
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/app-base.js", styles: null, tagName: null },
                    uiSlots: [{ id: "nom-workspace", region: "viewport" }],
                },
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
                    documentId: "doc-welcome",
                    fileName: "Welcome.nom",
                    isNom: true,
                    relativePath: "Welcome.nom",
                    sizeBytes: 42,
                },
                {
                    documentId: null,
                    fileName: "spec.pdf",
                    isNom: false,
                    relativePath: "notes/daily/spec.pdf",
                    sizeBytes: 1024,
                },
                {
                    documentId: null,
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
                documents: await this.listDocuments(),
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
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        importPluginModule: async (url) => pluginModules.get(url),
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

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
            .getElementById("left-panel-body")
            .querySelectorAll('[data-vault-file-path]');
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
        assert.equal(doc.getElementById("status-message").textContent, "Opened spec.pdf externally.");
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
