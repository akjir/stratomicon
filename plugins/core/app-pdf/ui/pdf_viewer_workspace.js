// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Multi-window `app-pdf:viewer` Tile Window controller mirroring `app-images:viewer`:
 * dedicated multi-window PDF viewer (no Ribbon icon) with Right `WindowShell` drawers for
 * `Inspector` and `Tools`, reactive vault/plugin lifecycle updates, and authoritative
 * `shell.openVaultFile(...)` opening for toolkit outputs.
 */

import { createPdfInspectorController } from "./pdf_inspector_view.js";
import {
    APP_PDF_PLUGIN_ID,
    collectVaultPdfFiles,
    extractFileName,
    extractParentFolder,
    isPdfRelativePath,
} from "./pdf_model.js";
import { createPdfToolkitController } from "./pdf_toolkit_panel.js";
import { createPdfViewportController } from "./pdf_viewport.js";

const EVENT_REFRESH_DEBOUNCE_MS = 120;

/**
 * @typedef {{
 *   container: HTMLElement,
 *   disposers: Array<() => void>,
 *   explicitSiblingPaths: Array<string> | null,
 *   fileName: string,
 *   inspectorController: ReturnType<typeof createPdfInspectorController> | null,
 *   lastInspectionState: import("./pdf_viewport.js").PdfViewportInspectionState | null,
 *   relativePath: string | null,
 *   sizeBytes: number,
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
 *   onStateChanged: () => void,
 * }} options Controller dependencies.
 */
