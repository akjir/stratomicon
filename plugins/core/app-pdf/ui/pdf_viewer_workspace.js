// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Multi-window `app-pdf:viewer` Tile Window controller mirroring `app-media:viewer`:
 * dedicated multi-window PDF viewer (no Ribbon icon) with Right `WindowShell` drawers for
 * `Inspector` and `Tools`, reactive vault/plugin lifecycle updates, and authoritative
 * `shell.openVaultFile(...)` opening for toolkit outputs.
 */

import { createPdfInspectorController } from "./pdf_inspector_view.js";
import {
    APP_PDF_PLUGIN_ID,
    PDF_MIME_TYPE,
    collectVaultPdfFiles,
    extractFileName,
    extractParentFolder,
    isPdfRelativePath,
} from "./pdf_model.js";
import { createPdfToolkitController } from "./pdf_toolkit_panel.js";
import { createPdfViewportController } from "./pdf_viewport.js";

const EVENT_REFRESH_DEBOUNCE_MS = 120;
const HIDDEN_TILE_TRIM_DELAY_MS = 15_000;

/**
 * @typedef {{
 *   container: HTMLElement,
 *   explicitSiblingPaths: Array<string> | null,
 *   fileName: string,
 *   inspectorController: ReturnType<typeof createPdfInspectorController> | null,
 *   isTileHidden: boolean,
 *   lastInspectionState: import("./pdf_viewport.js").PdfViewportInspectionState | null,
 *   relativePath: string | null,
 *   scope: {
 *     add: (disposer: (() => void) | null | undefined) => () => void,
 *     dispose: () => void,
 *     signal: AbortSignal | null,
 *   },
 *   signal: AbortSignal | null,
 *   sizeBytes: number,
 *   systemFile: Readonly<ShellSystemFileDescriptor> | null,
 *   toolkitController: ReturnType<typeof createPdfToolkitController> | null,
 *   viewportController: ReturnType<typeof createPdfViewportController> | null,
 *   windowId: string,
 *   windowShell: Readonly<WindowShellApi>,
 * }} PdfViewerWindowRuntime
 */

/**
 * Creates the multi-window PDF viewer controller shared by all open `app-pdf:viewer` panes.
 * @param {{
 *   context: ShellPluginContext,
 *   documentObject: Document,
 *   globalObject: StratomiconGlobalObject,
 *   hiddenTileTrimDelayMs?: number,
 *   onStateChanged: () => void,
 * }} options Controller dependencies.
 */
