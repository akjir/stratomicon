// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Multi-window `app-images:viewer` Tile Window controller rendering supported vault images
 * directly inside dedicated viewer windows (without gallery chrome or a Ribbon icon).
 */

import { renderImageInspectorDrawer } from "./image_inspector_drawer.js";
import {
    collectVaultMediaFiles,
    extractFileName,
    extractParentFolder,
    getImageFormatBadge,
    getMediaKind,
    isMediaRelativePath,
    mimeTypeForImagePath,
} from "./image_model.js";
import { createImageViewportController } from "./image_viewport.js";
import { createVideoViewportController } from "./video_viewport.js";

const EVENT_REFRESH_DEBOUNCE_MS = 120;
const HIDDEN_TILE_TRIM_DELAY_MS = 15_000;

/**
 * @typedef {{
 *   container: HTMLElement,
 *   durationSeconds: number,
 *   explicitSiblingPaths: Array<string> | null,
 *   fileName: string,
 *   inspectorDrawerContainer: HTMLElement | null,
 *   isLoadingTags: boolean,
 *   isSavingTags: boolean,
 *   isTileHidden: boolean,
 *   naturalHeight: number,
 *   naturalWidth: number,
 *   relativePath: string | null,
 *   scope: {
 *     add: (disposer: (() => void) | null | undefined) => () => void,
 *     dispose: () => void,
 *     signal: AbortSignal | null,
 *   },
 *   sizeBytes: number,
 *   systemFile: Readonly<ShellSystemFileDescriptor> | null,
 *   systemNavigationGeneration: number,
 *   tagDetail: VaultFileTagDetail | null,
 *   tagLoadGeneration: number,
 *   viewportController: (ReturnType<typeof createImageViewportController> | ReturnType<typeof createVideoViewportController>) | null,
 *   viewportKind: "image" | "video" | null,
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
    const filesApi = context.files ?? null;

    /** @type {Map<string, ViewerWindowRuntime>} */
    const openWindows = new Map();
    /** @type {Map<string, Record<string, unknown>>} */
    const savedWindowStates = new Map();
    /** @type {Array<VaultFileEntry>} */
    let allImages = [];
    /** @type {Array<VaultTagCount>} */
    let allTagCounts = [];
    let cacheBustSequence = 0;
    let disposed = false;
    let hasLoadedVaultImages = false;
    let loadGeneration = 0;
    let pendingForceReload = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let eventRefreshTimerId = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let tagSuggestionsRefreshTimerId = null;
    /** @type {Set<string>} */
    const pendingReloadPaths = new Set();

    const clearEventRefreshTimer = () => {
        if (eventRefreshTimerId !== null) {
            clearTimeout(eventRefreshTimerId);
            eventRefreshTimerId = null;
        }
    };

    const clearTagSuggestionsTimer = () => {
        if (tagSuggestionsRefreshTimerId !== null) {
            clearTimeout(tagSuggestionsRefreshTimerId);
            tagSuggestionsRefreshTimerId = null;
        }
    };

    const disposeViewport = (pane) => {
        if (pane.viewportController !== null) {
            pane.viewportController.dispose();
            pane.viewportController = null;
        }
        pane.viewportKind = null;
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
            mimeType: "",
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

    const refreshTagSuggestions = async () => {
        if (disposed || !filesApi || typeof filesApi.listVaultFileTags !== "function") {
            return;
        }
        const capturedEpoch = shell.getVaultEpoch?.() ?? null;
        try {
            const listing = await filesApi.listVaultFileTags({});
            if (
                disposed ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            if (Array.isArray(listing?.tagCounts)) {
                allTagCounts = listing.tagCounts;
                for (const pane of openWindows.values()) {
                    syncInspectorDrawer(pane);
                }
            }
        } catch {
            // Non-fatal: tag autocomplete remains optional when index is unavailable.
        }
    };

    const scheduleTagSuggestionsRefresh = () => {
        let hasMountedInspector = false;
        for (const pane of openWindows.values()) {
            if (pane.inspectorDrawerContainer !== null) {
                hasMountedInspector = true;
                break;
            }
        }
        if (!hasMountedInspector || disposed) {
            return;
        }
        clearTagSuggestionsTimer();
        tagSuggestionsRefreshTimerId = setTimeout(() => {
            tagSuggestionsRefreshTimerId = null;
            if (!disposed) {
                void refreshTagSuggestions();
            }
        }, EVENT_REFRESH_DEBOUNCE_MS);
    };

    const loadPaneTags = async (pane) => {
        const targetPath = pane.relativePath;
        if (
            disposed ||
            pane.systemFile !== null ||
            targetPath === null ||
            !filesApi ||
            typeof filesApi.getVaultFileTags !== "function"
        ) {
            return;
        }
        pane.tagLoadGeneration += 1;
        const requestGeneration = pane.tagLoadGeneration;
        const capturedEpoch = shell.getVaultEpoch?.() ?? null;
        pane.isLoadingTags = true;
        syncInspectorDrawer(pane);
        try {
            const detail = await filesApi.getVaultFileTags(targetPath);
            if (
                disposed ||
                !openWindows.has(pane.windowId) ||
                pane.tagLoadGeneration !== requestGeneration ||
                pane.relativePath !== targetPath ||
                pane.systemFile !== null ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            pane.isLoadingTags = false;
            pane.tagDetail = detail;
            syncInspectorDrawer(pane);
        } catch {
            if (
                disposed ||
                !openWindows.has(pane.windowId) ||
                pane.tagLoadGeneration !== requestGeneration ||
                pane.relativePath !== targetPath
            ) {
                return;
            }
            pane.isLoadingTags = false;
            syncInspectorDrawer(pane);
        }
    };

    const savePaneTags = async (pane, nextTags) => {
        const targetPath = pane.relativePath;
        if (
            disposed ||
            pane.isSavingTags ||
            pane.systemFile !== null ||
            targetPath === null ||
            !filesApi ||
            typeof filesApi.setVaultFileTags !== "function"
        ) {
            return;
        }
        const capturedEpoch = shell.getVaultEpoch?.() ?? null;
        pane.isSavingTags = true;
        syncInspectorDrawer(pane);
        try {
            const updated = await filesApi.setVaultFileTags(targetPath, nextTags);
            if (
                disposed ||
                !openWindows.has(pane.windowId) ||
                pane.relativePath !== targetPath ||
                pane.systemFile !== null ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            pane.isSavingTags = false;
            pane.tagDetail = updated;
            syncInspectorDrawer(pane);
            void refreshTagSuggestions();
        } catch (error) {
            if (
                disposed ||
                !openWindows.has(pane.windowId) ||
                pane.relativePath !== targetPath ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            pane.isSavingTags = false;
            syncInspectorDrawer(pane);
            shell.notify(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : "Could not save image tags.",
                "error"
            );
        }
    };

    const syncInspectorDrawer = (pane) => {
        if (pane.inspectorDrawerContainer === null) {
            return;
        }
        if (pane.systemFile !== null) {
            renderImageInspectorDrawer({
                allTagCounts,
                container: pane.inspectorDrawerContainer,
                documentObject,
                durationSeconds: pane.durationSeconds,
                fileName:
                    pane.systemFile.fileName || extractFileName(pane.systemFile.displayPath),
                isLoadingTags: false,
                isSavingTags: false,
                isSystemFile: true,
                mimeType: pane.systemFile.mimeType ?? "",
                naturalHeight: pane.naturalHeight,
                naturalWidth: pane.naturalWidth,
                pathLabel: pane.systemFile.displayPath,
                sizeBytes: pane.systemFile.sizeBytes,
                tagDetail: null,
            });
            return;
        }
        const activeEntry = resolveActiveEntry(pane);
        renderImageInspectorDrawer({
            allTagCounts,
            container: pane.inspectorDrawerContainer,
            documentObject,
            durationSeconds: pane.durationSeconds,
            fileName: activeEntry?.fileName ?? pane.fileName,
            isLoadingTags: pane.isLoadingTags,
            isSavingTags: pane.isSavingTags,
            isSystemFile: false,
            mimeType:
                activeEntry !== null ? mimeTypeForImagePath(activeEntry.relativePath) : "",
            naturalHeight: pane.naturalHeight,
            naturalWidth: pane.naturalWidth,
            onChangeTags:
                typeof filesApi?.setVaultFileTags === "function"
                    ? (nextTags) => {
                          void savePaneTags(pane, nextTags);
                      }
                    : undefined,
            pathLabel: pane.relativePath,
            sizeBytes: activeEntry?.sizeBytes ?? pane.sizeBytes,
            tagDetail: pane.tagDetail,
        });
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
            pane.durationSeconds = 0;
            pane.naturalWidth = 0;
            pane.naturalHeight = 0;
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

    const createViewportForPane = (pane, initialFile, initialSiblings, mediaKind) => {
        disposeViewport(pane);
        const host = documentObject.createElement("div");
        host.className = "app-images-viewer-root";
        pane.container.replaceChildren(host);
        const sharedViewportOptions = {
            canRestore: () => !pane.isTileHidden,
            container: host,
            documentObject,
            file: initialFile,
            files: context.files ?? null,
            globalObject,
            isInteractionBlocked: () =>
                Boolean(shell.isModalOpen?.() || shell.isContextMenuOpen?.()),
            loaderScope: /** @type {"workspace"} */ ("workspace"),
            onDimensionsLoaded: (metrics) => {
                const expectedPath =
                    pane.systemFile !== null ? pane.systemFile.displayPath : pane.relativePath;
                if (expectedPath === metrics.relativePath) {
                    pane.naturalWidth = metrics.naturalWidth;
                    pane.naturalHeight = metrics.naturalHeight;
                    pane.durationSeconds =
                        typeof (/** @type {{ durationSeconds?: number }} */ (metrics).durationSeconds) ===
                        "number"
                            ? /** @type {{ durationSeconds: number }} */ (metrics).durationSeconds
                            : 0;
                    syncInspectorDrawer(pane);
                }
            },
            onNavigateSibling: (nextRelativePath) => {
                const matched =
                    allImages.find((entry) => entry.relativePath === nextRelativePath) ?? null;
                pane.relativePath = nextRelativePath;
                pane.fileName = matched?.fileName ?? extractFileName(nextRelativePath);
                pane.sizeBytes = matched?.sizeBytes ?? 0;
                pane.durationSeconds = 0;
                pane.naturalWidth = 0;
                pane.naturalHeight = 0;
                pane.tagDetail = null;
                syncWindowView(pane);
                void loadPaneTags(pane);
                onStateChanged();
            },
            onNavigateSystemSibling: (offset) => navigateSystemSibling(pane, offset),
            preferences: getPreferences(),
            siblings: initialSiblings,
            signal: pane.scope.signal,
            transport,
        };
        pane.viewportKind = mediaKind;
        pane.viewportController =
            mediaKind === "video"
                ? createVideoViewportController(sharedViewportOptions)
                : createImageViewportController(sharedViewportOptions);
    };

    const syncWindowView = (pane, syncOptions = {}) => {
        if (disposed || !openWindows.has(pane.windowId)) {
            return;
        }
        syncWindowHeader(pane);
        syncInspectorDrawer(pane);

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
            const targetMediaKind = getMediaKind(
                systemEntry.fileName || systemEntry.displayPath,
                systemEntry.mimeType
            );
            const targetKey = `system:${systemEntry.grantToken}`;
            if (pane.viewportController !== null && pane.viewportKind === targetMediaKind) {
                pane.viewportController.setSiblings([]);
                if (pane.viewportController.getCurrentSourceKey() !== targetKey) {
                    pane.viewportController.loadFile(systemEntry);
                }
                return;
            }
            createViewportForPane(pane, systemEntry, [], targetMediaKind);
            return;
        }

        if (pane.relativePath === null) {
            renderEmptySurface(
                pane,
                "Open an image or video file from Documents or Gallery to inspect it here."
            );
            return;
        }

        const matchedInVault =
            allImages.find((entry) => entry.relativePath === pane.relativePath) ?? null;
        if (hasLoadedVaultImages && matchedInVault === null) {
            renderEmptySurface(pane, `Media file not found in vault: ${pane.relativePath}`);
            return;
        }

        const activeEntry = resolveActiveEntry(pane);
        if (activeEntry === null) {
            return;
        }
        const siblings = resolveSiblingsForPane(pane);
        const targetMediaKind = getMediaKind(activeEntry.relativePath, activeEntry.mimeType);

        if (pane.viewportController !== null && pane.viewportKind === targetMediaKind) {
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

        createViewportForPane(pane, activeEntry, siblings, targetMediaKind);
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
            allImages = collectVaultMediaFiles(vaultFiles);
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
            void refreshTagSuggestions();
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
            durationSeconds: 0,
            explicitSiblingPaths,
            fileName: seededFileName,
            inspectorDrawerContainer: null,
            isLoadingTags: false,
            isSavingTags: false,
            isTileHidden: false,
            naturalHeight: 0,
            naturalWidth: 0,
            relativePath: seededPath,
            scope: createPaneScope(context.ui, signal ?? context.signal ?? null),
            sizeBytes: seededSizeBytes,
            systemFile: seededSystemFile,
            systemNavigationGeneration: 0,
            tagDetail: null,
            tagLoadGeneration: 0,
            viewportController: null,
            viewportKind: null,
            windowId,
            windowShell,
        };
        openWindows.set(windowId, pane);

        if (typeof windowShell.registerDrawerView === "function") {
            pane.scope.add(
                windowShell.registerDrawerView("right", {
                    default: false,
                    icon: "info",
                    id: "inspector",
                    mount: (drawerContainer) => {
                        pane.inspectorDrawerContainer = drawerContainer;
                        syncInspectorDrawer(pane);
                        if (pane.systemFile === null && pane.relativePath !== null) {
                            if (pane.tagDetail === null && !pane.isLoadingTags) {
                                void loadPaneTags(pane);
                            }
                            if (allTagCounts.length === 0) {
                                void refreshTagSuggestions();
                            }
                        }
                        return () => {
                            pane.inspectorDrawerContainer = null;
                        };
                    },
                    order: 10,
                    title: "Inspector",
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
                    if (!visible && pane.viewportKind === "video") {
                        /** @type {{ pause?: () => void } | null} */ (
                            pane.viewportController
                        )?.pause?.();
                    }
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
            if (pane.relativePath !== null) {
                void loadPaneTags(pane);
            }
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
                        mountedPane.tagLoadGeneration += 1;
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
                        mountedPane.durationSeconds = 0;
                        mountedPane.naturalWidth = 0;
                        mountedPane.naturalHeight = 0;
                        mountedPane.tagDetail = null;
                        mountedPane.isLoadingTags = false;
                        mountedPane.isSavingTags = false;
                        mountedPane.explicitSiblingPaths = normalizeSiblingPathList(
                            record.siblings
                        );
                        syncWindowView(mountedPane);
                        if (mountedPane.relativePath !== null) {
                            void loadPaneTags(mountedPane);
                        }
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
            clearTagSuggestionsTimer();
            pendingForceReload = false;
            pendingReloadPaths.clear();
            for (const pane of openWindows.values()) {
                cleanupPane(pane);
            }
            openWindows.clear();
            savedWindowStates.clear();
            allImages = [];
            allTagCounts = [];
        },
        handleVaultClosed() {
            loadGeneration += 1;
            clearEventRefreshTimer();
            clearTagSuggestionsTimer();
            pendingForceReload = false;
            pendingReloadPaths.clear();
            allImages = [];
            allTagCounts = [];
            hasLoadedVaultImages = false;
            savedWindowStates.clear();
            for (const pane of openWindows.values()) {
                pane.systemNavigationGeneration += 1;
                pane.tagLoadGeneration += 1;
                revokePaneSystemFile(pane);
                pane.relativePath = null;
                pane.fileName = "";
                pane.sizeBytes = 0;
                pane.durationSeconds = 0;
                pane.naturalWidth = 0;
                pane.naturalHeight = 0;
                pane.tagDetail = null;
                pane.isLoadingTags = false;
                pane.isSavingTags = false;
                pane.explicitSiblingPaths = null;
                syncWindowView(pane);
            }
        },
        handleVaultFileTagsUpdated(envelopeOrEvent) {
            if (disposed) {
                return;
            }
            const payload =
                envelopeOrEvent && typeof envelopeOrEvent === "object" && envelopeOrEvent.event
                    ? envelopeOrEvent.event
                    : envelopeOrEvent;
            if (!payload || typeof payload.relativePath !== "string") {
                return;
            }
            /** @type {VaultFileTagDetail} */
            const detail = {
                relativePath: payload.relativePath,
                sidecarPath: typeof payload.sidecarPath === "string" ? payload.sidecarPath : null,
                source:
                    payload.source === "sidecar" || payload.source === "embedded"
                        ? payload.source
                        : "none",
                tags: Array.isArray(payload.tags) ? [...payload.tags] : [],
            };
            for (const pane of openWindows.values()) {
                if (pane.systemFile === null && pane.relativePath === detail.relativePath) {
                    pane.tagDetail = detail;
                    pane.isLoadingTags = false;
                    syncInspectorDrawer(pane);
                }
            }
            scheduleTagSuggestionsRefresh();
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
                    (isMediaRelativePath(path) ||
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
            pane.tagLoadGeneration += 1;
            revokePaneSystemFile(pane, nextSystemFile.grantToken);
            pane.systemFile = nextSystemFile;
            pane.relativePath = null;
            pane.fileName =
                nextSystemFile.fileName || extractFileName(nextSystemFile.displayPath);
            pane.sizeBytes = nextSystemFile.sizeBytes;
            pane.durationSeconds = 0;
            pane.naturalWidth = 0;
            pane.naturalHeight = 0;
            pane.tagDetail = null;
            pane.isLoadingTags = false;
            pane.isSavingTags = false;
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
            if (!unchangedPath) {
                pane.durationSeconds = 0;
                pane.naturalWidth = 0;
                pane.naturalHeight = 0;
                pane.tagDetail = null;
            }
            pane.explicitSiblingPaths = nextSiblings;
            syncWindowView(pane);
            if (!unchangedPath) {
                void loadPaneTags(pane);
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
                pane.tagLoadGeneration += 1;
                revokePaneSystemFile(pane);
                pane.relativePath = null;
                pane.fileName = "";
                pane.sizeBytes = 0;
                pane.durationSeconds = 0;
                pane.naturalWidth = 0;
                pane.naturalHeight = 0;
                pane.tagDetail = null;
                pane.isLoadingTags = false;
                pane.isSavingTags = false;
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
