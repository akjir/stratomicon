// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared test harness for mounting Stratomicon with the core `app-base` workspace plugin
 * and an in-memory fake CoreApi transport.
 */

import { mountApp as mountShellApp } from "../../../frontend/app.js";
import * as appBasePluginModule from "../../../plugins/core/app-base/ui/app-base.js";
import {
    formatRawNomText,
    normalizeTabWidth,
} from "../../../plugins/core/app-base/ui/raw_editor_editing.js";
import {
    buildRenamedVaultFolderPath,
    rewriteFolderPrefix,
    validateVaultFolderName,
} from "../../../plugins/core/app-base/ui/workspace_helpers.js";

const INTERLINK_PATTERN = /\[\[([a-z0-9][a-z0-9_-]*)(?:#([a-z0-9][a-z0-9_-]*))?(?:\|([^\]]+))?\]\]/g;

/**
 * Creates a fake in-memory CoreApi transport pre-seeded with welcome, design, and task template docs.
 * @param {{ includeBinaryFile?: boolean, includeRawTextFile?: boolean, platformCapabilities?: object }} [transportOptions] Optional non-.nom fixture and capability overrides.
 * @returns {object}
 */
export function createFakeTransport(transportOptions = {}) {
    const calls = {
        createDocument: [],
        createFolder: [],
        deleteDocument: [],
        moveDocument: [],
        moveVaultFile: [],
        pluginMoveVaultFile: [],
        pluginRenameFolder: [],
        pluginSetConfigOption: [],
        renameFolder: [],
        revealFileInExplorer: [],
        saveDocument: [],
        saveRawNom: [],
        saveRawNomFile: [],
        saveRawTextFile: [],
        setConfigOption: [],
        validateRawNom: [],
    };
    const configStore = {
        modules: {
            editor: {
                auto_format: true,
                auto_indent: true,
                tab_width: 4,
                ...(transportOptions.editorConfig ?? {}),
            },
        },
        plugins: {},
    };
    const folders = new Set(["projects", "templates"]);
    const rawFiles = createInitialRawFiles(transportOptions);
    const invalidNomFiles = createInitialInvalidNomFiles(transportOptions);
    const unindexedDocBackups = new Map();
    for (const rawPath of rawFiles.keys()) {
        recordAncestorFolders(folders, rawPath);
    }
    for (const invalidPath of invalidNomFiles.keys()) {
        recordAncestorFolders(folders, invalidPath);
    }
    for (const extraFolder of transportOptions.extraFolders ?? []) {
        recordFolderPathAndAncestors(folders, extraFolder);
    }
    const docs = createInitialDocuments();
    const platformCapabilities = {
        externalOpenSupported: true,
        fileChooserSupported: true,
        folderPickerSupported: true,
        iosArchitectedUntested: true,
        platform: "linux",
        revealInExplorerSupported: true,
        ...(transportOptions.platformCapabilities ?? {}),
    };
    let createdCounter = 1;

    const buildStats = () => ({
        blockCount: [...docs.values()].reduce((sum, entry) => sum + entry.document.blocks.length, 0),
        brokenLinkCount: 0,
        documentCount: docs.size,
        linkCount: 0,
        templateCount: [...docs.values()].filter((entry) => entry.document.kind === "template").length,
    });

    const buildSummaries = () =>
        [...docs.values()].map((entry) => ({
            blockCount: entry.document.blocks.length,
            id: entry.document.id,
            kind: entry.document.kind,
            relativePath: entry.relativePath,
            tags: entry.document.tags,
            templateId: entry.document.templateId,
            titlePlain: extractStemFromPath(entry.relativePath),
        }));

    const buildResolvedDetail = (entry) => ({
        ...JSON.parse(JSON.stringify(entry)),
        backlinks: resolveBacklinks(docs, entry.document.id),
        outgoingLinks: resolveOutgoingLinks(docs, entry.document.blocks),
        stats: buildStats(),
        title: extractStemFromPath(entry.relativePath),
    });

    return {
        calls,
        kind: "tauri",
        async createDocument(request) {
            calls.createDocument.push(JSON.parse(JSON.stringify(request)));
            const nextId = `${request.kind === "template" ? "tpl" : "doc"}-new-${createdCounter}`;
            createdCounter += 1;
            const fallbackStem = (request.title || "Untitled").trim() || "Untitled";
            const relativePath =
                request.relativePath ??
                `${request.kind === "template" ? "templates/" : ""}${fallbackStem}.nom`;
            recordAncestorFolders(folders, relativePath);
            const blocks =
                request.templateId && docs.has(request.templateId)
                    ? JSON.parse(JSON.stringify(docs.get(request.templateId).document.blocks))
                    : [];
            const detail = {
                backlinks: [],
                document: {
                    blocks,
                    id: nextId,
                    kind: request.kind ?? "note",
                    tags: [],
                    templateId: request.templateId ?? null,
                },
                outgoingLinks: [],
                queryResults: [],
                rawNom: `document "${nextId}" {\n    kind "${request.kind ?? "note"}"\n}\n`,
                relativePath,
                title: extractStemFromPath(relativePath),
            };
            docs.set(nextId, detail);
            return buildResolvedDetail(detail);
        },
        async createFolder(relativePath) {
            calls.createFolder.push(relativePath);
            if (!relativePath || relativePath.includes("..")) {
                throw new Error("Folder path must be a safe relative vault path.");
            }
            const normalized = relativePath.trim().replace(/^\/+|\/+$/g, "");
            let prefix = "";
            for (const segment of normalized.split("/")) {
                prefix = prefix ? `${prefix}/${segment}` : segment;
                folders.add(prefix);
            }
            return [...folders].sort();
        },
        async deleteDocument(documentId) {
            calls.deleteDocument.push(documentId);
            docs.delete(documentId);
            return buildStats();
        },
        async getConfig() {
            return JSON.parse(JSON.stringify(configStore));
        },
        async getDocument(documentId) {
            const detail = docs.get(documentId);
            if (!detail) {
                throw createCodedError("document_not_found", "Document was not found.");
            }
            return buildResolvedDetail(detail);
        },
        async getPlatformCapabilities() {
            return { ...platformCapabilities };
        },
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                health: "ready",
                mode: "local_vault",
                vaultPath: "/tmp/demo-vault",
            };
        },
        async listDocuments() {
            return buildSummaries();
        },
        async listFolders() {
            return [...folders].sort();
        },
        async listPlugins() {
            return [createAppBasePluginDescriptor()];
        },
        async listVaultFiles() {
            return [
                ...[...docs.values()].map((entry) => ({
                    documentId: entry.document.id,
                    fileName: entry.relativePath.split("/").pop(),
                    isNom: true,
                    relativePath: entry.relativePath,
                    sizeBytes: entry.rawNom.length,
                })),
                ...[...invalidNomFiles.values()].map((entry) => ({
                    documentId: null,
                    fileName: entry.fileName,
                    isNom: true,
                    relativePath: entry.relativePath,
                    sizeBytes: entry.sizeBytes,
                })),
                ...[...rawFiles.values()].map((entry) => ({
                    documentId: null,
                    fileName: entry.fileName,
                    isNom: false,
                    relativePath: entry.relativePath,
                    sizeBytes: entry.sizeBytes,
                })),
            ];
        },
        async moveDocument(documentId, newRelativePath) {
            calls.moveDocument.push({ documentId, newRelativePath });
            const existing = docs.get(documentId);
            if (!existing) {
                throw new Error("Document was not found.");
            }
            assertUniqueMoveTarget(docs, documentId, newRelativePath);
            existing.relativePath = newRelativePath;
            existing.title = extractStemFromPath(newRelativePath);
            recordAncestorFolders(folders, newRelativePath);
            return buildResolvedDetail(existing);
        },
        async moveVaultFile(oldRelativePath, newRelativePath) {
            calls.moveVaultFile.push({ newRelativePath, oldRelativePath });
            return executeFakeVaultFileMove(
                docs,
                rawFiles,
                folders,
                oldRelativePath,
                newRelativePath,
                buildResolvedDetail
            );
        },
        async openVault(rawPath) {
            return {
                documents: buildSummaries(),
                files: await this.listVaultFiles(),
                folders: [...folders].sort(),
                stats: buildStats(),
                vaultPath: rawPath ?? "/tmp/demo-vault",
            };
        },
        async openVaultFile(relativePath) {
            const invalidEntry = invalidNomFiles.get(relativePath);
            if (invalidEntry) {
                return JSON.parse(JSON.stringify(invalidEntry));
            }
            for (const docEntry of docs.values()) {
                if (docEntry.relativePath === relativePath) {
                    return {
                        detail: buildResolvedDetail(docEntry),
                        kind: "native_nom",
                        relativePath,
                    };
                }
            }
            const entry = rawFiles.get(relativePath);
            if (!entry) {
                throw new Error(`Missing raw file ${relativePath}.`);
            }
            return JSON.parse(JSON.stringify(entry));
        },
        async pluginGetConfig(_pluginId, scope, key = null) {
            const bucket =
                scope?.kind === "plugin"
                    ? configStore.plugins[scope.name] ?? {}
                    : configStore.modules[scope?.name] ?? {};
            if (typeof key === "string" && key.length > 0) {
                return bucket[key] ?? null;
            }
            return JSON.parse(JSON.stringify(bucket));
        },
        async pluginMoveVaultFile(pluginId, oldRelativePath, newRelativePath) {
            calls.pluginMoveVaultFile.push({ newRelativePath, oldRelativePath, pluginId });
            if (pluginId !== "app-base") {
                throw new Error("Plugin does not hold the required file:write permission.");
            }
            return executeFakeVaultFileMove(
                docs,
                rawFiles,
                folders,
                oldRelativePath,
                newRelativePath,
                buildResolvedDetail
            );
        },
        async pluginRenameFolder(pluginId, oldRelativePath, newName) {
            calls.pluginRenameFolder.push({ newName, oldRelativePath, pluginId });
            if (pluginId !== "app-base") {
                throw createCodedError(
                    "plugin_permission_denied",
                    "Plugin does not hold the required file:write permission."
                );
            }
            return executeFakeFolderRename(docs, rawFiles, folders, oldRelativePath, newName);
        },
        async pluginSetConfigOption(pluginId, key, value, scope = null) {
            calls.pluginSetConfigOption.push({ key, pluginId, scope, value });
            const resolvedScope = scope ?? { kind: "plugin", name: pluginId };
            const container =
                resolvedScope.kind === "plugin" ? configStore.plugins : configStore.modules;
            const sectionName = resolvedScope.name;
            if (!container[sectionName]) {
                container[sectionName] = {};
            }
            container[sectionName][key] = value;
            return JSON.parse(JSON.stringify(container[sectionName]));
        },
        async renameFolder(oldRelativePath, newName) {
            calls.renameFolder.push({ newName, oldRelativePath });
            return executeFakeFolderRename(docs, rawFiles, folders, oldRelativePath, newName);
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
        async revealFileInExplorer(relativePath) {
            calls.revealFileInExplorer.push(relativePath);
            if (!platformCapabilities.revealInExplorerSupported) {
                throw new Error("Revealing files in explorer is unsupported on this platform.");
            }
            return null;
        },
        async saveDocument(document) {
            calls.saveDocument.push(JSON.parse(JSON.stringify(document)));
            const existing = docs.get(document.id);
            existing.document = JSON.parse(JSON.stringify(document));
            existing.rawNom = `document "${document.id}" {\n    kind "${document.kind}"\n}\n`;
            return buildResolvedDetail(existing);
        },
        async saveRawNom(documentId, rawSource) {
            calls.saveRawNom.push({ documentId, rawSource });
            const diagnostic = diagnoseFakeNom(rawSource);
            if (diagnostic !== null) {
                throw createCodedError(diagnostic.code, diagnostic.message);
            }
            const existing = docs.get(documentId);
            existing.rawNom = rawSource;
            return buildResolvedDetail(existing);
        },
        async saveRawNomFile(relativePath, rawSource) {
            calls.saveRawNomFile.push({ rawSource, relativePath });
            const diagnostic = diagnoseFakeNom(rawSource);
            let existingDoc = null;
            for (const entry of docs.values()) {
                if (entry.relativePath === relativePath) {
                    existingDoc = entry;
                    break;
                }
            }
            if (diagnostic !== null) {
                if (existingDoc !== null) {
                    unindexedDocBackups.set(relativePath, existingDoc);
                    docs.delete(existingDoc.document.id);
                }
                const invalidEntry = {
                    diagnostic,
                    fileName: relativePath.split("/").pop() ?? relativePath,
                    kind: "invalid_nom",
                    rawNom: rawSource,
                    relativePath,
                    sizeBytes: Buffer.byteLength(rawSource, "utf8"),
                    title: extractStemFromPath(relativePath),
                };
                invalidNomFiles.set(relativePath, invalidEntry);
                return {
                    diagnostic,
                    rawNom: rawSource,
                    relativePath,
                    stats: buildStats(),
                    status: "invalid",
                    title: invalidEntry.title,
                };
            }
            invalidNomFiles.delete(relativePath);
            const editorOptions = configStore.modules.editor ?? {};
            const shouldFormat = editorOptions.auto_format !== false;
            const tabWidth = normalizeTabWidth(editorOptions.tab_width);
            const persistedSource = shouldFormat
                ? formatRawNomText(rawSource, tabWidth)
                : rawSource;
            let targetDoc = existingDoc ?? unindexedDocBackups.get(relativePath) ?? null;
            unindexedDocBackups.delete(relativePath);
            const idMatch = persistedSource.match(/document\s+"([^"]+)"/);
            const parsedId = idMatch ? idMatch[1] : null;
            if (targetDoc === null) {
                const resolvedId = parsedId ?? `doc-recovered-${createdCounter}`;
                createdCounter += 1;
                targetDoc = {
                    backlinks: [],
                    document: {
                        blocks: [{ body: "Recovered content", id: "blk-1", type: "text" }],
                        id: resolvedId,
                        kind: "note",
                        tags: [],
                        templateId: null,
                    },
                    outgoingLinks: [],
                    queryResults: [],
                    rawNom: persistedSource,
                    relativePath,
                    title: extractStemFromPath(relativePath),
                };
            } else {
                if (parsedId && parsedId !== targetDoc.document.id) {
                    docs.delete(targetDoc.document.id);
                    targetDoc.document.id = parsedId;
                }
                targetDoc.rawNom = persistedSource;
                targetDoc.relativePath = relativePath;
                targetDoc.title = extractStemFromPath(relativePath);
            }
            docs.set(targetDoc.document.id, targetDoc);
            return {
                detail: buildResolvedDetail(targetDoc),
                status: "valid",
            };
        },
        async saveRawTextFile(relativePath, content) {
            calls.saveRawTextFile.push({ content, relativePath });
            const existing = rawFiles.get(relativePath);
            existing.content = content;
            existing.sizeBytes = Buffer.byteLength(content, "utf8");
            return JSON.parse(JSON.stringify(existing));
        },
        async setConfigOption(scope, key, value) {
            calls.setConfigOption.push({ key, scope, value });
            const container =
                scope?.kind === "plugin" ? configStore.plugins : configStore.modules;
            const sectionName = scope?.name ?? "editor";
            if (!container[sectionName]) {
                container[sectionName] = {};
            }
            container[sectionName][key] = value;
            return JSON.parse(JSON.stringify(configStore));
        },
        async validateRawNom(rawSource, relativePath = null) {
            calls.validateRawNom.push({ rawSource, relativePath });
            const diagnostic = diagnoseFakeNom(rawSource);
            return {
                diagnostic,
                valid: diagnostic === null,
            };
        },
    };
}

/**
 * Mounts Stratomicon's App Shell with the `app-base` core plugin pre-wired into `importPluginModule`.
 * @param {object} [options] Options forwarded to `frontend/app.js#mountApp`.
 * @returns {object}
 */
export function mountApp(options = {}) {
    return mountShellApp({
        importPluginModule: async (url) => {
            if (typeof url === "string" && url.endsWith("/app-base/ui/app-base.js")) {
                return appBasePluginModule;
            }
            return null;
        },
        ...options,
    });
}

/**
 * Appends backlinks emitted by a single source document that reference `targetDocumentId`.
 * @param {object} sourceEntry Source document entry.
 * @param {string} targetDocumentId Target document identifier.
 * @param {Array<object>} backlinks Output accumulator.
 */
function appendMatchingBacklinks(sourceEntry, targetDocumentId, backlinks) {
    for (const link of extractBlockLinks(sourceEntry.document.blocks)) {
        if (link.targetDocumentId === targetDocumentId) {
            backlinks.push({
                label: link.label,
                sourceBlockId: link.sourceBlockId,
                sourceDocumentId: sourceEntry.document.id,
                sourceField: link.sourceField,
                sourceRelativePath: sourceEntry.relativePath,
                sourceTitlePlain: extractStemFromPath(sourceEntry.relativePath),
            });
        }
    }
}

/**
 * Throws if another document already occupies `newRelativePath` case-insensitively.
 * @param {Map<string, object>} docs Active document store.
 * @param {string} documentId Moving document identifier.
 * @param {string} newRelativePath Destination relative vault path.
 */
function assertUniqueMoveTarget(docs, documentId, newRelativePath) {
    const targetLower = newRelativePath.toLowerCase();
    for (const other of docs.values()) {
        if (other.document.id !== documentId && other.relativePath.toLowerCase() === targetLower) {
            throw new Error("Target file path already exists in the vault.");
        }
    }
}

/**
 * Collects all text fields from a single block object for interlink extraction.
 * @param {object} block Document block DTO.
 * @returns {Array<string>}
 */
function collectBlockTexts(block) {
    const texts = [];
    if (typeof block.body === "string") {
        texts.push(block.body);
    }
    if (typeof block.heading === "string") {
        texts.push(block.heading);
    }
    if (typeof block.text === "string") {
        texts.push(block.text);
    }
    for (const entry of block.entries ?? []) {
        if (typeof entry.value === "string") {
            texts.push(entry.value);
        }
    }
    for (const item of block.items ?? []) {
        if (typeof item.text === "string") {
            texts.push(item.text);
        }
    }
    return texts;
}

/**
 * Creates the core `app-base` plugin descriptor fixture.
 * @returns {object}
 */
function createAppBasePluginDescriptor() {
    return {
        description: "Mandatory core visual workspace plugin.",
        fileHandlers: [],
        id: "app-base",
        name: "Workspace",
        origin: "core",
        packageFormat: "directory",
        permissions: ["config:read", "config:write", "file:read", "file:write"],
        required: true,
        riskCategory: "inspectable_script",
        riskLabel: "Medium",
        riskLevel: "medium",
        status: "active",
        sync: null,
        ui: {
            entry: "ui/app-base.js",
            styles: "ui/app-base.css",
            tagName: null,
        },
        uiSlots: [
            {
                default: true,
                id: "nom-workspace",
                order: 10,
                region: "viewport",
                tabs: true,
                title: "Workspace",
            },
            {
                id: "editor-settings",
                order: 20,
                region: "settings",
                title: "Editor",
            },
        ],
        version: "0.1.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };
}

/**
 * Builds the default seeded Map of mock `.nom` documents.
 * @returns {Map<string, object>}
 */
function createInitialDocuments() {
    return new Map([
        [
            "doc-welcome",
            {
                backlinks: [],
                document: {
                    blocks: [
                        {
                            entries: [{ key: "status", value: "active" }],
                            id: "blk-props",
                            type: "properties",
                        },
                        {
                            body: "Initial body text.",
                            id: "blk-intro",
                            type: "text",
                        },
                        {
                            id: "blk-steps",
                            items: [{ done: false, text: "First step" }],
                            type: "checklist",
                        },
                    ],
                    id: "doc-welcome",
                    kind: "note",
                    tags: ["guide"],
                    templateId: "tpl-note",
                },
                outgoingLinks: [],
                queryResults: [],
                rawNom: "document \"doc-welcome\" {\n    kind \"note\"\n}\n",
                relativePath: "Welcome to Stratomicon.nom",
                title: "Welcome to Stratomicon",
            },
        ],
        [
            "doc-core-design",
            {
                backlinks: [],
                document: {
                    blocks: [{ body: "Core details.", id: "blk-1", type: "text" }],
                    id: "doc-core-design",
                    kind: "note",
                    tags: ["core"],
                    templateId: null,
                },
                outgoingLinks: [],
                queryResults: [],
                rawNom: "document \"doc-core-design\" {\n    kind \"note\"\n}\n",
                relativePath: "projects/Core architecture.nom",
                title: "Core architecture",
            },
        ],
        [
            "tpl-task",
            {
                backlinks: [],
                document: {
                    blocks: [
                        {
                            entries: [{ key: "status", value: "open" }],
                            id: "tpl-blk-props",
                            type: "properties",
                        },
                        {
                            body: "Template body text.",
                            id: "tpl-blk-intro",
                            type: "text",
                        },
                        {
                            id: "tpl-blk-steps",
                            items: [{ done: false, text: "Template step" }],
                            type: "checklist",
                        },
                    ],
                    id: "tpl-task",
                    kind: "template",
                    tags: ["task"],
                    templateId: null,
                },
                outgoingLinks: [],
                queryResults: [],
                rawNom: "document \"tpl-task\" {\n    kind \"template\"\n}\n",
                relativePath: "templates/Structured task.nom",
                title: "Structured task",
            },
        ],
    ]);
}

/**
 * Builds the optional Map of non-`.nom` raw text and binary file fixtures.
 * @param {{ includeBinaryFile?: boolean, includeRawTextFile?: boolean }} transportOptions Fixture toggles.
 * @returns {Map<string, object>}
 */
function createInitialRawFiles(transportOptions) {
    const rawFileEntries = [];
    if (transportOptions.includeRawTextFile) {
        rawFileEntries.push([
            "scratch/notes.txt",
            {
                content: "Plain note text",
                fileName: "notes.txt",
                kind: "raw_text",
                relativePath: "scratch/notes.txt",
                sizeBytes: 15,
            },
        ]);
    }
    if (transportOptions.includeRootReadmeFile) {
        rawFileEntries.push([
            "README",
            {
                content: "Root readme file",
                fileName: "README",
                kind: "raw_text",
                relativePath: "README",
                sizeBytes: 16,
            },
        ]);
    }
    if (transportOptions.includeBinaryFile) {
        rawFileEntries.push([
            "dumps/archive.bin",
            {
                detectedType: "Binary file (.bin)",
                fileName: "archive.bin",
                kind: "binary_unsupported",
                relativePath: "dumps/archive.bin",
                sizeBytes: 2048,
            },
        ]);
    }
    return new Map(rawFileEntries);
}

/**
 * Seeds optional pre-existing malformed `.nom` vault files for testing forced Raw mode on open.
 * @param {{ invalidNomFiles?: Array<{ diagnostic?: NomDiagnostic, rawNom: string, relativePath: string }> }} transportOptions Optional fixture entries.
 * @returns {Map<string, object>}
 */
function createInitialInvalidNomFiles(transportOptions) {
    const map = new Map();
    for (const item of transportOptions.invalidNomFiles ?? []) {
        const rawNom = String(item.rawNom ?? "");
        const relativePath = String(item.relativePath ?? "");
        const diagnostic =
            item.diagnostic ??
            diagnoseFakeNom(rawNom) ?? {
                code: "nom_unexpected_token",
                endColumn: Math.max(2, rawNom.split("\n")[0].length + 1),
                endLine: 1,
                endOffset: rawNom.split("\n")[0].length,
                message: "Unexpected token in .nom source. (line 1)",
                startColumn: 1,
                startLine: 1,
                startOffset: 0,
            };
        map.set(relativePath, {
            diagnostic,
            fileName: relativePath.split("/").pop() ?? relativePath,
            kind: "invalid_nom",
            rawNom,
            relativePath,
            sizeBytes: Buffer.byteLength(rawNom, "utf8"),
            title: extractStemFromPath(relativePath),
        });
    }
    return map;
}

/**
 * Produces a realistic structured [`NomDiagnostic`] for fake transport `.nom` test fixtures.
 * @param {string} rawSource Candidate raw `.nom` text.
 * @returns {NomDiagnostic | null}
 */
function diagnoseFakeNom(rawSource) {
    const source = String(rawSource ?? "");
    const brokenIndex = source.indexOf("BROKEN_SYNTAX");
    if (brokenIndex !== -1) {
        const prefix = source.slice(0, brokenIndex);
        const lines = prefix.split("\n");
        const startLine = lines.length;
        const startColumn = lines[lines.length - 1].length + 1;
        const tokenLength = "BROKEN_SYNTAX".length;
        return {
            code: "nom_unexpected_token",
            endColumn: startColumn + tokenLength,
            endLine: startLine,
            endOffset: brokenIndex + tokenLength,
            message: `Document syntax contains an unexpected token. (line ${startLine})`,
            startColumn,
            startLine,
            startOffset: brokenIndex,
        };
    }
    if (source.trim().length === 0 || !source.includes("document ")) {
        const firstLineLength = source.split("\n")[0].length;
        return {
            code: "nom_expected_document",
            endColumn: Math.max(2, firstLineLength + 1),
            endLine: 1,
            endOffset: firstLineLength,
            message: "Expected top-level document block. (line 1)",
            startColumn: 1,
            startLine: 1,
            startOffset: 0,
        };
    }
    return null;
}

/**
 * Builds an Error instance carrying a backend-compatible `code` property.
 * @param {string} code Machine-readable error code.
 * @param {string} message Sanitized Sentence-case message.
 * @returns {Error}
 */
function createCodedError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

/**
 * Executes an in-memory vault folder rename with case-insensitive folder and file collision checks.
 * @param {Map<string, object>} docs Active document store.
 * @param {Map<string, object>} rawFiles Active non-`.nom` file store.
 * @param {Set<string>} folders Known vault folder paths.
 * @param {string} oldRelativePath Source relative folder path.
 * @param {string} newName Replacement single folder segment name.
 * @returns {{ folders: Array<string>, movedDocumentCount: number, newRelativePath: string, oldRelativePath: string }}
 */
function executeFakeFolderRename(docs, rawFiles, folders, oldRelativePath, newName) {
    const normalizedOld = String(oldRelativePath ?? "").trim().replace(/^\/+|\/+$/g, "");
    if (!normalizedOld || normalizedOld.includes("..")) {
        throw createCodedError(
            "invalid_relative_folder_path",
            "Folder path must be a safe relative vault path."
        );
    }
    if (!folders.has(normalizedOld)) {
        throw createCodedError("folder_not_found", "Requested vault folder was not found.");
    }
    const validation = validateVaultFolderName(newName);
    if (!validation.valid) {
        throw createCodedError(
            "invalid_folder_name",
            "Folder name must be a single valid folder name."
        );
    }
    const newRelativePath = buildRenamedVaultFolderPath(normalizedOld, validation.trimmed);
    if (newRelativePath === normalizedOld) {
        return {
            folders: [...folders].sort(),
            movedDocumentCount: 0,
            newRelativePath,
            oldRelativePath: normalizedOld,
        };
    }

    assertNoFolderRenameCollision(docs, rawFiles, folders, normalizedOld, newRelativePath);

    const updatedFolders = [];
    for (const folder of folders) {
        updatedFolders.push(rewriteFolderPrefix(folder, normalizedOld, newRelativePath) ?? folder);
    }
    folders.clear();
    for (const folder of updatedFolders) {
        folders.add(folder);
    }

    let movedDocumentCount = 0;
    for (const docEntry of docs.values()) {
        const rewritten = rewriteFolderPrefix(docEntry.relativePath, normalizedOld, newRelativePath);
        if (rewritten) {
            docEntry.relativePath = rewritten;
            movedDocumentCount += 1;
        }
    }

    const updatedRawEntries = [];
    for (const [relativePath, entry] of rawFiles.entries()) {
        const rewritten = rewriteFolderPrefix(relativePath, normalizedOld, newRelativePath);
        if (rewritten) {
            updatedRawEntries.push([rewritten, { ...entry, relativePath: rewritten }]);
        } else {
            updatedRawEntries.push([relativePath, entry]);
        }
    }
    rawFiles.clear();
    for (const [relativePath, entry] of updatedRawEntries) {
        rawFiles.set(relativePath, entry);
    }

    return {
        folders: [...folders].sort(),
        movedDocumentCount,
        newRelativePath,
        oldRelativePath: normalizedOld,
    };
}

/**
 * Throws coded collision errors when `newRelativePath` matches an existing folder or file.
 * @param {Map<string, object>} docs Active document store.
 * @param {Map<string, object>} rawFiles Active non-`.nom` file store.
 * @param {Set<string>} folders Known vault folder paths.
 * @param {string} oldRelativePath Source folder path being renamed.
 * @param {string} newRelativePath Proposed destination folder path.
 */
function assertNoFolderRenameCollision(docs, rawFiles, folders, oldRelativePath, newRelativePath) {
    const oldLower = oldRelativePath.toLowerCase();
    const targetLower = newRelativePath.toLowerCase();
    if (oldLower === targetLower) {
        return;
    }
    for (const folder of folders) {
        if (folder.toLowerCase() === targetLower) {
            throw createCodedError(
                "folder_already_exists",
                "A folder with that name already exists in this location."
            );
        }
    }
    for (const docEntry of docs.values()) {
        if (docEntry.relativePath.toLowerCase() === targetLower) {
            throw createCodedError(
                "target_path_is_file",
                "A file with that name already exists in this location."
            );
        }
    }
    for (const rawPath of rawFiles.keys()) {
        if (rawPath.toLowerCase() === targetLower) {
            throw createCodedError(
                "target_path_is_file",
                "A file with that name already exists in this location."
            );
        }
    }
}

/**
 * Adds a relative folder path and all of its ancestor folders to `folders`.
 * @param {Set<string>} folders Folder registry set.
 * @param {string} folderPath Relative folder path.
 */
function recordFolderPathAndAncestors(folders, folderPath) {
    const normalized = String(folderPath ?? "").trim().replace(/^\/+|\/+$/g, "");
    if (!normalized) {
        return;
    }
    let prefix = "";
    for (const segment of normalized.split("/")) {
        prefix = prefix ? `${prefix}/${segment}` : segment;
        folders.add(prefix);
    }
}

/**
 * Executes an in-memory `.nom` or non-`.nom` vault file move or rename with collision validation.
 * @param {Map<string, object>} docs Active document store.
 * @param {Map<string, object>} rawFiles Active non-`.nom` file store.
 * @param {Set<string>} folders Known vault folder paths.
 * @param {string} oldRelativePath Source vault-relative path.
 * @param {string} newRelativePath Destination vault-relative path.
 * @param {(entry: object) => object} buildResolvedDetail Document detail resolver.
 * @returns {object}
 */
function executeFakeVaultFileMove(
    docs,
    rawFiles,
    folders,
    oldRelativePath,
    newRelativePath,
    buildResolvedDetail
) {
    for (const docEntry of docs.values()) {
        if (docEntry.relativePath !== oldRelativePath) {
            continue;
        }
        if (!newRelativePath.toLowerCase().endsWith(".nom")) {
            throw new Error("Document path must end with .nom.");
        }
        assertUniqueMoveTarget(docs, docEntry.document.id, newRelativePath);
        docEntry.relativePath = newRelativePath;
        docEntry.title = extractStemFromPath(newRelativePath);
        recordAncestorFolders(folders, newRelativePath);
        const detail = buildResolvedDetail(docEntry);
        return {
            document: detail,
            documentId: docEntry.document.id,
            fileName: newRelativePath.split("/").pop(),
            isNom: true,
            newRelativePath,
            oldRelativePath,
            sizeBytes: docEntry.rawNom.length,
        };
    }

    const rawEntry = rawFiles.get(oldRelativePath);
    if (!rawEntry) {
        throw new Error(`Vault file was not found: ${oldRelativePath}`);
    }
    if (newRelativePath.toLowerCase().endsWith(".nom")) {
        throw new Error("Non-.nom files cannot be renamed to .nom.");
    }
    const targetLower = newRelativePath.toLowerCase();
    for (const existingPath of rawFiles.keys()) {
        if (existingPath !== oldRelativePath && existingPath.toLowerCase() === targetLower) {
            throw new Error("Target file path already exists in the vault.");
        }
    }
    rawFiles.delete(oldRelativePath);
    const nextFileName = newRelativePath.split("/").pop();
    const updatedRaw = {
        ...rawEntry,
        fileName: nextFileName,
        relativePath: newRelativePath,
    };
    rawFiles.set(newRelativePath, updatedRaw);
    recordAncestorFolders(folders, newRelativePath);
    return {
        document: null,
        documentId: null,
        fileName: nextFileName,
        isNom: false,
        newRelativePath,
        oldRelativePath,
        sizeBytes: updatedRaw.sizeBytes,
    };
}

/**
 * Extracts all `[[document-id#block-id|label]]` interlinks across a document's blocks.
 * @param {Array<object>} blocks Document block array.
 * @returns {Array<object>}
 */
function extractBlockLinks(blocks) {
    const links = [];
    for (const block of blocks ?? []) {
        extractLinksFromTexts(collectBlockTexts(block), block, links);
    }
    return links;
}

/**
 * Appends parsed interlink records from a list of text fields belonging to one block.
 * @param {Array<string>} texts Text values to scan.
 * @param {object} block Source block DTO.
 * @param {Array<object>} links Output accumulator.
 */
function extractLinksFromTexts(texts, block, links) {
    for (const text of texts) {
        scanInterlinksInText(text, block, links);
    }
}

/**
 * Derives the filename stem from a vault-relative `.nom` path.
 * @param {string} relativePath Vault-relative path.
 * @returns {string}
 */
function extractStemFromPath(relativePath) {
    const base = String(relativePath ?? "").split("/").pop() ?? "";
    return base.toLowerCase().endsWith(".nom") ? base.slice(0, -4) : base;
}

/**
 * Adds all ancestor folder paths for a vault-relative file path to the folder set.
 * @param {Set<string>} folders Folder registry set.
 * @param {string} relativePath Vault-relative file path.
 */
function recordAncestorFolders(folders, relativePath) {
    const segments = relativePath.split("/");
    let folderPrefix = "";
    for (let i = 0; i < segments.length - 1; i += 1) {
        folderPrefix = folderPrefix ? `${folderPrefix}/${segments[i]}` : segments[i];
        folders.add(folderPrefix);
    }
}

/**
 * Resolves incoming backlinks targeting `targetDocumentId` across all documents.
 * @param {Map<string, object>} docs Active document store.
 * @param {string} targetDocumentId Target document identifier.
 * @returns {Array<object>}
 */
function resolveBacklinks(docs, targetDocumentId) {
    const backlinks = [];
    for (const other of docs.values()) {
        if (other.document.id === targetDocumentId) {
            continue;
        }
        appendMatchingBacklinks(other, targetDocumentId, backlinks);
    }
    return backlinks;
}

/**
 * Resolves outgoing links from a document's blocks against the active document store.
 * @param {Map<string, object>} docs Active document store.
 * @param {Array<object>} blocks Source document blocks.
 * @returns {Array<object>}
 */
function resolveOutgoingLinks(docs, blocks) {
    return extractBlockLinks(blocks).map((link) => {
        const target = docs.get(link.targetDocumentId) ?? null;
        return {
            ...link,
            resolved: target !== null,
            targetRelativePath: target ? target.relativePath : null,
            targetTitlePlain: target ? extractStemFromPath(target.relativePath) : null,
        };
    });
}

/**
 * Scans a single text string for interlinks and appends records to `links`.
 * @param {string} text Raw text string.
 * @param {object} block Source block DTO.
 * @param {Array<object>} links Output accumulator.
 */
function scanInterlinksInText(text, block, links) {
    INTERLINK_PATTERN.lastIndex = 0;
    let match = INTERLINK_PATTERN.exec(text);
    while (match !== null) {
        links.push({
            label: match[3] ?? null,
            sourceBlockId: block.id ?? null,
            sourceField: block.type ?? "text",
            targetBlockId: match[2] ?? null,
            targetDocumentId: match[1],
        });
        match = INTERLINK_PATTERN.exec(text);
    }
}