export function createPdfViewerWorkspaceController(options) {
    const { context, documentObject, globalObject, onStateChanged } = options;
    const hiddenTileTrimDelayMs =
        typeof options.hiddenTileTrimDelayMs === "number" &&
        Number.isFinite(options.hiddenTileTrimDelayMs) &&
        options.hiddenTileTrimDelayMs >= 0
            ? options.hiddenTileTrimDelayMs
            : HIDDEN_TILE_TRIM_DELAY_MS;
    const shell = context.shell;
    const transport = context.transport;

    /** @type {Map<string, PdfViewerWindowRuntime>} */
    const openWindows = new Map();
    /** @type {Map<string, Record<string, unknown>>} */
    const savedWindowStates = new Map();
    /** @type {Array<VaultFileEntry>} */
    let allPdfs = [];
    /** @type {Array<string>} */
    let allVaultPaths = [];
    let cacheBustSequence = 0;
    let disposed = false;
    let hasLoadedVaultFiles = false;
    let loadGeneration = 0;
    let pendingForceReload = false;
    let wasmEnabled = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let eventRefreshTimerId = null;
    /** @type {Set<string>} */
    const pendingReloadPaths = new Set();

    const clearEventRefreshTimer = () => {
        if (eventRefreshTimerId !== null) {
            clearTimeout(eventRefreshTimerId);
            eventRefreshTimerId = null;
        }
    };

    const disposeViewport = (pane) => {
        if (pane.viewportController !== null) {
            pane.viewportController.dispose();
            pane.viewportController = null;
        }
    };

    const revokeSystemFileDescriptor = (descriptor) => {
        if (
            descriptor &&
            typeof descriptor === "object" &&
            typeof (/** @type {{ revoke?: unknown }} */ (descriptor).revoke) === "function"
        ) {
            void Promise.resolve(/** @type {{ revoke: () => unknown }} */ (descriptor).revoke()).catch(
                () => {}
            );
        }
    };

    const revokePaneSystemFile = (pane, exceptGrantToken = null) => {
        const activeSystemFile = pane.systemFile;
        if (
            activeSystemFile === null ||
            (exceptGrantToken !== null && activeSystemFile.grantToken === exceptGrantToken)
        ) {
            return;
        }
        pane.systemFile = null;
        revokeSystemFileDescriptor(activeSystemFile);
    };

    const resolvePlatformActionSupport = () => {
        const platformCaps = shell.getPlatformCapabilities?.() ?? null;
        return {
            externalOpenSupported:
                (typeof transport?.openFileExternally === "function" ||
                    typeof transport?.call === "function") &&
                platformCaps?.externalOpenSupported !== false,
            revealSupported:
                typeof transport?.revealFileInExplorer === "function" &&
                platformCaps?.revealInExplorerSupported !== false,
        };
    };

    const upsertVaultPdfEntry = (relativePath, fileName, sizeBytes) => {
        if (typeof relativePath !== "string" || relativePath.length === 0) {
            return;
        }
        if (!allVaultPaths.includes(relativePath)) {
            allVaultPaths.push(relativePath);
        }
        if (!isPdfRelativePath(relativePath)) {
            return;
        }
        const existingIndex = allPdfs.findIndex((entry) => entry.relativePath === relativePath);
        const resolvedName =
            typeof fileName === "string" && fileName.length > 0
                ? fileName
                : extractFileName(relativePath);
        const resolvedSize =
            typeof sizeBytes === "number" && Number.isFinite(sizeBytes) && sizeBytes >= 0
                ? sizeBytes
                : 0;
        if (existingIndex >= 0) {
            if (resolvedSize > 0 && allPdfs[existingIndex].sizeBytes === 0) {
                allPdfs[existingIndex] = {
                    ...allPdfs[existingIndex],
                    fileName: resolvedName,
                    sizeBytes: resolvedSize,
                };
            }
            return;
        }
        allPdfs.push({
            entityDirective: null,
            entityId: null,
            fileName: resolvedName,
            isNom: false,
            relativePath,
            sizeBytes: resolvedSize,
        });
        allPdfs.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    };

    const syncDrawerControllers = (pane, forceEmpty = false) => {
        const fallbackFile =
            pane.systemFile !== null
                ? {
                      displayPath: pane.systemFile.displayPath,
                      fileName:
                          pane.systemFile.fileName || extractFileName(pane.systemFile.displayPath),
                      grantToken: pane.systemFile.grantToken,
                      relativePath: pane.systemFile.displayPath,
                      sizeBytes: pane.systemFile.sizeBytes,
                      sourceKind: /** @type {"system"} */ ("system"),
                  }
                : pane.relativePath !== null
                  ? {
                        displayPath: pane.relativePath,
                        fileName: pane.fileName || extractFileName(pane.relativePath),
                        relativePath: pane.relativePath,
                        sizeBytes: pane.sizeBytes,
                        sourceKind: /** @type {"vault"} */ ("vault"),
                    }
                  : null;
        const state = forceEmpty
            ? {
                  error: null,
                  file: null,
                  loading: false,
                  report: null,
                  wasmEnabled,
              }
            : (pane.lastInspectionState ?? {
                  error: null,
                  file: fallbackFile,
                  loading: false,
                  report: null,
                  wasmEnabled,
              });
        pane.inspectorController?.update(state);
        pane.toolkitController?.update(state);
    };

    const resolveSiblingsForPane = (pane) => {
        if (pane.relativePath === null) {
            return [];
        }
        if (
            Array.isArray(pane.explicitSiblingPaths) &&
            pane.explicitSiblingPaths.includes(pane.relativePath)
        ) {
            /** @type {Map<string, VaultFileEntry>} */
            const byPath = new Map();
            for (const entry of allPdfs) {
                byPath.set(entry.relativePath, entry);
            }
            /** @type {Array<VaultFileEntry>} */
            const explicitEntries = [];
            for (const siblingPath of pane.explicitSiblingPaths) {
                const matched = byPath.get(siblingPath);
                if (matched) {
                    explicitEntries.push(matched);
                } else if (!hasLoadedVaultFiles || siblingPath === pane.relativePath) {
                    explicitEntries.push(buildFallbackEntry(siblingPath));
                }
            }
            if (explicitEntries.length > 0) {
                return explicitEntries;
            }
        }
        const parentFolder = extractParentFolder(pane.relativePath);
        return allPdfs.filter((entry) => extractParentFolder(entry.relativePath) === parentFolder);
    };

    const resolveActiveEntry = (pane) => {
        if (pane.relativePath === null) {
            return null;
        }
        const matched = allPdfs.find((entry) => entry.relativePath === pane.relativePath) ?? null;
        if (matched !== null) {
            pane.fileName = matched.fileName;
            pane.sizeBytes = matched.sizeBytes;
            return matched;
        }
        return {
            fileName: pane.fileName || extractFileName(pane.relativePath),
            relativePath: pane.relativePath,
            sizeBytes: pane.sizeBytes,
        };
    };

    const syncWindowHeader = (pane) => {
        if (pane.systemFile !== null) {
            const activeName =
                pane.systemFile.fileName || extractFileName(pane.systemFile.displayPath);
            pane.windowShell.setTitle(activeName);
            pane.windowShell.setSubtitle(pane.systemFile.displayPath);
            pane.windowShell.setHeaderBadge("PDF", "neutral");
            return;
        }
        if (pane.relativePath === null) {
            pane.windowShell.setTitle("PDF viewer");
            pane.windowShell.setSubtitle(null);
            pane.windowShell.setHeaderBadge(null);
            return;
        }
        const activeName = pane.fileName || extractFileName(pane.relativePath);
        pane.windowShell.setTitle(activeName);
        pane.windowShell.setSubtitle(pane.relativePath);
        const report = pane.lastInspectionState?.report ?? null;
        if (report !== null && report.pageCount > 0) {
            pane.windowShell.setHeaderBadge(
                `PDF · ${report.pageCount}p`,
                report.isEncrypted ? "warn" : "info"
            );
        } else {
            pane.windowShell.setHeaderBadge("PDF", "info");
        }
    };

    const renderEmptySurface = (pane, message) => {
        disposeViewport(pane);
        pane.lastInspectionState = null;
        const root = documentObject.createElement("div");
        root.className = "app-pdf-viewer-root";
        const empty =
            typeof context.ui?.components?.createEmptyState === "function"
                ? context.ui.components.createEmptyState(documentObject, {
                      className: "app-pdf-viewer-empty",
                      description: message,
                      title: "PDF viewer",
                  })
                : buildFallbackEmptySurface(documentObject, message);
        root.appendChild(empty);
        pane.container.replaceChildren(root);
        syncDrawerControllers(pane, true);
    };

    const copySummaryText = async (summaryText) => {
        if (typeof summaryText !== "string" || summaryText.length === 0) {
            return;
        }
        if (typeof shell.copyText === "function") {
            const copied = Boolean(await shell.copyText(summaryText).catch(() => false));
            shell.notify(
                copied ? "Copied PDF inspection summary." : "Could not copy PDF summary.",
                copied ? "success" : "warn"
            );
            return;
        }
        const clipboard = globalObject?.navigator?.clipboard;
        if (clipboard && typeof clipboard.writeText === "function") {
            try {
                await clipboard.writeText(summaryText);
                shell.notify("Copied PDF inspection summary.", "success");
            } catch {
                shell.notify("Could not copy PDF summary.", "warn");
            }
        }
    };

    const openCreatedVaultPdf = (createdPath) => {
        if (typeof shell.openVaultFile === "function") {
            void shell.openVaultFile(createdPath, { newWindow: true });
        }
    };

    const revealVaultFile = (targetPath) => {
        if (typeof transport?.revealFileInExplorer === "function") {
            void transport.revealFileInExplorer(targetPath).catch((error) => {
                const reason =
                    error instanceof Error && error.message ? error.message : "Could not reveal file.";
                shell.notify(reason, "error");
            });
        }
    };

    const openExternalVaultFile = (targetPath) => {
        if (typeof transport?.openFileExternally === "function") {
            void transport.openFileExternally(targetPath).catch((error) => {
                const reason =
                    error instanceof Error && error.message
                        ? error.message
                        : "Could not open PDF externally.";
                shell.notify(reason, "error");
            });
        }
    };

    const createViewportForPane = (pane, activeEntry, siblings) => {
        const host = documentObject.createElement("div");
        host.className = "app-pdf-viewer-root";
        pane.container.replaceChildren(host);
        const { externalOpenSupported, revealSupported } = resolvePlatformActionSupport();
        pane.viewportController = createPdfViewportController({
            canRestore: () => !pane.isTileHidden,
            container: host,
            documentObject,
            externalOpenSupported,
            file: activeEntry,
            files: context.files,
            getKnownVaultPaths: () => allVaultPaths,
            getVaultEpoch: () => shell.getVaultEpoch?.() ?? null,
            globalObject,
            inlinePanels: false,
            loaderScope: "workspace",
            log: context.log,
            notify: (message, tone) => shell.notify(message, tone),
            onCopySummary: (text) => void copySummaryText(text),
            onInspectionChanged: (nextState) => {
                pane.lastInspectionState = nextState;
                syncWindowHeader(pane);
                syncDrawerControllers(pane);
            },
            onNavigateSibling: (nextRelativePath) => {
                const matched =
                    allPdfs.find((entry) => entry.relativePath === nextRelativePath) ?? null;
                pane.relativePath = nextRelativePath;
                pane.fileName = matched?.fileName ?? extractFileName(nextRelativePath);
                pane.sizeBytes = matched?.sizeBytes ?? 0;
                syncWindowView(pane);
                onStateChanged();
            },
            onOpenFileHandlingSettings:
                typeof shell.openSettings === "function"
                    ? () => shell.openSettings("file_handling")
                    : null,
            onToggleDrawer: (viewId) => {
                pane.windowShell.activateDrawerView("right", viewId);
                pane.windowShell.setDrawerOpen("right", true);
            },
            revealSupported,
            showDrawerToolbarButtons: typeof pane.windowShell.registerDrawerView !== "function",
            siblings,
            signal: pane.signal ?? context.signal,
            transport,
            ui: context.ui ?? null,
            wasmEnabled,
        });
    };

    const syncWindowView = (pane, syncOptions = {}) => {
        if (disposed || !openWindows.has(pane.windowId)) {
            return;
        }
        syncWindowHeader(pane);

        if (pane.systemFile !== null) {
            const systemEntry = {
                displayPath: pane.systemFile.displayPath,
                fileName: pane.systemFile.fileName || extractFileName(pane.systemFile.displayPath),
                fileUrl: pane.systemFile.fileUrl,
                grantToken: pane.systemFile.grantToken,
                mimeType: pane.systemFile.mimeType,
                readBase64: pane.systemFile.readBase64,
                relativePath: pane.systemFile.displayPath,
                sizeBytes: pane.systemFile.sizeBytes,
                sourceKind: /** @type {"system"} */ ("system"),
            };
            const targetKey = `system:${systemEntry.grantToken}`;
            if (pane.viewportController !== null) {
                pane.viewportController.setSiblings([]);
                pane.viewportController.setWasmEnabled(wasmEnabled);
                if (pane.viewportController.getCurrentSourceKey() !== targetKey) {
                    pane.viewportController.loadFile(systemEntry);
                } else if (!pane.isTileHidden) {
                    pane.viewportController.restoreIfTrimmed();
                }
                return;
            }
            createViewportForPane(pane, systemEntry, []);
            return;
        }

        if (pane.relativePath === null) {
            renderEmptySurface(
                pane,
                "Open a .pdf file from Documents to view, inspect, and transform it here."
            );
            return;
        }

        const matchedInVault =
            allPdfs.find((entry) => entry.relativePath === pane.relativePath) ?? null;
        if (hasLoadedVaultFiles && matchedInVault === null) {
            renderEmptySurface(pane, `PDF not found in vault: ${pane.relativePath}`);
            return;
        }

        const activeEntry = resolveActiveEntry(pane);
        if (activeEntry === null) {
            return;
        }
        const siblings = resolveSiblingsForPane(pane);

        if (pane.viewportController !== null) {
            pane.viewportController.setSiblings(siblings);
            pane.viewportController.setWasmEnabled(wasmEnabled);
            const targetKey = `vault:${activeEntry.relativePath}`;
            if (pane.viewportController.getCurrentSourceKey() !== targetKey) {
                pane.viewportController.loadFile(activeEntry);
            } else if (
                syncOptions.cacheBustToken &&
                (syncOptions.forceReload ||
                    (Array.isArray(syncOptions.changedPaths) &&
                        syncOptions.changedPaths.includes(activeEntry.relativePath)))
            ) {
                pane.viewportController.reload(syncOptions.cacheBustToken);
            } else if (!pane.isTileHidden) {
                pane.viewportController.restoreIfTrimmed();
            }
            return;
        }

        createViewportForPane(pane, activeEntry, siblings);
    };

    const refreshWasmAvailability = async () => {
        if (disposed || typeof transport?.listPlugins !== "function") {
            return;
        }
        try {
            const descriptors = await transport.listPlugins();
            if (disposed || !Array.isArray(descriptors)) {
                return;
            }
            const selfDescriptor =
                descriptors.find((entry) => entry?.id === APP_PDF_PLUGIN_ID) ?? null;
            const nextWasmEnabled = Boolean(selfDescriptor?.wasmEnabled);
            if (nextWasmEnabled !== wasmEnabled) {
                wasmEnabled = nextWasmEnabled;
                for (const pane of openWindows.values()) {
                    pane.viewportController?.setWasmEnabled(wasmEnabled);
                    syncDrawerControllers(pane);
                }
            }
        } catch {
            // Keep last known WASM availability on transient listing failure.
        }
    };

    const refreshVaultPdfs = async (refreshOptions = {}) => {
        if (disposed || typeof transport?.listVaultFiles !== "function") {
            return;
        }
        clearEventRefreshTimer();
        if (refreshOptions?.bustCache) {
            pendingForceReload = true;
        }
        loadGeneration += 1;
        const currentGeneration = loadGeneration;
        const capturedEpoch = shell.getVaultEpoch?.() ?? null;
        try {
            const vaultFiles = await transport.listVaultFiles();
            if (
                disposed ||
                currentGeneration !== loadGeneration ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            allVaultPaths = Array.isArray(vaultFiles)
                ? vaultFiles
                      .filter((entry) => typeof entry?.relativePath === "string")
                      .map((entry) => entry.relativePath)
                : [];
            allPdfs = collectVaultPdfFiles(vaultFiles);
            hasLoadedVaultFiles = true;
            const changedPaths = [...pendingReloadPaths];
            pendingReloadPaths.clear();
            const forceReload = pendingForceReload;
            pendingForceReload = false;
            let cacheBustToken = null;
            if (forceReload || changedPaths.length > 0) {
                cacheBustSequence += 1;
                cacheBustToken = cacheBustSequence;
            }
            for (const pane of openWindows.values()) {
                syncWindowView(pane, { cacheBustToken, changedPaths, forceReload });
            }
        } catch (error) {
            if (!disposed) {
                void context.log?.warn?.("pdf.viewer_list_failed", {
                    code: String(error?.code ?? "unknown"),
                });
            }
        }
    };

    const scheduleVaultRefresh = () => {
        clearEventRefreshTimer();
        eventRefreshTimerId = setTimeout(() => {
            eventRefreshTimerId = null;
            if (!disposed) {
                void refreshVaultPdfs();
            }
        }, EVENT_REFRESH_DEBOUNCE_MS);
    };

    const cleanupPane = (pane) => {
        disposeViewport(pane);
        revokePaneSystemFile(pane);
        pane.inspectorController?.dispose();
        pane.inspectorController = null;
        pane.toolkitController?.dispose();
        pane.toolkitController = null;
        pane.scope.dispose();
    };

    const mount = (windowContext) => {
        const { container, launchParams, restoredState, signal, windowId, windowShell } =
            windowContext;
        const saved =
            (restoredState && typeof restoredState === "object" ? restoredState : null) ??
            savedWindowStates.get(windowId) ??
            null;
        const launch = launchParams && typeof launchParams === "object" ? launchParams : null;
        const launchOpened =
            launch?.opened && typeof launch.opened === "object"
                ? /** @type {Record<string, unknown>} */ (launch.opened)
                : null;
        if (typeof launchOpened?.wasmEnabled === "boolean") {
            wasmEnabled = launchOpened.wasmEnabled;
        }

        const rawSystemFile = launch?.systemFile ?? null;
        const seededSystemFile = isValidSystemFileDescriptor(rawSystemFile)
            ? rawSystemFile
            : null;
        if (seededSystemFile === null && rawSystemFile !== null) {
            revokeSystemFileDescriptor(rawSystemFile);
        }
        if (disposed || signal?.aborted || context.signal?.aborted) {
            revokeSystemFileDescriptor(seededSystemFile);
            return () => {};
        }
        const seededPath =
            seededSystemFile !== null
                ? null
                : typeof launch?.relativePath === "string" && launch.relativePath.trim().length > 0
                  ? launch.relativePath.trim()
                  : typeof saved?.relativePath === "string" && saved.relativePath.trim().length > 0
                    ? saved.relativePath.trim()
                    : null;
        const explicitSiblingPaths =
            seededSystemFile !== null
                ? null
                : normalizeSiblingPathList(launch?.siblings ?? saved?.siblings);

        const seededFileName =
            seededSystemFile !== null
                ? seededSystemFile.fileName || extractFileName(seededSystemFile.displayPath)
                : typeof launch?.fileName === "string" && launch.fileName.length > 0
                  ? launch.fileName
                  : typeof launchOpened?.fileName === "string" && launchOpened.fileName.length > 0
                    ? launchOpened.fileName
                    : seededPath !== null
                      ? extractFileName(seededPath)
                      : "";
        const seededSizeBytes =
            seededSystemFile !== null
                ? seededSystemFile.sizeBytes
                : typeof launch?.sizeBytes === "number" && Number.isFinite(launch.sizeBytes)
                  ? launch.sizeBytes
                  : typeof launchOpened?.sizeBytes === "number" &&
                      Number.isFinite(launchOpened.sizeBytes)
                    ? launchOpened.sizeBytes
                    : 0;

        if (seededSystemFile === null && seededPath !== null && launchOpened !== null) {
            upsertVaultPdfEntry(seededPath, seededFileName, seededSizeBytes);
        }

        /** @type {PdfViewerWindowRuntime} */
        const pane = {
            container,
            explicitSiblingPaths,
            fileName: seededFileName,
            inspectorController: null,
            isTileHidden: false,
            lastInspectionState: null,
            relativePath: seededPath,
            scope: createPaneScope(context.ui, signal ?? context.signal ?? null),
            signal: signal ?? null,
            sizeBytes: seededSizeBytes,
            systemFile: seededSystemFile,
            toolkitController: null,
            viewportController: null,
            windowId,
            windowShell,
        };
        const existingPane = openWindows.get(windowId);
        if (existingPane !== undefined) {
            openWindows.delete(windowId);
            cleanupPane(existingPane);
        }
        openWindows.set(windowId, pane);

        if (typeof windowShell.registerDrawerView === "function") {
            pane.scope.add(
                windowShell.registerDrawerView("right", {
                    default: true,
                    icon: "outline",
                    id: "inspector",
                    mount: (drawerContainer) => {
                        const inspector = createPdfInspectorController({
                            container: drawerContainer,
                            documentObject,
                            onCopySummary: (text) => void copySummaryText(text),
                            onRefresh: () => void pane.viewportController?.refreshInspection(),
                            ui: context.ui ?? null,
                        });
                        pane.inspectorController = inspector;
                        syncDrawerControllers(pane);
                        return () => {
                            if (pane.inspectorController === inspector) {
                                pane.inspectorController = null;
                            }
                            inspector.dispose();
                        };
                    },
                    order: 10,
                    title: "Inspector",
                })
            );
            pane.scope.add(
                windowShell.registerDrawerView("right", {
                    icon: "edit",
                    id: "tools",
                    mount: (drawerContainer) => {
                        const { externalOpenSupported, revealSupported } =
                            resolvePlatformActionSupport();
                        const toolkit = createPdfToolkitController({
                            container: drawerContainer,
                            documentObject,
                            files: context.files,
                            getKnownVaultPaths: () => allVaultPaths,
                            getVaultEpoch: () => shell.getVaultEpoch?.() ?? null,
                            globalObject,
                            log: context.log,
                            notify: (message, tone) => shell.notify(message, tone),
                            onFileCreated: (record) => {
                                upsertVaultPdfEntry(
                                    record.relativePath,
                                    extractFileName(record.relativePath),
                                    record.sizeBytes
                                );
                                scheduleVaultRefresh();
                            },
                            onOpenCreatedFile: (createdPath) => openCreatedVaultPdf(createdPath),
                            onOpenExternally: externalOpenSupported
                                ? (targetPath) => openExternalVaultFile(targetPath)
                                : null,
                            onRevealFile: revealSupported
                                ? (targetPath) => revealVaultFile(targetPath)
                                : null,
                            signal: windowContext.signal,
                            transport,
                            ui: context.ui ?? null,
                        });
                        pane.toolkitController = toolkit;
                        syncDrawerControllers(pane);
                        return () => {
                            if (pane.toolkitController === toolkit) {
                                pane.toolkitController = null;
                            }
                            toolkit.dispose();
                        };
                    },
                    order: 20,
                    title: "Tools",
                })
            );
        }

        if (typeof windowShell.registerClipboardTarget === "function") {
            pane.scope.add(
                windowShell.registerClipboardTarget({
                    onCopy: () => {
                        if (pane.systemFile !== null || pane.relativePath === null) {
                            return null;
                        }
                        if (
                            isEditableActiveElement(documentObject, context.ui) ||
                            getActiveSelectionText(globalObject).length > 0
                        ) {
                            return null;
                        }
                        const activeName = pane.fileName || extractFileName(pane.relativePath);
                        return {
                            dataByType: {
                                "stratomicon/vault-files": {
                                    entries: [
                                        {
                                            isDir: false,
                                            mimeType: PDF_MIME_TYPE,
                                            relativePath: pane.relativePath,
                                        },
                                    ],
                                },
                                "text/plain": pane.relativePath,
                            },
                            effect: "copy",
                            preview: {
                                count: 1,
                                icon: "file-text",
                                label: activeName,
                            },
                            types: ["stratomicon/vault-files", "text/plain"],
                        };
                    },
                })
            );
        }

        if (typeof windowShell.onCaptureCloseState === "function") {
            pane.scope.add(windowShell.onCaptureCloseState(() => serializePaneState(pane)));
        }

        pane.scope.add(
            attachTileVisibilityObserver(context.ui, container, {
                onRestore: () => {
                    if (!disposed && openWindows.has(pane.windowId)) {
                        pane.viewportController?.restoreIfTrimmed();
                    }
                },
                onTrim: () => {
                    if (!disposed && pane.isTileHidden && openWindows.has(pane.windowId)) {
                        pane.viewportController?.trimMemory();
                    }
                },
                onVisibilityChange: (visible, wasTrimmedByObserver) => {
                    pane.isTileHidden = !visible;
                    if (visible && !wasTrimmedByObserver && !disposed && openWindows.has(pane.windowId)) {
                        pane.viewportController?.restoreIfTrimmed();
                    }
                },
                signal: pane.scope.signal,
                trimDelayMs: hiddenTileTrimDelayMs,
            })
        );

        syncWindowView(pane);
        void refreshWasmAvailability();
        if (pane.systemFile === null) {
            void refreshVaultPdfs();
        }

        return () => {
            openWindows.delete(windowId);
            cleanupPane(pane);
        };
    };

    return {
        applySavedState(saved) {
            savedWindowStates.clear();
            const rawWindows = saved?.data?.windows;
            if (!rawWindows || typeof rawWindows !== "object") {
                return false;
            }
            for (const [windowId, stateEntry] of Object.entries(rawWindows)) {
                if (stateEntry && typeof stateEntry === "object") {
                    const record = /** @type {Record<string, unknown>} */ (stateEntry);
                    savedWindowStates.set(windowId, record);
                    const mountedPane = openWindows.get(windowId);
                    if (mountedPane) {
                        revokePaneSystemFile(mountedPane);
                        mountedPane.relativePath =
                            typeof record.relativePath === "string" &&
                            record.relativePath.trim().length > 0
                                ? record.relativePath.trim()
                                : null;
                        mountedPane.fileName =
                            mountedPane.relativePath !== null
                                ? extractFileName(mountedPane.relativePath)
                                : "";
                        mountedPane.sizeBytes = 0;
                        mountedPane.explicitSiblingPaths = normalizeSiblingPathList(
                            record.siblings
                        );
                        mountedPane.lastInspectionState = null;
                        syncWindowView(mountedPane);
                    }
                }
            }
            return true;
        },
        captureState() {
            /** @type {Record<string, Record<string, unknown>>} */
            const windows = {};
            for (const [windowId, pane] of openWindows.entries()) {
                windows[windowId] = serializePaneState(pane);
            }
            return { windows };
        },
        dispose() {
            disposed = true;
            clearEventRefreshTimer();
            pendingForceReload = false;
            pendingReloadPaths.clear();
            for (const pane of openWindows.values()) {
                cleanupPane(pane);
            }
            openWindows.clear();
            savedWindowStates.clear();
            allPdfs = [];
            allVaultPaths = [];
        },
        findWindowForVaultFile(relativePath) {
            const normalized = typeof relativePath === "string" ? relativePath.trim() : "";
            if (normalized.length === 0) {
                return null;
            }
            for (const [windowId, pane] of openWindows.entries()) {
                if (pane.relativePath === normalized) {
                    return windowId;
                }
            }
            return null;
        },
        handleVaultClosed() {
            loadGeneration += 1;
            clearEventRefreshTimer();
            pendingForceReload = false;
            pendingReloadPaths.clear();
            allPdfs = [];
            allVaultPaths = [];
            hasLoadedVaultFiles = false;
            savedWindowStates.clear();
            for (const pane of openWindows.values()) {
                revokePaneSystemFile(pane);
                pane.relativePath = null;
                pane.fileName = "";
                pane.sizeBytes = 0;
                pane.explicitSiblingPaths = null;
                pane.lastInspectionState = null;
                syncWindowView(pane);
            }
        },
        handleVaultFileEvent(envelopeOrEvent) {
            const payload =
                envelopeOrEvent && typeof envelopeOrEvent === "object" && envelopeOrEvent.event
                    ? envelopeOrEvent.event
                    : envelopeOrEvent;
            const eventType = payload?.type ?? null;
            const oldPath =
                typeof payload?.oldRelativePath === "string" ? payload.oldRelativePath : null;
            const newPath =
                typeof payload?.newRelativePath === "string" ? payload.newRelativePath : null;
            const singlePath =
                typeof payload?.relativePath === "string" ? payload.relativePath : null;

            if (eventType === "folder_renamed" && oldPath !== null && newPath !== null) {
                let anyStateChanged = false;
                for (const pane of openWindows.values()) {
                    if (pane.relativePath !== null) {
                        const rewritten = rewriteFolderPathPrefix(
                            pane.relativePath,
                            oldPath,
                            newPath
                        );
                        if (rewritten !== null && rewritten !== pane.relativePath) {
                            pane.relativePath = rewritten;
                            pane.fileName = extractFileName(rewritten);
                            pendingReloadPaths.add(rewritten);
                            anyStateChanged = true;
                        }
                    }
                    if (Array.isArray(pane.explicitSiblingPaths)) {
                        pane.explicitSiblingPaths = pane.explicitSiblingPaths.map(
                            (entry) => rewriteFolderPathPrefix(entry, oldPath, newPath) ?? entry
                        );
                    }
                }
                if (anyStateChanged) {
                    onStateChanged();
                }
                scheduleVaultRefresh();
                return;
            }
            if (eventType === "folder_deleted" && singlePath !== null) {
                scheduleVaultRefresh();
                return;
            }

            const relevantPaths = [singlePath, oldPath, newPath].filter(
                (path) =>
                    typeof path === "string" &&
                    (isPdfRelativePath(path) ||
                        allPdfs.some((entry) => entry.relativePath === path) ||
                        hasOpenPaneForPath(openWindows, path))
            );
            if (relevantPaths.length === 0) {
                return;
            }

            if (eventType === "vault_file_moved" && oldPath !== null && newPath !== null) {
                let anyStateChanged = false;
                for (const pane of openWindows.values()) {
                    if (pane.relativePath === oldPath) {
                        pane.relativePath = newPath;
                        pane.fileName = extractFileName(newPath);
                        anyStateChanged = true;
                    }
                    if (Array.isArray(pane.explicitSiblingPaths)) {
                        pane.explicitSiblingPaths = pane.explicitSiblingPaths.map((entry) =>
                            entry === oldPath ? newPath : entry
                        );
                    }
                }
                if (anyStateChanged) {
                    onStateChanged();
                }
                pendingReloadPaths.add(newPath);
            } else {
                for (const path of relevantPaths) {
                    pendingReloadPaths.add(path);
                }
            }
            scheduleVaultRefresh();
        },
        mount,
        openSystemFile(payload) {
            const windowId = typeof payload?.windowId === "string" ? payload.windowId : "";
            const rawSystemFile = payload?.systemFile ?? null;
            const nextSystemFile = isValidSystemFileDescriptor(rawSystemFile)
                ? rawSystemFile
                : null;
            const pane = openWindows.get(windowId);
            if (disposed || !pane || nextSystemFile === null) {
                revokeSystemFileDescriptor(rawSystemFile);
                return;
            }
            const unchangedGrant =
                pane.systemFile !== null &&
                pane.systemFile.grantToken === nextSystemFile.grantToken &&
                pane.viewportController !== null;
            const hadVaultPath = pane.relativePath !== null;
            revokePaneSystemFile(pane, nextSystemFile.grantToken);
            pane.systemFile = nextSystemFile;
            pane.relativePath = null;
            pane.fileName =
                nextSystemFile.fileName || extractFileName(nextSystemFile.displayPath);
            pane.sizeBytes = nextSystemFile.sizeBytes;
            pane.explicitSiblingPaths = null;
            if (!unchangedGrant) {
                pane.lastInspectionState = null;
            }
            syncWindowView(pane);
            if (hadVaultPath) {
                onStateChanged();
            }
        },
        openVaultFile(payload) {
            const windowId = typeof payload?.windowId === "string" ? payload.windowId : "";
            const normalized =
                typeof payload?.relativePath === "string" ? payload.relativePath.trim() : "";
            const pane = openWindows.get(windowId);
            if (!pane || normalized.length === 0) {
                return;
            }
            revokePaneSystemFile(pane);
            const openedFile =
                payload?.opened && typeof payload.opened === "object"
                    ? /** @type {Record<string, unknown>} */ (payload.opened)
                    : null;
            if (typeof openedFile?.wasmEnabled === "boolean") {
                wasmEnabled = openedFile.wasmEnabled;
            }
            const nextFileName =
                typeof openedFile?.fileName === "string" && openedFile.fileName.length > 0
                    ? openedFile.fileName
                    : extractFileName(normalized);
            const nextSizeBytes =
                typeof openedFile?.sizeBytes === "number" && Number.isFinite(openedFile.sizeBytes)
                    ? openedFile.sizeBytes
                    : pane.relativePath === normalized
                      ? pane.sizeBytes
                      : 0;
            const nextSiblings =
                payload && "siblings" in payload
                    ? normalizeSiblingPathList(payload.siblings)
                    : null;
            const missingFromCache = !allPdfs.some((entry) => entry.relativePath === normalized);
            if (missingFromCache) {
                upsertVaultPdfEntry(normalized, nextFileName, nextSizeBytes);
            }
            const unchangedPath =
                pane.relativePath === normalized && pane.viewportController !== null;
            pane.relativePath = normalized;
            pane.fileName = nextFileName;
            pane.sizeBytes = nextSizeBytes;
            pane.explicitSiblingPaths = nextSiblings;
            syncWindowView(pane);
            if (!unchangedPath) {
                onStateChanged();
            }
            if (!hasLoadedVaultFiles || missingFromCache) {
                void refreshVaultPdfs();
            }
        },
        refreshVaultPdfs,
        refreshWasmAvailability,
        resetState() {
            savedWindowStates.clear();
            for (const pane of openWindows.values()) {
                revokePaneSystemFile(pane);
                pane.relativePath = null;
                pane.fileName = "";
                pane.sizeBytes = 0;
                pane.explicitSiblingPaths = null;
                pane.lastInspectionState = null;
                syncWindowView(pane);
            }
        },
    };
}

/**
 * Observes `stratomicon:tile-visibility` using `ui.dom.observeTileVisibility` when available,
 * falling back to a minimal local timer listener for bare unit-test mocks.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional host UI kit.
 * @param {HTMLElement} container Tile window container.
 * @param {{
 *   onRestore: () => void,
 *   onTrim: () => void,
 *   onVisibilityChange: (visible: boolean, wasTrimmedByObserver: boolean) => void,
 *   signal?: AbortSignal | null,
 *   trimDelayMs: number,
 * }} options Observer callbacks and trim delay.
 * @returns {() => void}
 */
function attachTileVisibilityObserver(ui, container, options) {
    if (typeof ui?.dom?.observeTileVisibility === "function") {
        /** @type {UiTileVisibilityHandle | null} */
        let handle = null;
        handle = ui.dom.observeTileVisibility(container, {
            onRestore: options.onRestore,
            onTrim: options.onTrim,
            onVisibilityChange: (visible) => {
                options.onVisibilityChange(visible, Boolean(handle?.isTrimmed()));
            },
            signal: options.signal ?? null,
            trimDelayMs: options.trimDelayMs,
        });
        return () => handle?.dispose();
    }

    /** @type {ReturnType<typeof setTimeout> | null} */
    let trimTimerId = null;
    const clearTrimTimer = () => {
        if (trimTimerId !== null) {
            clearTimeout(trimTimerId);
            trimTimerId = null;
        }
    };
    const handleTileVisibility = (event) => {
        const visible = Boolean(
            /** @type {CustomEvent<{ visible?: boolean }>} */ (event)?.detail?.visible
        );
        clearTrimTimer();
        options.onVisibilityChange(visible, false);
        if (!visible) {
            trimTimerId = setTimeout(() => {
                trimTimerId = null;
                options.onTrim();
            }, options.trimDelayMs);
        }
    };
    container.addEventListener("stratomicon:tile-visibility", handleTileVisibility);
    return () => {
        clearTrimTimer();
        container.removeEventListener("stratomicon:tile-visibility", handleTileVisibility);
    };
}

/**
 * Builds a minimal empty-state container when `ui.components.createEmptyState` is absent.
 * @param {Document} documentObject DOM document factory.
 * @param {string} message Empty-state copy.
 * @returns {HTMLDivElement}
 */
function buildFallbackEmptySurface(documentObject, message) {
    const empty = documentObject.createElement("div");
    empty.className = "app-pdf-viewer-empty";
    const title = documentObject.createElement("div");
    title.className = "app-pdf-viewer-empty-title";
    title.textContent = "PDF viewer";
    const copy = documentObject.createElement("p");
    copy.className = "app-pdf-viewer-empty-copy";
    copy.textContent = message;
    empty.append(title, copy);
    return empty;
}

/**
 * Builds a minimal placeholder `VaultFileEntry` before the vault file list resolves.
 * @param {string} relativePath Vault-relative PDF path.
 * @returns {VaultFileEntry}
 */
function buildFallbackEntry(relativePath) {
    return {
        entityDirective: null,
        entityId: null,
        fileName: extractFileName(relativePath),
        isNom: false,
        relativePath,
        sizeBytes: 0,
    };
}

/**
 * Creates a pane-scoped disposer registry backed by `ui.dom.createDisposableScope` when available.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional host UI kit.
 * @param {AbortSignal | null} parentSignal Optional parent abort signal.
 */
function createPaneScope(ui, parentSignal) {
    if (typeof ui?.dom?.createDisposableScope === "function") {
        return ui.dom.createDisposableScope(parentSignal);
    }
    /** @type {Array<() => void>} */
    const disposers = [];
    return {
        add(disposer) {
            if (typeof disposer === "function") {
                disposers.push(disposer);
            }
            return () => {};
        },
        dispose() {
            for (const runDisposer of [...disposers].reverse()) {
                runDisposer();
            }
            disposers.length = 0;
        },
        signal: parentSignal,
    };
}

/**
 * Reads any non-empty trimmed DOM text selection from `globalObject`.
 * @param {StratomiconGlobalObject | null | undefined} globalObject Host window global.
 * @returns {string}
 */
function getActiveSelectionText(globalObject) {
    const getSelection = /** @type {{ getSelection?: () => { toString?: () => string } | null } | null | undefined} */ (
        globalObject
    )?.getSelection;
    if (typeof getSelection !== "function") {
        return "";
    }
    try {
        return String(getSelection.call(globalObject)?.toString?.() ?? "").trim();
    } catch {
        return "";
    }
}

/**
 * Returns true when any mounted viewer window currently displays `relativePath`.
 * @param {Map<string, PdfViewerWindowRuntime>} openWindows Active viewer panes.
 * @param {string} relativePath Candidate relative path.
 * @returns {boolean}
 */
function hasOpenPaneForPath(openWindows, relativePath) {
    for (const pane of openWindows.values()) {
        if (pane.relativePath === relativePath) {
            return true;
        }
    }
    return false;
}

/**
 * Returns true when focus currently resides inside an editable text control (such as a drawer input).
 * @param {Document | null | undefined} documentObject Owning document.
 * @param {Readonly<StratomiconUiApi> | null | undefined} uiApi Optional frozen UI kit handle.
 * @returns {boolean}
 */
function isEditableActiveElement(documentObject, uiApi) {
    const activeElement = documentObject?.activeElement ?? null;
    if (!activeElement) {
        return false;
    }
    if (typeof uiApi?.dom?.isEditableTarget === "function") {
        return uiApi.dom.isEditableTarget(activeElement);
    }
    const tag = typeof activeElement.tagName === "string" ? activeElement.tagName.toUpperCase() : "";
    return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        Boolean(/** @type {{ isContentEditable?: boolean }} */ (activeElement).isContentEditable)
    );
}

