// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for reactive CoreApi event propagation across app-base, app-log, and external plugins.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";

test("reactive core events update app-base file tree, protect dirty drafts, unload external plugins on vault switch, and update app-log", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = {
        addEventListener() {},
        clearInterval,
        clearTimeout,
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener() {},
        setInterval,
        setTimeout,
    };
    const eventSubscribers = new Set();
    const emitCoreEvent = (envelope) => {
        for (const handler of [...eventSubscribers]) {
            handler(envelope);
        }
    };

    let activeVaultPath = "/vault-alpha";
    let vaultEpoch = 1;
    let eventSeq = 1;
    const documentsById = new Map([
        [
            "doc-welcome",
            {
                backlinks: [],
                document: {
                    blocks: [{ body: "Initial body", id: "blk-1", type: "text" }],
                    id: "doc-welcome",
                    kind: "note",
                    tags: [],
                    templateId: null,
                },
                outgoingLinks: [],
                queryResults: [],
                rawNom: 'document "doc-welcome" {\n\tkind "note"\n\tblock "blk-1" text {\n\t\tbody "Initial body"\n\t}\n}\n',
                relativePath: "Welcome.nom",
                title: "Welcome",
                stats: {
                    blockCount: 1,
                    brokenLinkCount: 0,
                    documentCount: 1,
                    linkCount: 0,
                    templateCount: 0,
                },
            },
        ],
    ]);
    let vaultFolders = [];
    let configState = {
        configPath: "/app/config.nom",
        modules: {
            app: { left_panel_open: true, right_panel_open: true, window_frame: "custom" },
            global: { language: "en", theme: "dark" },
            logging: { enabled: false, include_plugins: true, level: "info" },
            server: {
                allow_remote_vault_switch: false,
                auto_start: false,
                bind_address: "127.0.0.1:3847",
                mcp_enabled: true,
            },
        },
        plugins: {},
        rawNom: "config {}\n",
    };
    let activePlugins = [
        {
            description: "Base workspace.",
            fileHandlers: [],
            id: "app-base",
            name: "Workspace",
            origin: "core",
            permissions: ["config:read", "config:write", "file:read", "file:write"],
            required: true,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/app-base.js", styles: "ui/app-base.css" },
            uiSlots: [
                { default: true, id: "nom-workspace", region: "viewport", tabs: true, title: "Workspace" },
            ],
            version: "0.1.0",
        },
        {
            description: "Log viewer.",
            fileHandlers: [],
            id: "app-log",
            name: "Diagnostic logs",
            origin: "core",
            permissions: ["config:read", "config:write", "log:read", "log:manage"],
            required: false,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/app-log.js", styles: "ui/app-log.css" },
            uiSlots: [
                { id: "log-ribbon", region: "ribbon_bottom", title: "Diagnostic logs" },
                { id: "log-viewer", region: "viewport", tabs: false, title: "Diagnostic logs" },
            ],
            version: "0.1.0",
        },
        {
            description: "Alpha vault plugin.",
            fileHandlers: [],
            id: "ext-alpha",
            name: "External Alpha",
            origin: "external",
            permissions: [],
            required: false,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/alpha.js", styles: "ui/alpha.css" },
            uiSlots: [{ id: "alpha-status", region: "status_bar", title: "Alpha" }],
            version: "1.0.0",
        },
    ];
    let logSnapshot = {
        activeFileName: "stratomicon_test.log",
        activeFilePath: "/tmp/stratomicon_test.log",
        enabled: false,
        errorCount: 0,
        headerSummary: "v0.1.0 · linux · vault",
        includePlugins: true,
        lines: [],
        metadata: {
            appVersion: "0.1.0",
            includePlugins: true,
            minimumLevel: "info",
            platform: "linux",
            sessionStartUtc: "2026-11-28T20:00:00Z",
            vaultId: "vault",
        },
        minimumLevel: "info",
        pluginSources: [],
        revision: 1,
        totalEntries: 0,
        warningCount: 0,
    };

    const lifecycleLog = [];
    const stemFromPath = (relativePath) => {
        const base = String(relativePath ?? "").split("/").pop() ?? "";
        return base.toLowerCase().endsWith(".nom") ? base.slice(0, -4) : base;
    };
    const buildSummaries = () =>
        [...documentsById.values()].map((detail) => ({
            id: detail.document.id,
            kind: detail.document.kind,
            relativePath: detail.relativePath,
            tags: detail.document.tags,
            templateId: detail.document.templateId,
            titlePlain: stemFromPath(detail.relativePath),
        }));
    const buildFiles = () =>
        [...documentsById.values()].map((detail) => ({
            documentId: detail.document.id,
            fileName: detail.relativePath.split("/").pop(),
            isNom: true,
            relativePath: detail.relativePath,
            sizeBytes: detail.rawNom.length,
        }));

    const configWrites = [];
    const transport = {
        kind: "tauri",
        async getConfig() {
            return structuredClone(configState);
        },
        async getDocument(documentId) {
            const detail = documentsById.get(documentId);
            if (!detail) {
                throw new Error("Document was not found.");
            }
            return structuredClone(detail);
        },
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                eventSeq,
                health: "ready",
                mode: "local_vault",
                vaultEpoch,
                vaultPath: activeVaultPath,
                vaultState: activeVaultPath ? "open" : "closed",
            };
        },
        async getServerStatus() {
            return {
                allowRemoteVaultSwitch: configState.modules.server.allow_remote_vault_switch,
                autoStart: false,
                bindAddress: "127.0.0.1:3847",
                listenAddress: null,
                mcpEnabled: true,
                mcpUrl: null,
                mode: "embedded",
                state: "stopped",
            };
        },
        async getWindowState() {
            return {
                available: true,
                decorated: false,
                frameMode: "custom",
                maximized: false,
                platform: "linux",
            };
        },
        async listDocuments() {
            return buildSummaries();
        },
        async listFolders() {
            return [...vaultFolders];
        },
        async listPlugins() {
            return structuredClone(activePlugins);
        },
        async listVaultFiles() {
            return buildFiles();
        },
        async listVaults() {
            return {
                activeVaultId: activeVaultPath ? "vlt-alpha" : null,
                activeVaultPath,
                vaults: activeVaultPath
                    ? [{ id: "vlt-alpha", name: "VaultAlpha", parentPath: "/", path: activeVaultPath }]
                    : [],
            };
        },
        async openVault(rawPath) {
            activeVaultPath = rawPath ?? "/vault-alpha";
            return {
                documents: buildSummaries(),
                files: buildFiles(),
                folders: [...vaultFolders],
                stats: {
                    blockCount: documentsById.size,
                    brokenLinkCount: 0,
                    documentCount: documentsById.size,
                    linkCount: 0,
                    templateCount: 0,
                },
                vaultPath: activeVaultPath,
            };
        },
        async pluginGetConfig(_pluginId, scope) {
            if (scope?.kind === "module") {
                return structuredClone(configState.modules[scope.name] ?? {});
            }
            return {};
        },
        async pluginGetLogs() {
            return structuredClone(logSnapshot);
        },
        async pluginSetConfigOption(pluginId, key, value, scope = null) {
            const targetName = scope?.name ?? pluginId;
            configWrites.push({ key, scope: scope ?? { kind: "plugin", name: pluginId }, value });
            if (configState.modules[targetName]) {
                configState.modules[targetName][key] = value;
                return structuredClone(configState.modules[targetName]);
            }
            return { [key]: value };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
        async setConfigOption(scope, key, value) {
            configWrites.push({ key, scope, value });
            if (scope?.kind === "module" && configState.modules[scope.name]) {
                configState.modules[scope.name][key] = value;
            }
            return structuredClone(configState);
        },
        subscribeEvents(handler) {
            eventSubscribers.add(handler);
            return () => {
                eventSubscribers.delete(handler);
            };
        },
    };

    const appBaseModule = await import("../../plugins/core/app-base/ui/app-base.js");
    const appLogModule = await import("../../plugins/core/app-log/ui/app-log.js");
    const importPluginModule = async (url) => {
        if (url === "mock-plugin://app-base/ui/app-base.js") {
            return appBaseModule;
        }
        if (url === "mock-plugin://app-log/ui/app-log.js") {
            return appLogModule;
        }
        if (url === "mock-plugin://ext-alpha/ui/alpha.js") {
            return {
                activate() {
                    lifecycleLog.push("activate:ext-alpha");
                    return {
                        dispose() {
                            lifecycleLog.push("dispose:ext-alpha");
                        },
                    };
                },
            };
        }
        if (url === "mock-plugin://ext-beta/ui/beta.js") {
            return {
                activate() {
                    lifecycleLog.push("activate:ext-beta");
                    return {
                        dispose() {
                            lifecycleLog.push("dispose:ext-beta");
                        },
                    };
                },
            };
        }
        throw new Error(`Unexpected module URL ${url}`);
    };

    const app = mountApp({
        autoSaveDebounceMs: 5000,
        documentObject: doc,
        globalObject,
        importPluginModule,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();
        assert.deepEqual(lifecycleLog, ["activate:ext-alpha"]);

        // 1. External API creates a folder and a document: app-base file tree updates automatically!
        vaultFolders = ["api-inbox"];
        documentsById.set("doc-api", {
            backlinks: [],
            document: {
                blocks: [{ body: "Created via HTTP API", id: "blk-a", type: "text" }],
                id: "doc-api",
                kind: "note",
                tags: [],
                templateId: null,
            },
            outgoingLinks: [],
            queryResults: [],
            rawNom: 'document "doc-api" {\n\tkind "note"\n}\n',
            relativePath: "api-inbox/API Created Note.nom",
            title: "API Created Note",
            stats: {
                blockCount: 2,
                brokenLinkCount: 0,
                documentCount: 2,
                linkCount: 0,
                templateCount: 0,
            },
        });
        eventSeq += 1;
        emitCoreEvent({
            event: { relativePath: "api-inbox", type: "folder_created" },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        eventSeq += 1;
        emitCoreEvent({
            event: {
                documentId: "doc-api",
                kind: "note",
                relativePath: "api-inbox/API Created Note.nom",
                type: "document_created",
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await new Promise((resolve) => setTimeout(resolve, 120));
        await flushMicrotasks();

        const fileTreeText = doc.getElementById("document-list")?.textContent ?? "";
        assert.ok(
            fileTreeText.includes("api-inbox") && fileTreeText.includes("API Created Note"),
            `app-base file tree must update reactively on API create, got: ${fileTreeText}`
        );

        // 1b. External API renames a folder: shell dispatches core:folder:renamed and updates file tree.
        vaultFolders = ["api-archive"];
        const createdApiDoc = documentsById.get("doc-api");
        createdApiDoc.relativePath = "api-archive/API Created Note.nom";
        eventSeq += 1;
        emitCoreEvent({
            event: {
                newRelativePath: "api-archive",
                oldRelativePath: "api-inbox",
                type: "folder_renamed",
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await new Promise((resolve) => setTimeout(resolve, 120));
        await flushMicrotasks();

        const renamedTreeText = doc.getElementById("document-list")?.textContent ?? "";
        assert.ok(
            renamedTreeText.includes("api-archive") && !renamedTreeText.includes("api-inbox"),
            `app-base file tree must update reactively on folder_renamed, got: ${renamedTreeText}`
        );

        // 2. External update on a CLEAN open document refreshes it seamlessly.
        const welcome = documentsById.get("doc-welcome");
        welcome.document.blocks[0].body = "Welcome Updated Externally";
        welcome.rawNom = 'document "doc-welcome" {\n\tkind "note"\n\tblock "blk-1" text {\n\t\tbody "Welcome Updated Externally"\n\t}\n}\n';
        eventSeq += 1;
        emitCoreEvent({
            event: {
                documentId: "doc-welcome",
                relativePath: "Welcome.nom",
                type: "document_updated",
            },
            seq: eventSeq,
            source: "sync",
            vaultEpoch,
        });
        await new Promise((resolve) => setTimeout(resolve, 120));
        await flushMicrotasks();
        assert.ok(
            (doc.getElementById("display-blocks")?.textContent ?? "").includes(
                "Welcome Updated Externally"
            ),
            "clean active document must reload automatically on external update"
        );

        // 3. External update on a DIRTY open document preserves local edits and reveals conflict banner.
        doc.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        doc.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const rawEditor = doc.getElementById("raw-nom-editor");
        rawEditor.value = 'document "doc-welcome" {\n\tkind "note"\n\tblock "blk-1" text {\n\t\tbody "Unsaved Local Draft"\n\t}\n}\n';
        welcome.document.blocks[0].body = "Remote Conflict Version";
        welcome.rawNom = 'document "doc-welcome" {\n\tkind "note"\n\tblock "blk-1" text {\n\t\tbody "Remote Conflict Version"\n\t}\n}\n';
        eventSeq += 1;
        emitCoreEvent({
            event: {
                documentId: "doc-welcome",
                relativePath: "Welcome.nom",
                type: "document_updated",
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await new Promise((resolve) => setTimeout(resolve, 120));
        await flushMicrotasks();

        assert.ok(
            rawEditor.value.includes("Unsaved Local Draft"),
            "dirty local draft must NOT be overwritten by external update"
        );
        const conflictBanner = doc.getElementById("external-change-banner");
        assert.equal(conflictBanner?.hidden, false, "external-change banner must appear for dirty conflicts");
        doc.getElementById("external-change-reload-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            rawEditor.value.includes("Remote Conflict Version"),
            "clicking Reload from disk must load the external version"
        );
        assert.equal(conflictBanner?.hidden, true);

        // 3b. External move updates active path chip and Display title in place; external delete removes document from tree.
        doc.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        doc.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        welcome.relativePath = "archive/Welcome Moved.nom";
        welcome.title = "Welcome Moved";
        eventSeq += 1;
        emitCoreEvent({
            event: {
                documentId: "doc-welcome",
                newRelativePath: "archive/Welcome Moved.nom",
                oldRelativePath: "Welcome.nom",
                type: "document_moved",
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await new Promise((resolve) => setTimeout(resolve, 120));
        await flushMicrotasks();
        assert.equal(doc.getElementById("doc-path-button")?.textContent, "archive/Welcome Moved.nom");
        assert.equal(
            doc.getElementById("display-title-slot")?.querySelector("h1")?.textContent,
            "Welcome Moved",
            "external document_moved must update active Display title from new filename stem"
        );

        // 3c. External rename of a linked document updates [[doc-api]] chip live inside active Display view.
        welcome.document.blocks[0].body = "Reference [[doc-api]].";
        eventSeq += 1;
        emitCoreEvent({
            event: {
                documentId: "doc-welcome",
                relativePath: "archive/Welcome Moved.nom",
                type: "document_updated",
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await new Promise((resolve) => setTimeout(resolve, 120));
        await flushMicrotasks();
        assert.equal(
            doc.getElementById("display-blocks")?.querySelector(".nom-link")?.textContent,
            "API Created Note"
        );

        const apiDoc = documentsById.get("doc-api");
        apiDoc.relativePath = "api-archive/API Renamed Live.nom";
        apiDoc.title = "API Renamed Live";
        eventSeq += 1;
        emitCoreEvent({
            event: {
                documentId: "doc-api",
                newRelativePath: "api-archive/API Renamed Live.nom",
                oldRelativePath: "api-archive/API Created Note.nom",
                type: "document_moved",
            },
            seq: eventSeq,
            source: "mcp",
            vaultEpoch,
        });
        await new Promise((resolve) => setTimeout(resolve, 120));
        await flushMicrotasks();
        assert.equal(
            doc.getElementById("display-blocks")?.querySelector(".nom-link")?.textContent,
            "API Renamed Live",
            "renaming a target document externally must live-update rendered [[doc-id]] chips in active document"
        );

        documentsById.delete("doc-api");
        eventSeq += 1;
        emitCoreEvent({
            event: {
                documentId: "doc-api",
                relativePath: "api-archive/API Renamed Live.nom",
                type: "document_deleted",
            },
            seq: eventSeq,
            source: "mcp",
            vaultEpoch,
        });
        await new Promise((resolve) => setTimeout(resolve, 120));
        await flushMicrotasks();
        assert.equal(
            (doc.getElementById("document-list")?.textContent ?? "").includes("API Renamed Live"),
            false,
            "external delete must remove document from app-base file tree"
        );

        // 4. External config_changed enables logging -> app-log mounts ribbon icon and updates on logs_updated.
        assert.equal(doc.getElementById("ribbon-log-button"), null);
        configState.modules.logging.enabled = true;
        logSnapshot.enabled = true;
        eventSeq += 1;
        emitCoreEvent({
            event: {
                keys: ["enabled"],
                scope: { kind: "module", name: "logging" },
                type: "config_changed",
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await flushMicrotasks();
        const ribbonLogButton = doc.getElementById("ribbon-log-button");
        assert.notEqual(
            ribbonLogButton,
            null,
            "app-log must reactively mount bottom ribbon button when logging.enabled turns true externally"
        );
        ribbonLogButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        logSnapshot.revision = 2;
        logSnapshot.totalEntries = 1;
        logSnapshot.lines = [
            {
                isHeader: false,
                level: "info",
                sourceLabel: "CORE",
                text: "2026-11-28T20:01:00.000Z [INFO] [CORE] api.reactive_ping",
            },
        ];
        eventSeq += 1;
        emitCoreEvent({
            event: {
                errorCount: 0,
                revision: 2,
                totalEntries: 1,
                type: "logs_updated",
                warningCount: 0,
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await new Promise((resolve) => setTimeout(resolve, 140));
        await flushMicrotasks();
        assert.ok(
            (doc.getElementById("log-viewer-console")?.textContent ?? "").includes(
                "api.reactive_ping"
            ),
            "app-log console must refresh reactively on logs_updated without polling"
        );

        // 4b. Embedded server remote vault switch checkbox in Settings persists to config.nom.
        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        doc.getElementById("settings-tab-server").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const remoteSwitchRow = doc.getElementById("server-remote-vault-switch-row");
        const remoteSwitchCheckbox = doc.getElementById("server-remote-vault-switch-checkbox");
        assert.equal(remoteSwitchRow?.hidden, false);
        assert.equal(remoteSwitchCheckbox?.checked, false);
        remoteSwitchCheckbox.checked = true;
        remoteSwitchCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.ok(
            configWrites.some(
                (entry) =>
                    entry.scope?.name === "server" &&
                    entry.key === "allow_remote_vault_switch" &&
                    entry.value === true
            ),
            "toggling remote vault switch checkbox must persist server.allow_remote_vault_switch"
        );
        doc.getElementById("settings-close-button").dispatchEvent({ type: "click" });

        // 5. Vault switch (vault_closed -> vault_opened) unloads ext-alpha and loads ext-beta!
        activeVaultPath = null;
        vaultEpoch += 1;
        eventSeq += 1;
        activePlugins = activePlugins.filter((plugin) => plugin.origin === "core");
        emitCoreEvent({
            event: { previousVaultPath: "/vault-alpha", type: "vault_closed" },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await flushMicrotasks();
        assert.ok(
            lifecycleLog.includes("dispose:ext-alpha"),
            "vault_closed must dispose outgoing vault external UI plugins"
        );

        activeVaultPath = "/vault-beta";
        vaultEpoch += 1;
        eventSeq += 1;
        activePlugins = [
            ...activePlugins,
            {
                description: "Beta vault plugin.",
                fileHandlers: [],
                id: "ext-beta",
                name: "External Beta",
                origin: "external",
                permissions: [],
                required: false,
                riskLevel: "medium",
                status: "active",
                ui: { entry: "ui/beta.js", styles: "ui/beta.css" },
                uiSlots: [{ id: "beta-status", region: "status_bar", title: "Beta" }],
                version: "1.0.0",
            },
        ];
        emitCoreEvent({
            event: {
                stats: {
                    blockCount: 1,
                    brokenLinkCount: 0,
                    documentCount: 1,
                    linkCount: 0,
                    templateCount: 0,
                },
                vaultId: "vlt-beta",
                vaultPath: "/vault-beta",
                type: "vault_opened",
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await flushMicrotasks();
        assert.ok(
            lifecycleLog.includes("activate:ext-beta"),
            "vault_opened must activate incoming vault external UI plugins"
        );
    } finally {
        app.dispose();
    }
});
