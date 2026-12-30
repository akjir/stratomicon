// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Multi-window `app-images:viewer` Tile Window controller rendering supported vault images
 * directly inside dedicated viewer windows (without gallery chrome or a Ribbon icon).
 */

import {
    collectVaultImageFiles,
    extractFileName,
    extractParentFolder,
    getImageFormatBadge,
    isImageRelativePath,
} from "./image_model.js";
import { createImageViewportController } from "./image_viewport.js";

const EVENT_REFRESH_DEBOUNCE_MS = 120;
const HIDDEN_TILE_TRIM_DELAY_MS = 15_000;

/**
 * @typedef {{
 *   container: HTMLElement,
 *   explicitSiblingPaths: Array<string> | null,
 *   fileName: string,
 *   isTileHidden: boolean,
 *   relativePath: string | null,
 *   scope: {
 *     add: (disposer: (() => void) | null | undefined) => () => void,
 *     dispose: () => void,
 *     signal: AbortSignal | null,
 *   },
 *   sizeBytes: number,
 *   systemFile: Readonly<ShellSystemFileDescriptor> | null,
 *   systemNavigationGeneration: number,
 *   viewportController: ReturnType<typeof createImageViewportController> | null,
 *   windowId: string,
 *   windowShell: WindowShellApi,
 * }} ViewerWindowRuntime
 */

/**
 * Creates the multi-window Image viewer controller shared by all open `app-images:viewer` panes.
 * @param {{
 *   context: ShellPluginContext,
 *   documentObject: Document,
 *   getPreferences: () => import("./image_model.js").ImagePreferences,
 *   globalObject: StratomiconGlobalObject,
 *   hiddenTileTrimDelayMs?: number,
 *   onStateChanged: () => void,
 * }} options Controller dependencies.
 */