export function createPdfViewerWorkspaceController(options) {
    const { context, documentObject, globalObject, onStateChanged } = options;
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
    let disposed = false;
    let hasLoadedVaultFiles = false;
    let loadGeneration = 0;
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

    const syncDrawerControllers = (pane, forceEmpty = false) => {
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
                  file:
                      pane.relativePath !== null
                          ? {
                                fileName: pane.fileName || extractFileName(pane.relativePath),
                                relativePath: pane.relativePath,
                                sizeBytes: pane.sizeBytes,
                            }
                          : null,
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
        const empty = documentObject.createElement("div");
        empty.className = "app-pdf-viewer-empty";
        const title = documentObject.createElement("div");
        title.className = "app-pdf-viewer-empty-title";
        title.textContent = "PDF viewer";
        const copy = documentObject.createElement("p");
        copy.className = "app-pdf-viewer-empty-copy";
        copy.textContent = message;
        empty.append(title, copy);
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

    const syncWindowView = (pane, syncOptions = {}) => {
        if (disposed || !openWindows.has(pane.windowId)) {
            return;
        }
        syncWindowHeader(pane);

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
            const currentPath = pane.viewportController.getCurrentRelativePath();
            if (currentPath !== activeEntry.relativePath) {
                pane.viewportController.loadFile(activeEntry);
            } else if (
                syncOptions.cacheBustToken &&
                Array.isArray(syncOptions.changedPaths) &&
                syncOptions.changedPaths.includes(activeEntry.relativePath)
            ) {
                pane.viewportController.reload(syncOptions.cacheBustToken);
            }
            return;
        }

        const host = documentObject.createElement("div");
        host.className = "app-pdf-viewer-root";
        pane.container.replaceChildren(host);

        pane.viewportController = createPdfViewportController({
            container: host,
            documentObject,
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
            onToggleDrawer: (viewId) => {
                pane.windowShell.activateDrawerView("right", viewId);
                pane.windowShell.setDrawerOpen("right", true);
            },
            siblings,
            signal: context.signal,
            transport,
            wasmEnabled,
        });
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

    const refreshVaultPdfs = async () => {
        if (disposed || typeof transport?.listVaultFiles !== "function") {
            return;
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
            const cacheBustToken = changedPaths.length > 0 ? Date.now() : null;
            for (const pane of openWindows.values()) {
                syncWindowView(pane, { cacheBustToken, changedPaths });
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
        pane.inspectorController?.dispose();
        pane.inspectorController = null;
        pane.toolkitController?.dispose();
        pane.toolkitController = null;
        for (const dispose of pane.disposers) {
            if (typeof dispose === "function") {
                dispose();
            }
        }
        pane.disposers.length = 0;
    };

    const mount = (windowContext) => {
        const { container, launchParams, restoredState, windowId, windowShell } = windowContext;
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

        const seededPath =
            typeof launch?.relativePath === "string" && launch.relativePath.trim().length > 0
                ? launch.relativePath.trim()
                : typeof saved?.relativePath === "string" && saved.relativePath.trim().length > 0
                  ? saved.relativePath.trim()
                  : null;
        const explicitSiblingPaths = normalizeSiblingPathList(launch?.siblings ?? saved?.siblings);

        const seededFileName =
            typeof launch?.fileName === "string" && launch.fileName.length > 0
                ? launch.fileName
                : typeof launchOpened?.fileName === "string" && launchOpened.fileName.length > 0
                  ? launchOpened.fileName
                  : seededPath !== null
                    ? extractFileName(seededPath)
                    : "";
        const seededSizeBytes =
            typeof launch?.sizeBytes === "number" && Number.isFinite(launch.sizeBytes)
                ? launch.sizeBytes
                : typeof launchOpened?.sizeBytes === "number" &&
                    Number.isFinite(launchOpened.sizeBytes)
                  ? launchOpened.sizeBytes
                  : 0;

        /** @type {PdfViewerWindowRuntime} */
        const pane = {
            container,
            disposers: [],
            explicitSiblingPaths,
            fileName: seededFileName,
            inspectorController: null,
            lastInspectionState: null,
            relativePath: seededPath,
            sizeBytes: seededSizeBytes,
            toolkitController: null,
            viewportController: null,
            windowId,
            windowShell,
        };
        openWindows.set(windowId, pane);

        if (typeof windowShell.registerDrawerView === "function") {
            pane.disposers.push(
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
                }),
                windowShell.registerDrawerView("right", {
                    icon: "edit",
                    id: "tools",
                    mount: (drawerContainer) => {
                        const hasReveal = typeof transport?.revealFileInExplorer === "function";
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
                                if (!allVaultPaths.includes(record.relativePath)) {
                                    allVaultPaths.push(record.relativePath);
                                }
                                scheduleVaultRefresh();
                            },
                            onOpenCreatedFile: (createdPath) => openCreatedVaultPdf(createdPath),
                            onOpenExternally: (targetPath) => openExternalVaultFile(targetPath),
                            onRevealFile: hasReveal ? (targetPath) => revealVaultFile(targetPath) : null,
                            signal: windowContext.signal,
                            transport,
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

        if (typeof windowShell.onCaptureCloseState === "function") {
            pane.disposers.push(
                windowShell.onCaptureCloseState(() => serializePaneState(pane))
            );
        }

        syncWindowView(pane);
        void refreshWasmAvailability();
        void refreshVaultPdfs();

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
                        mountedPane.relativePath =
                            typeof record.relativePath === "string" &&
                            record.relativePath.trim().length > 0
                                ? record.relativePath.trim()
                                : null;
                        mountedPane.fileName =
                            mountedPane.relativePath !== null
                                ? extractFileName(mountedPane.relativePath)
                                : "";
                        mountedPane.explicitSiblingPaths = normalizeSiblingPathList(
                            record.siblings
                        );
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
            pendingReloadPaths.clear();
            allPdfs = [];
            allVaultPaths = [];
            hasLoadedVaultFiles = false;
            savedWindowStates.clear();
            for (const pane of openWindows.values()) {
                pane.relativePath = null;
                pane.fileName = "";
                pane.sizeBytes = 0;
                pane.explicitSiblingPaths = null;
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
        openVaultFile(payload) {
            const windowId = typeof payload?.windowId === "string" ? payload.windowId : "";
            const normalized =
                typeof payload?.relativePath === "string" ? payload.relativePath.trim() : "";
            const pane = openWindows.get(windowId);
            if (!pane || normalized.length === 0) {
                return;
            }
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
            if (!hasLoadedVaultFiles) {
                void refreshVaultPdfs();
            }
        },
        refreshVaultPdfs,
        refreshWasmAvailability,
        resetState() {
            savedWindowStates.clear();
            for (const pane of openWindows.values()) {
                pane.relativePath = null;
                pane.fileName = "";
                pane.sizeBytes = 0;
                pane.explicitSiblingPaths = null;
                syncWindowView(pane);
            }
        },
    };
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
 * @param {PdfViewerWindowRuntime} pane Active viewer window runtime.
 * @returns {Record<string, unknown>}
 */
function serializePaneState(pane) {
    return {
        relativePath: pane.relativePath,
        siblings: pane.explicitSiblingPaths,
    };
}
