// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Multi-window `app-media:viewer` Tile Window controller rendering supported vault and system
 * images, videos, and audio files directly inside dedicated viewer windows (without gallery chrome
 * or a Ribbon icon).
 */

import { createAudioViewportController } from "./audio_viewport.js";
import { createImageViewportController } from "./image_viewport.js";
import { renderMediaInspectorDrawer } from "./media_inspector_drawer.js";
import {
    MAX_RESUMED_VIDEO_POSITIONS,
    buildCompanionSubtitleTracks,
    buildMediaBlockSnippet,
    collectVaultMediaFiles,
    extractFileName,
    extractLowercaseExtension,
    extractMediaErrorCode,
    extractParentFolder,
    getMediaFormatBadge,
    getMediaKind,
    isMediaRelativePath,
    isSubtitleRelativePath,
    metadataPreferenceForMediaKind,
    metadataSettingKeyForMediaKind,
    mimeTypeForMediaPath,
    shouldStoreResumePosition,
    splitStemExtension,
} from "./media_model.js";
import { resolveNextSiblingAfterDeletion } from "./media_viewport_shared.js";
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
 *   isPlaying: boolean,
 *   isSavingTags: boolean,
 *   isTileHidden: boolean,
 *   mediaLinkSession: Readonly<MediaLinkSessionHandle> | null,
 *   modifiedAtMs: number | null,
 *   naturalHeight: number,
 *   naturalWidth: number,
 *   pendingEditMode: boolean,
 *   pendingShowMeta: boolean | null,
 *   pendingShowMetaKind: "audio" | "image" | "video" | null,
 *   probeState: import("./media_playback_diagnostics.js").MediaProbeDiagnosticState | null,
 *   relativePath: string | null,
 *   scope: {
 *     add: (disposer: (() => void) | null | undefined) => () => void,
 *     dispose: () => void,
 *     signal: AbortSignal | null,
 *   },
 *   showMeta: boolean | null,
 *   sizeBytes: number,
 *   systemFile: Readonly<ShellSystemFileDescriptor> | null,
 *   systemNavigationGeneration: number,
 *   tagDetail: VaultFileTagDetail | null,
 *   tagLoadGeneration: number,
 *   viewportController: (ReturnType<typeof createAudioViewportController> | ReturnType<typeof createImageViewportController> | ReturnType<typeof createVideoViewportController>) | null,
 *   viewportKind: "audio" | "image" | "video" | null,
 *   windowId: string,
 *   windowShell: WindowShellApi,
 * }} ViewerWindowRuntime
 */

/**
 * Creates the multi-window Media viewer controller shared by all open `app-media:viewer` panes.
 * @param {{
 *   context: ShellPluginContext,
 *   documentObject: Document,
 *   eventRefreshDebounceMs?: number,
 *   getPreferences: () => import("./media_model.js").MediaPreferences,
 *   globalObject: StratomiconGlobalObject,
 *   hiddenTileTrimDelayMs?: number,
 *   onStateChanged: () => void,
 *   onUpdatePreference?: ((key: string, value: boolean) => Promise<void> | void) | null,
 * }} options Controller dependencies.
 */