export function createImageViewerWorkspaceController(options) {
    const { context, documentObject, getPreferences, globalObject, onStateChanged } = options;
    const hiddenTileTrimDelayMs =
        typeof options.hiddenTileTrimDelayMs === "number" &&
        Number.isFinite(options.hiddenTileTrimDelayMs) &&
        options.hiddenTileTrimDelayMs >= 0
            ? options.hiddenTileTrimDelayMs
            : HIDDEN_TILE_TRIM_DELAY_MS;
    const shell = context.shell;
    const transport = context.transport;

    /** @type {Map<string, ViewerWindowRuntime>} */
    const openWindows = new Map();
    /** @type {Map<string, Record<string, unknown>>} */
    const savedWindowStates = new Map();
    /** @type {Array<VaultFileEntry>} */
    let allImages = [];
    let cacheBustSequence = 0;
    let disposed = false;
    let hasLoadedVaultImages = false;
    let loadGeneration = 0;
    let pendingForceReload = false;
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
        if (descriptor !== null && typeof descriptor.revoke === "function") {
            void Promise.resolve(descriptor.revoke()).catch(() => {});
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
            for (const entry of allImages) {
                byPath.set(entry.relativePath, entry);
            }
            /** @type {Array<VaultFileEntry>} */
            const explicitEntries = [];
            for (const siblingPath of pane.explicitSiblingPaths) {
                const matched = byPath.get(siblingPath);
                if (matched) {
                    explicitEntries.push(matched);
                } else if (!hasLoadedVaultImages || siblingPath === pane.relativePath) {
                    explicitEntries.push(buildFallbackEntry(siblingPath));
                }
            }
            if (explicitEntries.length > 0) {
                return explicitEntries;
            }
        }
        const parentFolder = extractParentFolder(pane.relativePath);
        return allImages.filter((entry) => extractParentFolder(entry.relativePath) === parentFolder);
    };

    const resolveActiveEntry = (pane) => {
        if (pane.relativePath === null) {
            return null;
        }
        const matched = allImages.find((entry) => entry.relativePath === pane.relativePath) ?? null;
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
            pane.windowShell.setHeaderBadge(
                getImageFormatBadge(activeName || pane.systemFile.displayPath),
                "neutral"
            );
            return;
        }
        if (pane.relativePath === null) {
            pane.windowShell.setTitle("Image viewer");
            pane.windowShell.setSubtitle(null);
            pane.windowShell.setHeaderBadge(null);
            return;
        }
        const activeName = pane.fileName || extractFileName(pane.relativePath);
        pane.windowShell.setTitle(activeName);
        pane.windowShell.setSubtitle(pane.relativePath);
        pane.windowShell.setHeaderBadge(getImageFormatBadge(pane.relativePath), "neutral");
    };

    const renderEmptySurface = (pane, message) => {
        disposeViewport(pane);
        const root = documentObject.createElement("div");
        root.className = "app-images-viewer-root";
        const empty = documentObject.createElement("div");
        empty.className = "app-images-viewer-empty";
        const title = documentObject.createElement("div");
        title.className = "app-images-viewer-empty-title";
        title.textContent = "Image viewer";
        const copy = documentObject.createElement("p");
        copy.className = "app-images-viewer-empty-copy";
        copy.textContent = message;
        empty.append(title, copy);
        root.appendChild(empty);
        pane.container.replaceChildren(root);
    };

    const navigateSystemSibling = async (pane, offset) => {
        const activeSystemFile = pane.systemFile;
        if (
            disposed ||
            !openWindows.has(pane.windowId) ||
            activeSystemFile === null ||
            typeof activeSystemFile.navigateSibling !== "function"
        ) {
            return;
        }
        pane.systemNavigationGeneration += 1;
        const requestGeneration = pane.systemNavigationGeneration;
        const capturedEpoch = shell.getVaultEpoch?.() ?? null;
        try {
            const nextSystemFile = await activeSystemFile.navigateSibling(offset);
            if (
                disposed ||
                !openWindows.has(pane.windowId) ||
                pane.systemNavigationGeneration !== requestGeneration ||
                pane.systemFile?.grantToken !== activeSystemFile.grantToken ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                if (nextSystemFile && typeof nextSystemFile.revoke === "function") {
                    void Promise.resolve(nextSystemFile.revoke()).catch(() => {});
                }
                return;
            }
            if (nextSystemFile === null || !isValidSystemFileDescriptor(nextSystemFile)) {
                pane.viewportController?.handleSystemSiblingBoundary(offset);
                return;
            }
            revokePaneSystemFile(pane, nextSystemFile.grantToken);
            pane.systemFile = nextSystemFile;
            pane.relativePath = null;
            pane.fileName =
                nextSystemFile.fileName || extractFileName(nextSystemFile.displayPath);
            pane.sizeBytes = nextSystemFile.sizeBytes;
            pane.explicitSiblingPaths = null;
            syncWindowView(pane);
        } catch (error) {
            if (
                !disposed &&
                openWindows.has(pane.windowId) &&
                pane.systemNavigationGeneration === requestGeneration
            ) {
                void context.log?.warn?.("images.system_sibling_nav_failed", {
                    code: String(error?.code ?? "unknown"),
                });
            }
        }
    };

    const createViewportForPane = (pane, initialFile, initialSiblings) => {
        const host = documentObject.createElement("div");
        host.className = "app-images-viewer-root";
        pane.container.replaceChildren(host);
        pane.viewportController = createImageViewportController({
            canRestore: () => !pane.isTileHidden,
            container: host,
            documentObject,
            file: initialFile,
            files: context.files ?? null,
            globalObject,
            isInteractionBlocked: () =>
                Boolean(shell.isModalOpen?.() || shell.isContextMenuOpen?.()),
            loaderScope: "workspace",
            onNavigateSibling: (nextRelativePath) => {
                const matched =
                    allImages.find((entry) => entry.relativePath === nextRelativePath) ?? null;
                pane.relativePath = nextRelativePath;
                pane.fileName = matched?.fileName ?? extractFileName(nextRelativePath);
                pane.sizeBytes = matched?.sizeBytes ?? 0;
                syncWindowView(pane);
                onStateChanged();
            },
            onNavigateSystemSibling: (offset) => navigateSystemSibling(pane, offset),
            preferences: getPreferences(),
            siblings: initialSiblings,
            signal: pane.scope.signal,
            transport,
        });
    };

    const syncWindowView = (pane, syncOptions = {}) => {
        if (disposed || !openWindows.has(pane.windowId)) {
            return;
        }
        syncWindowHeader(pane);

        if (pane.systemFile !== null) {
            const systemEntry = {
                canNavigateSiblings: typeof pane.systemFile.navigateSibling === "function",
                displayPath: pane.systemFile.displayPath,
                fileName: pane.systemFile.fileName || extractFileName(pane.systemFile.displayPath),
                fileUrl: pane.systemFile.fileUrl,
                grantToken: pane.systemFile.grantToken,
                mimeType: pane.systemFile.mimeType,
                readBase64: pane.systemFile.readBase64,
                relativePath: pane.systemFile.displayPath,
                siblingCount: pane.systemFile.siblingCount,
                siblingIndex: pane.systemFile.siblingIndex,
                sizeBytes: pane.systemFile.sizeBytes,
                sourceKind: /** @type {"system"} */ ("system"),
            };
            const targetKey = `system:${systemEntry.grantToken}`;
            if (pane.viewportController !== null) {
                pane.viewportController.setSiblings([]);
                if (pane.viewportController.getCurrentSourceKey() !== targetKey) {
                    pane.viewportController.loadFile(systemEntry);
                }
                return;
            }
            createViewportForPane(pane, systemEntry, []);
            return;
        }

        if (pane.relativePath === null) {
            renderEmptySurface(
                pane,
                "Open an image file from Gallery or Documents to inspect it here."
            );
            return;
        }

        const matchedInVault =
            allImages.find((entry) => entry.relativePath === pane.relativePath) ?? null;
        if (hasLoadedVaultImages && matchedInVault === null) {
            renderEmptySurface(pane, `Image not found in vault: ${pane.relativePath}`);
            return;
        }

        const activeEntry = resolveActiveEntry(pane);
        if (activeEntry === null) {
            return;
        }
        const siblings = resolveSiblingsForPane(pane);

        if (pane.viewportController !== null) {
            pane.viewportController.setSiblings(siblings);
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
            }
            return;
        }

        createViewportForPane(pane, activeEntry, siblings);
    };

    const refreshVaultImages = async (refreshOptions = {}) => {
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
            allImages = collectVaultImageFiles(vaultFiles);
            hasLoadedVaultImages = true;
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
                void context.log?.warn?.("images.viewer_list_failed", {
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
                void refreshVaultImages();
            }
        }, EVENT_REFRESH_DEBOUNCE_MS);
    };

    const cleanupPane = (pane) => {
        pane.systemNavigationGeneration += 1;
        disposeViewport(pane);
        revokePaneSystemFile(pane);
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
        const seededSystemFile = isValidSystemFileDescriptor(launch?.systemFile)
            ? launch.systemFile
            : null;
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

        const launchOpened =
            launch?.opened && typeof launch.opened === "object"
                ? /** @type {Record<string, unknown>} */ (launch.opened)
                : null;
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

        /** @type {ViewerWindowRuntime} */
        const pane = {
            container,
            explicitSiblingPaths,
            fileName: seededFileName,
            isTileHidden: false,
            relativePath: seededPath,
            scope: createPaneScope(context.ui, signal ?? context.signal ?? null),
            sizeBytes: seededSizeBytes,
            systemFile: seededSystemFile,
            systemNavigationGeneration: 0,
            viewportController: null,
            windowId,
            windowShell,
        };
        openWindows.set(windowId, pane);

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
        if (pane.systemFile === null) {
            void refreshVaultImages();
        }

        return () => {
            openWindows.delete(windowId);
            cleanupPane(pane);
        };
    };

    return {
        applyPreferences(nextPreferences) {
            for (const pane of openWindows.values()) {
                pane.viewportController?.applyPreferences(nextPreferences);
            }
        },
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
                        mountedPane.systemNavigationGeneration += 1;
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
            pendingForceReload = false;
            pendingReloadPaths.clear();
            for (const pane of openWindows.values()) {
                cleanupPane(pane);
            }
            openWindows.clear();
            savedWindowStates.clear();
            allImages = [];
        },
        handleVaultClosed() {
            loadGeneration += 1;
            clearEventRefreshTimer();
            pendingForceReload = false;
            pendingReloadPaths.clear();
            allImages = [];
            hasLoadedVaultImages = false;
            savedWindowStates.clear();
            for (const pane of openWindows.values()) {
                pane.systemNavigationGeneration += 1;
                revokePaneSystemFile(pane);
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
                    (isImageRelativePath(path) ||
                        allImages.some((entry) => entry.relativePath === path) ||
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
            const nextSystemFile = isValidSystemFileDescriptor(payload?.systemFile)
                ? payload.systemFile
                : null;
            const pane = openWindows.get(windowId);
            if (disposed || !pane || nextSystemFile === null) {
                revokeSystemFileDescriptor(nextSystemFile);
                return;
            }
            pane.systemNavigationGeneration += 1;
            revokePaneSystemFile(pane, nextSystemFile.grantToken);
            pane.systemFile = nextSystemFile;
            pane.relativePath = null;
            pane.fileName =
                nextSystemFile.fileName || extractFileName(nextSystemFile.displayPath);
            pane.sizeBytes = nextSystemFile.sizeBytes;
            pane.explicitSiblingPaths = null;
            syncWindowView(pane);
        },
        openVaultFile(payload) {
            const windowId = typeof payload?.windowId === "string" ? payload.windowId : "";
            const normalized =
                typeof payload?.relativePath === "string" ? payload.relativePath.trim() : "";
            const pane = openWindows.get(windowId);
            if (!pane || normalized.length === 0) {
                return;
            }
            pane.systemNavigationGeneration += 1;
            revokePaneSystemFile(pane);
            const openedFile =
                payload?.opened && typeof payload.opened === "object"
                    ? /** @type {Record<string, unknown>} */ (payload.opened)
                    : null;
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
            if (!hasLoadedVaultImages) {
                void refreshVaultImages();
            }
        },
        refreshVaultImages,
        resetState() {
            savedWindowStates.clear();
            for (const pane of openWindows.values()) {
                pane.systemNavigationGeneration += 1;
                revokePaneSystemFile(pane);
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
 * Builds a minimal `VaultFileEntry` placeholder before the full vault file list arrives.
 * @param {string} relativePath Vault-relative image path.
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
 * Returns true when any mounted viewer window is currently showing `relativePath`.
 * @param {Map<string, ViewerWindowRuntime>} openWindows Mounted viewer windows.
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
 * Validates and deduplicates an optional sibling relative-path list.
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
 * Returns true when `candidate` is a valid host-brokered system image descriptor.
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
 * Serializes one viewer window's durable state for `workspace_state.json`.
 * Ephemeral out-of-vault capability grants are intentionally excluded from persistence.
 * @param {ViewerWindowRuntime} pane Active viewer window runtime.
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