/**
 * Returns true when `candidate` is a valid host-brokered system PDF descriptor.
 * @param {unknown} candidate Candidate descriptor.
 * @returns {candidate is Readonly<ShellSystemFileDescriptor>}
 */
function isValidSystemFileDescriptor(candidate) {
    if (!candidate || typeof candidate !== "object") {
        return false;
    }
    const record = /** @type {Record<string, unknown>} */ (candidate);
    return (
        typeof record.grantToken === "string" &&
        record.grantToken.length > 0 &&
        typeof record.displayPath === "string" &&
        record.displayPath.length > 0
    );
}

/**
 * Validates and deduplicates an optional sibling path list.
 * @param {unknown} rawList Candidate sibling list.
 * @returns {Array<string> | null}
 */
function normalizeSiblingPathList(rawList) {
    if (!Array.isArray(rawList)) {
        return null;
    }
    const seen = new Set();
    /** @type {Array<string>} */
    const result = [];
    for (const item of rawList) {
        if (typeof item !== "string") {
            continue;
        }
        const trimmed = item.trim();
        if (trimmed.length === 0 || seen.has(trimmed)) {
            continue;
        }
        seen.add(trimmed);
        result.push(trimmed);
    }
    return result.length > 0 ? result : null;
}

/**
 * Rewrites `candidatePath` when it matches `oldFolder` or resides inside `oldFolder/`.
 * @param {string} candidatePath Vault-relative path.
 * @param {string} oldFolder Previous folder path.
 * @param {string} newFolder Updated folder path.
 * @returns {string | null}
 */
function rewriteFolderPathPrefix(candidatePath, oldFolder, newFolder) {
    if (candidatePath === oldFolder) {
        return newFolder;
    }
    const prefix = `${oldFolder}/`;
    if (candidatePath.startsWith(prefix)) {
        return `${newFolder}${candidatePath.slice(oldFolder.length)}`;
    }
    return null;
}

/**
 * Serializes one PDF viewer window's durable state for `workspace_state.json`.
 * Ephemeral out-of-vault capability grants are excluded from persistence.
 * @param {PdfViewerWindowRuntime} pane Active viewer window runtime.
 * @returns {Record<string, unknown>}
 */
function serializePaneState(pane) {
    if (pane.systemFile !== null) {
        return {
            relativePath: null,
            siblings: null,
        };
    }
    return {
        relativePath: pane.relativePath,
        siblings: pane.explicitSiblingPaths,
    };
}