export function createMediaViewerWorkspaceController(options) {
    const {
        context,
        documentObject,
        getPreferences,
        globalObject,
        onStateChanged,
        onUpdatePreference = null,
    } = options;
    const eventRefreshDebounceMs =
        typeof options.eventRefreshDebounceMs === "number" &&
        Number.isFinite(options.eventRefreshDebounceMs) &&
        options.eventRefreshDebounceMs >= 0
            ? options.eventRefreshDebounceMs
            : EVENT_REFRESH_DEBOUNCE_MS;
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
    /** @type {Map<string, number>} */
    const resumedPositions = new Map();
    /** @type {Array<VaultFileEntry>} */
    let allImages = [];
    /** @type {Array<VaultFileEntry>} */
    let allVaultFiles = [];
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
    /** @type {Set<string>} */
    const pendingReloadSubtitlePaths = new Set();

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
        if (pane.mediaLinkSession !== null) {
            pane.mediaLinkSession.unregister();
            pane.mediaLinkSession = null;
        }
        pane.isPlaying = false;
        if (pane.viewportController !== null) {
            pane.viewportController.dispose();
            pane.viewportController = null;
        }
        pane.viewportKind = null;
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

    const recordResumePosition = (relativePath, currentTimeSeconds, durationSeconds) => {
        if (typeof relativePath !== "string" || relativePath.length === 0) {
            return;
        }
        const mediaKind = getMediaKind(relativePath);
        const resumeEnabled =
            mediaKind === "audio"
                ? getPreferences().audioResumePosition
                : getPreferences().videoResumePosition;
        if (!resumeEnabled) {
            return;
        }
        if (!shouldStoreResumePosition(currentTimeSeconds, durationSeconds)) {
            if (resumedPositions.delete(relativePath)) {
                onStateChanged();
            }
            return;
        }
        const rounded = Math.round(currentTimeSeconds * 10) / 10;
        const previous = resumedPositions.get(relativePath);
        resumedPositions.delete(relativePath);
        resumedPositions.set(relativePath, rounded);
        while (resumedPositions.size > MAX_RESUMED_VIDEO_POSITIONS) {
            const oldestKey = resumedPositions.keys().next().value;
            if (oldestKey === undefined) {
                break;
            }
            resumedPositions.delete(oldestKey);
        }
        if (previous === undefined || Math.abs(previous - rounded) >= 1) {
            onStateChanged();
        }
    };

    const resolveActiveEntry = (pane) => {
        if (pane.relativePath === null) {
            return null;
        }
        const matched = allImages.find((entry) => entry.relativePath === pane.relativePath) ?? null;
        if (matched !== null) {
            pane.fileName = matched.fileName;
            pane.sizeBytes = matched.sizeBytes;
            pane.modifiedAtMs =
                typeof matched.modifiedAtMs === "number" && Number.isFinite(matched.modifiedAtMs)
                    ? matched.modifiedAtMs
                    : pane.modifiedAtMs;
            return matched;
        }
        return {
            fileName: pane.fileName || extractFileName(pane.relativePath),
            mimeType: "",
            modifiedAtMs: pane.modifiedAtMs,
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
                getMediaFormatBadge(activeName || pane.systemFile.displayPath),
                "neutral"
            );
            return;
        }
        if (pane.relativePath === null) {
            pane.windowShell.setTitle("Media viewer");
            pane.windowShell.setSubtitle(null);
            pane.windowShell.setHeaderBadge(null);
            return;
        }
        const activeName = pane.fileName || extractFileName(pane.relativePath);
        pane.windowShell.setTitle(activeName);
        pane.windowShell.setSubtitle(pane.relativePath);
        pane.windowShell.setHeaderBadge(getMediaFormatBadge(pane.relativePath), "neutral");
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
        }, eventRefreshDebounceMs);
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
            void context.log?.warn?.("media.tag_save_failed", {
                code: String(error?.code ?? "unknown"),
                extension: extractLowercaseExtension(targetPath),
            });
            shell.notify(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : "Could not save media tags.",
                "error"
            );
        }
    };

    const syncInspectorDrawer = (pane) => {
        if (pane.inspectorDrawerContainer === null) {
            return;
        }
        if (pane.systemFile !== null) {
            const sysFileName =
                pane.systemFile.fileName || extractFileName(pane.systemFile.displayPath);
            renderMediaInspectorDrawer({
                allTagCounts,
                animated: extractLowercaseExtension(sysFileName) === ".gif",
                container: pane.inspectorDrawerContainer,
                documentObject,
                durationSeconds: pane.durationSeconds,
                fileName: sysFileName,
                isLoadingTags: false,
                isSavingTags: false,
                isSystemFile: true,
                mimeType: pane.systemFile.mimeType ?? "",
                modifiedAtMs: null,
                naturalHeight: pane.naturalHeight,
                naturalWidth: pane.naturalWidth,
                onCopyPath:
                    typeof shell.copyText === "function"
                        ? () => {
                              void shell.copyText(pane.systemFile?.displayPath ?? "").then((ok) => {
                                  if (ok) {
                                      shell.notify("Copied file path.", "info");
                                  }
                              });
                          }
                        : undefined,
                pathLabel: pane.systemFile.displayPath,
                probeState: pane.probeState,
                sizeBytes: pane.systemFile.sizeBytes,
                tagDetail: null,
                ui: context.ui ?? null,
            });
            return;
        }
        const activeEntry = resolveActiveEntry(pane);
        const activeRelativePath = pane.relativePath;
        const activeFileName = activeEntry?.fileName ?? pane.fileName;
        renderMediaInspectorDrawer({
            allTagCounts,
            animated: extractLowercaseExtension(activeFileName || activeRelativePath || "") === ".gif",
            container: pane.inspectorDrawerContainer,
            documentObject,
            durationSeconds: pane.durationSeconds,
            fileName: activeFileName,
            isLoadingTags: pane.isLoadingTags,
            isSavingTags: pane.isSavingTags,
            isSystemFile: false,
            mimeType:
                activeEntry !== null ? mimeTypeForMediaPath(activeEntry.relativePath) : "",
            modifiedAtMs: activeEntry?.modifiedAtMs ?? pane.modifiedAtMs,
            naturalHeight: pane.naturalHeight,
            naturalWidth: pane.naturalWidth,
            onChangeTags:
                typeof filesApi?.setVaultFileTags === "function"
                    ? (nextTags) => {
                          void savePaneTags(pane, nextTags);
                      }
                    : undefined,
            onCopyNomBlock:
                activeRelativePath !== null && typeof shell.copyText === "function"
                    ? () => {
                          const stem = splitStemExtension(activeFileName).stem;
                          const snippet = buildMediaBlockSnippet(activeRelativePath, stem);
                          void shell.copyText(snippet).then((ok) => {
                              if (ok) {
                                  shell.notify("Copied .nom media block.", "info");
                              }
                          });
                      }
                    : undefined,
            onCopyPath:
                activeRelativePath !== null && typeof shell.copyText === "function"
                    ? () => {
                          void shell.copyText(activeRelativePath).then((ok) => {
                              if (ok) {
                                  shell.notify("Copied media path.", "info");
                              }
                          });
                      }
                    : undefined,
            onOpenExternally:
                activeRelativePath !== null && typeof transport?.openFileExternally === "function"
                    ? () => {
                          void transport.openFileExternally(activeRelativePath).catch((error) => {
                              shell.notify(
                                  typeof error?.message === "string" && error.message.length > 0
                                      ? error.message
                                      : "Could not open media externally.",
                                  "warn"
                              );
                          });
                      }
                    : undefined,
            onRevealInExplorer:
                activeRelativePath !== null && typeof transport?.revealFileInExplorer === "function"
                    ? () => {
                          void transport.revealFileInExplorer(activeRelativePath).catch((error) => {
                              shell.notify(
                                  typeof error?.message === "string" && error.message.length > 0
                                      ? error.message
                                      : "Could not reveal media in explorer.",
                                  "warn"
                              );
                          });
                      }
                    : undefined,
            pathLabel: activeRelativePath,
            probeState: pane.probeState,
            sizeBytes: activeEntry?.sizeBytes ?? pane.sizeBytes,
            tagDetail: pane.tagDetail,
            ui: context.ui ?? null,
        });
    };

    const renderEmptySurface = (pane, message) => {
        if (pane.relativePath === null) {
            pane.pendingEditMode = false;
        }
        pane.pendingShowMeta = null;
        pane.pendingShowMetaKind = null;
        pane.showMeta = null;
        pane.windowShell.setDirty?.(false);
        disposeViewport(pane);
        const root = documentObject.createElement("div");
        root.className = "app-media-viewer-root";
        const empty = documentObject.createElement("div");
        empty.className = "app-media-viewer-empty";
        const title = documentObject.createElement("div");
        title.className = "app-media-viewer-empty-title";
        title.textContent = "Media viewer";
        const copy = documentObject.createElement("p");
        copy.className = "app-media-viewer-empty-copy";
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
                revokeSystemFileDescriptor(nextSystemFile);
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
            pane.probeState = null;
            pane.explicitSiblingPaths = null;
            syncWindowView(pane);
        } catch (error) {
            if (
                !disposed &&
                openWindows.has(pane.windowId) &&
                pane.systemNavigationGeneration === requestGeneration
            ) {
                void context.log?.warn?.("media.system_sibling_nav_failed", {
                    code: String(error?.code ?? "unknown"),
                });
            }
        }
    };

    const persistMetadataTogglePreference = (mediaKind, nextShowMeta) => {
        if (typeof onUpdatePreference !== "function") {
            return;
        }
        const settingKey = metadataSettingKeyForMediaKind(mediaKind);
        void Promise.resolve(onUpdatePreference(settingKey, nextShowMeta)).catch((error) => {
            if (!disposed) {
                void context.log?.warn?.(
                    "media.preference_save_failed",
                    {
                        code: extractMediaErrorCode(error),
                        key: settingKey,
                    },
                    "Failed to save media metadata toggle preference."
                );
            }
        });
    };

    const resolveInitialShowMetaForPane = (pane, mediaKind) => {
        const pendingShowMeta = pane.pendingShowMeta;
        const pendingShowMetaKind = pane.pendingShowMetaKind;
        pane.pendingShowMeta = null;
        pane.pendingShowMetaKind = null;
        if (
            typeof pendingShowMeta === "boolean" &&
            (pendingShowMetaKind === null || pendingShowMetaKind === mediaKind)
        ) {
            return pendingShowMeta;
        }
        return metadataPreferenceForMediaKind(getPreferences(), mediaKind);
    };

    const handlePaneFileDeleted = (pane, deletedPath) => {
        if (
            disposed ||
            !openWindows.has(pane.windowId) ||
            pane.systemFile !== null ||
            pane.relativePath !== deletedPath
        ) {
            return;
        }
        const currentSiblings = resolveSiblingsForPane(pane);
        const nextSibling = resolveNextSiblingAfterDeletion(currentSiblings, deletedPath);
        allImages = allImages.filter((entry) => entry.relativePath !== deletedPath);
        allVaultFiles = allVaultFiles.filter((entry) => entry.relativePath !== deletedPath);
        pendingReloadPaths.delete(deletedPath);
        resumedPositions.delete(deletedPath);
        for (const openPane of openWindows.values()) {
            if (Array.isArray(openPane.explicitSiblingPaths)) {
                const filtered = openPane.explicitSiblingPaths.filter(
                    (siblingPath) => siblingPath !== deletedPath
                );
                openPane.explicitSiblingPaths = filtered.length > 0 ? filtered : null;
            }
        }
        if (nextSibling !== null) {
            pane.relativePath = nextSibling.relativePath;
            pane.fileName = nextSibling.fileName || extractFileName(nextSibling.relativePath);
            pane.sizeBytes = nextSibling.sizeBytes;
            pane.modifiedAtMs =
                typeof nextSibling.modifiedAtMs === "number" &&
                Number.isFinite(nextSibling.modifiedAtMs)
                    ? nextSibling.modifiedAtMs
                    : null;
            pane.durationSeconds = 0;
            pane.naturalWidth = 0;
            pane.naturalHeight = 0;
            pane.probeState = null;
            pane.tagDetail = null;
            pane.isLoadingTags = false;
            pane.isSavingTags = false;
            pane.pendingEditMode = false;
            syncWindowView(pane);
            void loadPaneTags(pane);
        } else {
            pane.relativePath = null;
            pane.fileName = "";
            pane.sizeBytes = 0;
            pane.modifiedAtMs = null;
            pane.durationSeconds = 0;
            pane.naturalWidth = 0;
            pane.naturalHeight = 0;
            pane.probeState = null;
            pane.tagDetail = null;
            pane.isLoadingTags = false;
            pane.isSavingTags = false;
            pane.explicitSiblingPaths = null;
            pane.pendingEditMode = false;
            if (
                typeof pane.windowShell.getPresentationMode === "function" &&
                pane.windowShell.getPresentationMode() !== "normal"
            ) {
                void pane.windowShell.setPresentationMode?.("normal");
            }
            syncWindowView(pane);
        }
        for (const otherPane of openWindows.values()) {
            if (otherPane !== pane && otherPane.systemFile === null) {
                syncWindowView(otherPane);
            }
        }
        resumedPositions.delete(deletedPath);
        onStateChanged();
        scheduleVaultRefresh();
    };

    const createViewportForPane = (pane, initialFile, initialSiblings, mediaKind) => {
        const activeElement = documentObject.activeElement ?? null;
        const hadViewportFocus = Boolean(
            activeElement !== null && pane.container.contains?.(activeElement)
        );
        disposeViewport(pane);
        const host = documentObject.createElement("div");
        host.className = "app-media-viewer-root";
        pane.container.replaceChildren(host);
        const initialShowMeta = resolveInitialShowMetaForPane(pane, mediaKind);
        pane.showMeta = initialShowMeta;
        const resumeEnabledForKind =
            mediaKind === "audio"
                ? getPreferences().audioResumePosition
                : mediaKind === "video"
                  ? getPreferences().videoResumePosition
                  : false;
        const initialResumeTimeSeconds =
            resumeEnabledForKind && initialFile.sourceKind !== "system"
                ? (resumedPositions.get(initialFile.relativePath) ?? 0)
                : 0;
        const subtitleTracks =
            mediaKind === "video" && initialFile.sourceKind !== "system"
                ? buildCompanionSubtitleTracks(allVaultFiles, initialFile.relativePath)
                : [];
        const sharedViewportOptions = {
            canRestore: () => !pane.isTileHidden || pane.isPlaying,
            container: host,
            documentObject,
            file: initialFile,
            files: context.files ?? null,
            getExistingVaultPaths: () => allVaultFiles.map((entry) => entry.relativePath),
            globalObject,
            initialEditMode: mediaKind === "image" ? pane.pendingEditMode : false,
            initialResumeTimeSeconds,
            initialShowMeta,
            isInteractionBlocked: () =>
                Boolean(shell.isModalOpen?.() || shell.isContextMenuOpen?.()),
            loaderScope: /** @type {"workspace"} */ ("workspace"),
            log: context.log ?? null,
            onAnnotatedCopySaved: () => {
                scheduleVaultRefresh();
            },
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
            onDirtyChange: (dirty) => {
                pane.windowShell.setDirty?.(Boolean(dirty));
            },
            onFileDeleted: (deletedPath) => {
                handlePaneFileDeleted(pane, deletedPath);
            },
            onNavigateSibling: (nextRelativePath) => {
                const matched =
                    allImages.find((entry) => entry.relativePath === nextRelativePath) ?? null;
                pane.relativePath = nextRelativePath;
                pane.fileName = matched?.fileName ?? extractFileName(nextRelativePath);
                pane.sizeBytes = matched?.sizeBytes ?? 0;
                pane.modifiedAtMs = matched?.modifiedAtMs ?? null;
                pane.durationSeconds = 0;
                pane.naturalWidth = 0;
                pane.naturalHeight = 0;
                pane.probeState = null;
                pane.tagDetail = null;
                syncWindowView(pane);
                void loadPaneTags(pane);
                onStateChanged();
            },
            onNavigateSystemSibling: (offset) => navigateSystemSibling(pane, offset),
            onPlaybackPositionUpdate: recordResumePosition,
            onPlaybackStateChange:
                mediaKind === "audio" || mediaKind === "video"
                    ? (playbackSnapshot) => {
                          pane.isPlaying = Boolean(playbackSnapshot.playing);
                          pane.mediaLinkSession?.update({
                              canNext: Boolean(playbackSnapshot.canNext),
                              canPrevious: Boolean(playbackSnapshot.canPrevious),
                              currentTimeSeconds: playbackSnapshot.currentTimeSeconds,
                              durationSeconds: playbackSnapshot.durationSeconds,
                              kind: mediaKind,
                              playbackRate: playbackSnapshot.playbackRate,
                              playing: Boolean(playbackSnapshot.playing),
                              subtitle: playbackSnapshot.subtitle,
                              title: playbackSnapshot.title,
                          });
                      }
                    : null,
            onProbeReport: (probeEvent) => {
                const expectedSourceKey =
                    pane.systemFile !== null
                        ? `system:${pane.systemFile.grantToken ?? pane.systemFile.displayPath}`
                        : `vault:${pane.relativePath ?? ""}`;
                if (probeEvent?.sourceKey === expectedSourceKey) {
                    pane.probeState = probeEvent.state;
                    syncInspectorDrawer(pane);
                }
            },
            onShowMetaChange: (nextShowMeta) => {
                if (disposed || !openWindows.has(pane.windowId) || pane.viewportKind !== mediaKind) {
                    return;
                }
                const normalizedShowMeta = Boolean(nextShowMeta);
                pane.showMeta = normalizedShowMeta;
                onStateChanged();
                persistMetadataTogglePreference(mediaKind, normalizedShowMeta);
            },
            onSnapshotSaved: () => {
                scheduleVaultRefresh();
            },
            preferences: getPreferences(),
            shell,
            siblings: initialSiblings,
            signal: pane.scope.signal,
            subtitleTracks,
            transport,
            ui: context.ui ?? null,
            windowShell: pane.windowShell,
        };
        pane.pendingEditMode = false;
        pane.windowShell.setDirty?.(false);
        pane.viewportKind = mediaKind;
        pane.viewportController =
            mediaKind === "audio"
                ? createAudioViewportController(sharedViewportOptions)
                : mediaKind === "video"
                  ? createVideoViewportController(sharedViewportOptions)
                  : createImageViewportController(sharedViewportOptions);
        if (
            (mediaKind === "audio" || mediaKind === "video") &&
            typeof shell.media?.registerSession === "function"
        ) {
            const initialTitle =
                splitStemExtension(initialFile.fileName || extractFileName(initialFile.displayPath || initialFile.relativePath || "")).stem ||
                initialFile.fileName ||
                "Media";
            const playbackController = /** @type {any} */ (pane.viewportController);
            pane.mediaLinkSession = shell.media.registerSession({
                canNext: Boolean(playbackController?.canNavigateOffset?.(1)),
                canPrevious: Boolean(playbackController?.canNavigateOffset?.(-1)),
                canSeek: true,
                currentTimeSeconds: initialResumeTimeSeconds,
                durationSeconds: 0,
                kind: mediaKind,
                onFocusSource: () => {
                    pane.viewportController?.elements?.shell?.focus?.();
                },
                onNext: () => playbackController?.navigateSiblingByOffset?.(1),
                onPause: () => {
                    playbackController?.pause?.();
                },
                onPlay: () => {
                    playbackController?.play?.();
                },
                onPrevious: () => playbackController?.navigateSiblingByOffset?.(-1),
                onSeekTo: (seconds) => {
                    playbackController?.seekToSeconds?.(seconds);
                },
                onStop: () => {
                    playbackController?.pause?.();
                    playbackController?.seekToSeconds?.(0);
                },
                playbackRate: 1,
                playing: false,
                subtitle: initialFile.displayPath ?? initialFile.relativePath ?? "",
                title: initialTitle,
                windowId: pane.windowId,
            });
        }
        if (hadViewportFocus) {
            pane.viewportController.elements?.shell?.focus?.();
        }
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
                probeMedia: pane.systemFile.probeMedia ?? null,
                readBase64: pane.systemFile.readBase64,
                readByteRange: pane.systemFile.readByteRange ?? null,
                readCompanionSubtitle: pane.systemFile.readCompanionSubtitle ?? null,
                relativePath: pane.systemFile.displayPath,
                resolveMediaUrl: pane.systemFile.resolveMediaUrl ?? null,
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
                "Open an image, video, or audio file from Documents or Gallery to inspect it here."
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
            if (
                typeof pane.pendingShowMeta === "boolean" &&
                (pane.pendingShowMetaKind === null || pane.pendingShowMetaKind === targetMediaKind)
            ) {
                const restoredShowMeta = pane.pendingShowMeta;
                pane.pendingShowMeta = null;
                pane.pendingShowMetaKind = null;
                pane.showMeta = restoredShowMeta;
                pane.viewportController.setShowMeta?.(restoredShowMeta);
            }
            pane.viewportController.setSiblings(siblings);
            const targetKey = `vault:${activeEntry.relativePath}`;
            if (pane.viewportController.getCurrentSourceKey() !== targetKey) {
                const nextLoadOptions =
                    targetMediaKind === "video"
                        ? {
                              initialSeekSeconds: getPreferences().videoResumePosition
                                  ? (resumedPositions.get(activeEntry.relativePath) ?? 0)
                                  : 0,
                              subtitleTracks: buildCompanionSubtitleTracks(
                                  allVaultFiles,
                                  activeEntry.relativePath
                              ),
                          }
                        : targetMediaKind === "audio"
                          ? {
                                initialSeekSeconds: getPreferences().audioResumePosition
                                    ? (resumedPositions.get(activeEntry.relativePath) ?? 0)
                                    : 0,
                            }
                          : { initialEditMode: pane.pendingEditMode };
                pane.pendingEditMode = false;
                pane.viewportController.loadFile(activeEntry, nextLoadOptions);
            } else {
                if (targetMediaKind === "image" && pane.pendingEditMode) {
                    pane.pendingEditMode = false;
                    /** @type {ReturnType<typeof createImageViewportController>} */ (
                        pane.viewportController
                    ).enterAnnotateMode?.();
                }
                if (targetMediaKind === "video") {
                    const nextSubtitleTracks = buildCompanionSubtitleTracks(
                        allVaultFiles,
                        activeEntry.relativePath
                    );
                    const subtitleChanged =
                        Boolean(syncOptions.forceReload) ||
                        (Array.isArray(syncOptions.changedSubtitlePaths) &&
                            nextSubtitleTracks.some((track) =>
                                syncOptions.changedSubtitlePaths.includes(track.relativePath)
                            ));
                    /** @type {{ setSubtitleTracks?: (tracks: Array<any>, options?: { cacheBustToken?: string | number | null, forceReload?: boolean }) => void }} */ (
                        pane.viewportController
                    ).setSubtitleTracks?.(
                        nextSubtitleTracks,
                        subtitleChanged
                            ? {
                                  cacheBustToken: syncOptions.cacheBustToken ?? Date.now(),
                                  forceReload: true,
                              }
                            : undefined
                    );
                }
                if (
                    syncOptions.cacheBustToken &&
                    (syncOptions.forceReload ||
                        (Array.isArray(syncOptions.changedPaths) &&
                            syncOptions.changedPaths.includes(activeEntry.relativePath)))
                ) {
                    pane.viewportController.reload(syncOptions.cacheBustToken);
                }
            }
            return;
        }

        createViewportForPane(pane, activeEntry, siblings, targetMediaKind);
    };

    const refreshVaultMedia = async (refreshOptions = {}) => {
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
            allVaultFiles = Array.isArray(vaultFiles) ? [...vaultFiles] : [];
            allImages = collectVaultMediaFiles(allVaultFiles);
            hasLoadedVaultImages = true;
            const changedPaths = [...pendingReloadPaths];
            pendingReloadPaths.clear();
            const changedSubtitlePaths = [...pendingReloadSubtitlePaths];
            pendingReloadSubtitlePaths.clear();
            const forceReload = pendingForceReload;
            pendingForceReload = false;
            let cacheBustToken = null;
            if (forceReload || changedPaths.length > 0 || changedSubtitlePaths.length > 0) {
                cacheBustSequence += 1;
                cacheBustToken = cacheBustSequence;
            }
            for (const pane of openWindows.values()) {
                syncWindowView(pane, {
                    cacheBustToken,
                    changedPaths,
                    changedSubtitlePaths,
                    forceReload,
                });
            }
            void refreshTagSuggestions();
        } catch (error) {
            if (!disposed) {
                void context.log?.warn?.("media.viewer_list_failed", {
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
                void refreshVaultMedia();
            }
        }, eventRefreshDebounceMs);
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
        const hasLaunchTarget =
            seededSystemFile !== null ||
            (typeof launch?.relativePath === "string" && launch.relativePath.trim().length > 0);
        const restoredShowMeta =
            !hasLaunchTarget && typeof saved?.showMeta === "boolean" ? saved.showMeta : null;
        const restoredShowMetaKind =
            restoredShowMeta !== null && seededPath !== null ? getMediaKind(seededPath) : null;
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
            isPlaying: false,
            isSavingTags: false,
            isTileHidden: false,
            mediaLinkSession: null,
            modifiedAtMs: null,
            naturalHeight: 0,
            naturalWidth: 0,
            pendingEditMode: launch?.mode === "edit",
            pendingShowMeta: restoredShowMeta,
            pendingShowMetaKind: restoredShowMetaKind,
            probeState: null,
            relativePath: seededPath,
            scope: createPaneScope(context.ui, signal ?? context.signal ?? null),
            showMeta: null,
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
        const existingPane = openWindows.get(windowId);
        if (existingPane !== undefined) {
            openWindows.delete(windowId);
            cleanupPane(existingPane);
        }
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

        if (typeof windowShell.onBeforeClose === "function") {
            pane.scope.add(
                windowShell.onBeforeClose(() => {
                    if (pane.viewportKind === "image" && pane.viewportController !== null) {
                        const imageController =
                            /** @type {ReturnType<typeof createImageViewportController>} */ (
                                pane.viewportController
                            );
                        if (typeof imageController.confirmDiscardAnnotationsIfDirty === "function") {
                            return imageController.confirmDiscardAnnotationsIfDirty();
                        }
                    }
                    return true;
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
                    if (
                        !disposed &&
                        pane.isTileHidden &&
                        !pane.isPlaying &&
                        openWindows.has(pane.windowId)
                    ) {
                        pane.viewportController?.trimMemory();
                    }
                },
                onVisibilityChange: (visible, wasTrimmedByObserver) => {
                    pane.isTileHidden = !visible;
                    if (
                        !visible &&
                        pane.viewportKind === "video" &&
                        getPreferences().videoPauseOnBackground === true
                    ) {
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
            if (pane.relativePath !== null) {
                pendingReloadPaths.delete(pane.relativePath);
            }
            void refreshVaultMedia();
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
            resumedPositions.clear();
            const rawResumed = saved?.data?.resumedPositions;
            if (rawResumed && typeof rawResumed === "object") {
                for (const [pathKey, rawTime] of Object.entries(rawResumed)) {
                    if (
                        typeof pathKey === "string" &&
                        pathKey.length > 0 &&
                        typeof rawTime === "number" &&
                        Number.isFinite(rawTime) &&
                        rawTime > 0 &&
                        resumedPositions.size < MAX_RESUMED_VIDEO_POSITIONS
                    ) {
                        resumedPositions.set(pathKey, rawTime);
                    }
                }
            }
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
                        mountedPane.probeState = null;
                        mountedPane.tagDetail = null;
                        mountedPane.isLoadingTags = false;
                        mountedPane.isSavingTags = false;
                        mountedPane.explicitSiblingPaths = normalizeSiblingPathList(
                            record.siblings
                        );
                        mountedPane.pendingShowMeta =
                            typeof record.showMeta === "boolean" ? record.showMeta : null;
                        mountedPane.pendingShowMetaKind =
                            mountedPane.pendingShowMeta !== null && mountedPane.relativePath !== null
                                ? getMediaKind(mountedPane.relativePath)
                                : null;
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
            /** @type {Record<string, number>} */
            const positions = {};
            for (const [pathKey, seconds] of resumedPositions.entries()) {
                positions[pathKey] = seconds;
            }
            return { resumedPositions: positions, windows };
        },
        dispose() {
            disposed = true;
            clearEventRefreshTimer();
            clearTagSuggestionsTimer();
            pendingForceReload = false;
            pendingReloadPaths.clear();
            pendingReloadSubtitlePaths.clear();
            for (const pane of openWindows.values()) {
                cleanupPane(pane);
            }
            openWindows.clear();
            savedWindowStates.clear();
            resumedPositions.clear();
            allImages = [];
            allVaultFiles = [];
            allTagCounts = [];
        },
        handleVaultClosed() {
            loadGeneration += 1;
            clearEventRefreshTimer();
            clearTagSuggestionsTimer();
            pendingForceReload = false;
            pendingReloadPaths.clear();
            pendingReloadSubtitlePaths.clear();
            allImages = [];
            allVaultFiles = [];
            allTagCounts = [];
            hasLoadedVaultImages = false;
            savedWindowStates.clear();
            resumedPositions.clear();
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
                pane.probeState = null;
                pane.tagDetail = null;
                pane.isLoadingTags = false;
                pane.isSavingTags = false;
                pane.explicitSiblingPaths = null;
                pane.pendingShowMeta = null;
                pane.pendingShowMetaKind = null;
                pane.showMeta = null;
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
                for (const [trackedPath, seconds] of [...resumedPositions.entries()]) {
                    const rewritten = rewriteFolderPathPrefix(trackedPath, oldPath, newPath);
                    if (rewritten !== null && rewritten !== trackedPath) {
                        resumedPositions.delete(trackedPath);
                        resumedPositions.set(rewritten, seconds);
                    }
                }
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
                            if (pane.tagDetail !== null) {
                                pane.tagDetail = {
                                    ...pane.tagDetail,
                                    relativePath: rewritten,
                                    sidecarPath:
                                        pane.tagDetail.sidecarPath !== null
                                            ? rewriteFolderPathPrefix(
                                                  pane.tagDetail.sidecarPath,
                                                  oldPath,
                                                  newPath
                                              ) ?? pane.tagDetail.sidecarPath
                                            : null,
                                };
                            }
                            pendingReloadPaths.add(rewritten);
                            anyStateChanged = true;
                            syncInspectorDrawer(pane);
                            void loadPaneTags(pane);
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
                const folderPrefix = `${singlePath}/`;
                for (const trackedPath of [...resumedPositions.keys()]) {
                    if (trackedPath === singlePath || trackedPath.startsWith(folderPrefix)) {
                        resumedPositions.delete(trackedPath);
                    }
                }
                scheduleVaultRefresh();
                return;
            }

            const changedSubtitleEventPaths = [singlePath, oldPath, newPath].filter(
                (path) => typeof path === "string" && isSubtitleRelativePath(path)
            );
            if (changedSubtitleEventPaths.length > 0) {
                for (const path of changedSubtitleEventPaths) {
                    pendingReloadSubtitlePaths.add(path);
                }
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
                const movedResume = resumedPositions.get(oldPath);
                if (movedResume !== undefined) {
                    resumedPositions.delete(oldPath);
                    resumedPositions.set(newPath, movedResume);
                }
                let anyStateChanged = false;
                for (const pane of openWindows.values()) {
                    if (pane.relativePath === oldPath) {
                        pane.relativePath = newPath;
                        pane.fileName = extractFileName(newPath);
                        if (pane.tagDetail !== null) {
                            const updatedSidecar =
                                pane.tagDetail.sidecarPath === `${oldPath}.xmp`
                                    ? `${newPath}.xmp`
                                    : pane.tagDetail.sidecarPath;
                            pane.tagDetail = {
                                ...pane.tagDetail,
                                relativePath: newPath,
                                sidecarPath: updatedSidecar,
                            };
                        }
                        anyStateChanged = true;
                        syncInspectorDrawer(pane);
                        void loadPaneTags(pane);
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
            pane.probeState = null;
            pane.tagDetail = null;
            pane.isLoadingTags = false;
            pane.isSavingTags = false;
            pane.explicitSiblingPaths = null;
            pane.pendingShowMeta = null;
            pane.pendingShowMetaKind = null;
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
            if (payload?.mode === "edit") {
                pane.pendingEditMode = true;
            } else if (!unchangedPath) {
                pane.pendingEditMode = false;
            }
            pane.relativePath = normalized;
            pane.fileName = nextFileName;
            pane.sizeBytes = nextSizeBytes;
            if (!unchangedPath) {
                pane.durationSeconds = 0;
                pane.naturalWidth = 0;
                pane.naturalHeight = 0;
                pane.probeState = null;
                pane.tagDetail = null;
            }
            pane.explicitSiblingPaths = nextSiblings;
            pane.pendingShowMeta = null;
            pane.pendingShowMetaKind = null;
            syncWindowView(pane);
            if (!unchangedPath) {
                pendingReloadPaths.delete(normalized);
                void loadPaneTags(pane);
                onStateChanged();
            }
            if (
                !hasLoadedVaultImages ||
                !allImages.some((entry) => entry.relativePath === normalized)
            ) {
                void refreshVaultMedia();
            }
        },
        refreshVaultMedia,
        resetState() {
            savedWindowStates.clear();
            resumedPositions.clear();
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
                pane.probeState = null;
                pane.tagDetail = null;
                pane.isLoadingTags = false;
                pane.isSavingTags = false;
                pane.explicitSiblingPaths = null;
                pane.pendingShowMeta = null;
                pane.pendingShowMetaKind = null;
                pane.showMeta = null;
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
            showMeta: null,
            siblings: null,
        };
    }
    return {
        relativePath: pane.relativePath,
        showMeta: typeof pane.showMeta === "boolean" ? pane.showMeta : null,
        siblings: pane.explicitSiblingPaths,
    };
}
