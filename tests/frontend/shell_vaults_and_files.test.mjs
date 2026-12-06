// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for vault switching, vault management, folder pickers, and file handling settings.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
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
        globalObject: {
            HTMLElement: MockElement,
            addEventListener() {},
            customElements: doc.customElements,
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
