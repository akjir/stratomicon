// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable interactive image viewport shared by the multi-window `app-media:viewer` Tile Window
 * and the embedded `<stratomicon-media-viewer>` `file_handler` fallback custom element.
 *
 * Built on `media_viewport_shared.js` and `media_visual_stage.js`: provides full-space Fit scaling
 * (scaling both down and up to fill its stage across all 4 orientations and live resizes),
 * cursor-anchored plain-wheel (in viewer windows) and `Ctrl/Meta+Wheel` zoom, two-finger touch
 * pinch, drag-to-pan, double-click zoom toggle, `WindowShell` 4-tier presentation modes with
 * YouTube-style hover-reveal overlay chrome, vector annotation, Copy Image (`Ctrl+C`), rotation,
 * flip H/V, contrast backdrops, pixelated zoom, metadata bar, and safe `<img>` memory trimming.
 */

import { createImageAnnotatorController } from "./image_annotator_controller.js";
import { releaseAnnotatorScratchCanvas } from "./image_annotator_renderer.js";
import { buildImageExportErrorDiagnostics } from "./image_export_diagnostics.js";
import { createManagedImageLoader } from "./image_source_loader.js";
import { createMediaMetaBarController } from "./media_meta_bar.js";
import {
    DEFAULT_ZOOM_PERCENT,
    buildTransformCss,
    decodeBase64ToBytes,
    encodeUint8ArrayToBase64,
    extractLowercaseExtension,
    formatByteSize,
    formatDimensionsSummary,
    getMediaFormatBadge,
    isEditableEventTarget,
    nextBackdropMode,
    normalizeMediaPreferences,
    normalizeRotationDegrees,
    stepZoomPercent,
} from "./media_model.js";
import { clampCanvasExportDimensions } from "./media_security.js";
import { createMediaStatusBannerController } from "./media_status_banner.js";
import {
    buildDeleteFileMenuItems,
    buildOverflowMenu,
    buildPresentationMenuItems,
    buildSiblingNavGroup,
    createMediaFallbackToolbar,
    createPresentationOverlayController,
    createSiblingNavigationHelper,
    createVaultMediaDeleter,
    getMediaSourceKey,
    makeMediaCompactButton,
    makeMediaIconButton,
    normalizeMediaFileDescriptor,
    openAnchoredMenuPopover,
    openVaultMediaExternally,
    revealVaultMediaInExplorer,
} from "./media_viewport_shared.js";
import {
    applyCursorAnchoredZoom,
    bindStagePanAndPinch,
    bindStageWheelZoom,
    computeStageAvailableBox,
    computeVisualDisplayBox,
    computeVisualEffectiveScalePercent,
    computeVisualFitBox,
    isStageOverflowing,
} from "./media_visual_stage.js";

const ARROW_PAN_STEP_PX = 48;
const BACKDROP_LABELS = Object.freeze({
    checkerboard: "Checkerboard",
    dark: "Dark",
    light: "Light",
    theme: "Theme",
});

/**
 * @typedef {{
 *   backdrop: "theme" | "checkerboard" | "dark" | "light",
 *   fitMode: "fit" | "width" | "actual" | "custom",
 *   flipHorizontal: boolean,
 *   flipVertical: boolean,
 *   isFullscreen: boolean,
 *   naturalHeight: number,
 *   naturalWidth: number,
 *   pixelated: boolean,
 *   presentationMode: WindowPresentationMode,
 *   rotationDegrees: 0 | 90 | 180 | 270,
 *   showMeta: boolean,
 *   zoomPercent: number,
 * }} ImageViewportState
 */

/**
 * Mounts an interactive image viewport inside `container` and returns a live controller.
 * @param {{
 *   canRestore?: (() => boolean) | null,
 *   container: HTMLElement,
 *   documentObject?: Document,
 *   file: Record<string, any>,
 *   files?: Readonly<PluginFilesApi> | null,
 *   getExistingVaultPaths?: (() => Iterable<string>) | null,
 *   globalObject?: StratomiconGlobalObject,
 *   initialEditMode?: boolean,
 *   initialShowMeta?: boolean,
 *   isInteractionBlocked?: (() => boolean) | null,
 *   loaderScope?: "lazy" | "workspace",
 *   log?: Readonly<PluginLogApi> | null,
 *   onAnnotatedCopySaved?: ((createdRelativePath: string) => void) | null,
 *   onDimensionsLoaded?: ((metrics: { naturalHeight: number, naturalWidth: number, relativePath: string }) => void) | null,
 *   onDirtyChange?: ((dirty: boolean) => void) | null,
 *   onFileDeleted?: ((relativePath: string) => void) | null,
 *   onNavigateSibling?: ((nextRelativePath: string) => void) | null,
 *   onNavigateSystemSibling?: ((offset: -1 | 1) => Promise<void> | void) | null,
 *   onOpenInWindow?: ((relativePath: string) => void) | null,
 *   onProbeReport?: ((payload: { relativePath: string, sourceKey: string, state: import("./media_playback_diagnostics.js").MediaProbeDiagnosticState }) => void) | null,
 *   onShowMetaChange?: ((showMeta: boolean) => void) | null,
 *   preferences?: Partial<import("./media_model.js").MediaPreferences> | null,
 *   shell?: Partial<ShellPluginApi> | null,
 *   siblings?: Array<VaultFileEntry>,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 *   windowShell?: Readonly<WindowShellApi> | null,
 * }} options Viewport configuration.
 */
export function createImageViewportController(options) {
    const documentObject = options.documentObject ?? options.container.ownerDocument;
    const globalObject = options.globalObject ?? globalThis;
    const ui = options.ui ?? null;
    const log = options.log ?? null;
    const shell = options.shell ?? null;
    const windowShell = options.windowShell ?? null;
    const prefs = normalizeMediaPreferences(options.preferences);

    /** @type {Array<() => void>} */
    const disposers = [];
    let currentFile = normalizeMediaFileDescriptor(options.file);
    let siblings = Array.isArray(options.siblings) ? options.siblings : [];
    let disposed = false;
    /** @type {{ close: () => void } | null} */
    let activePopover = null;
    /** @type {ReturnType<typeof createImageAnnotatorController> | null} */
    let annotatorController = null;
    let pendingEditMode = Boolean(options.initialEditMode);

    const overlayService =
        typeof ui?.overlays?.createOverlayService === "function"
            ? ui.overlays.createOverlayService({
                  documentObject,
                  globalObject,
                  shell: shell ?? null,
              })
            : null;
    if (overlayService !== null) {
        disposers.push(() => overlayService.dispose());
    }

    const userOverrides = {
        backdrop: false,
        fitMode: false,
        pixelated: false,
    };

    /** @type {ImageViewportState} */
    const state = {
        backdrop: prefs.defaultBackdrop,
        fitMode: prefs.defaultFitMode,
        flipHorizontal: false,
        flipVertical: false,
        isFullscreen: false,
        naturalHeight: 0,
        naturalWidth: 0,
        pixelated: prefs.pixelatedRendering,
        presentationMode: "normal",
        rotationDegrees: 0,
        showMeta: typeof options.initialShowMeta === "boolean" ? options.initialShowMeta : true,
        zoomPercent: DEFAULT_ZOOM_PERCENT,
    };

    const dom = buildImageViewportDom(documentObject, {
        hasOpenInWindow: typeof options.onOpenInWindow === "function",
        ui,
    });
    options.container.replaceChildren(dom.shell);

    const closeActivePopover = () => {
        if (activePopover !== null) {
            const handle = activePopover;
            activePopover = null;
            handle.close();
        }
    };

    const statusBannerController = createMediaStatusBannerController({
        banner: dom.statusBanner,
        documentObject,
        globalObject,
        log,
        shell,
        ui,
    });
    disposers.push(() => statusBannerController.dispose());

    const setStatusError = (message) => {
        statusBannerController.update({
            message: typeof message === "string" ? message : "",
            tone: "error",
        });
    };

    const siblingNav = createSiblingNavigationHelper({
        getCurrentFile: () => currentFile,
        getSiblings: () => siblings,
        isDisposed: () => disposed,
        navGroup: dom.navGroup,
        nextButton: dom.nextButton,
        onNavigateSibling: options.onNavigateSibling ?? null,
        onNavigateSystemSibling: options.onNavigateSystemSibling ?? null,
        onUpdateCurrentFile: (patch) => {
            currentFile = { ...currentFile, ...patch };
        },
        prevButton: dom.prevButton,
        siblingReadout: dom.siblingReadout,
    });

    const computeEffectiveScalePercent = () =>
        computeVisualEffectiveScalePercent(state, dom.stage, globalObject);

    const canPanStage = () =>
        annotatorController === null &&
        (state.fitMode === "actual" ||
            state.fitMode === "custom" ||
            state.fitMode === "width" ||
            isStageOverflowing(dom.stage));

    const applyImagePresentation = () => {
        const isFit = state.fitMode === "fit";
        const isFitWidth = state.fitMode === "width";
        const isManualZoom = !isFit && !isFitWidth;
        const swapped = state.rotationDegrees === 90 || state.rotationDegrees === 270;
        const transformCss = buildTransformCss(state);
        const stageBox = computeStageAvailableBox(dom.stage, globalObject);
        const hasNaturalSize = state.naturalWidth > 0 && state.naturalHeight > 0;
        const hasMeasuredStage = stageBox.width > 0 && (isFitWidth || stageBox.height > 0);
        const effectiveScale = computeEffectiveScalePercent();

        const useExplicitFitDimensions =
            (isFit || isFitWidth) && hasNaturalSize && hasMeasuredStage;
        const useCssFit = isFit && !swapped && !useExplicitFitDimensions;
        const useCssFitWidth = isFitWidth && !swapped && !useExplicitFitDimensions;

        dom.canvas.classList?.toggle("media-viewer-canvas-fit", useCssFit);
        dom.image.classList?.toggle("media-viewer-img-fit", useCssFit);
        dom.image.classList?.toggle("media-viewer-img-fit-width", useCssFitWidth);
        dom.image.classList?.toggle("media-viewer-img-pixelated", state.pixelated);
        dom.image.style.transform = transformCss;

        if (isManualZoom) {
            const box = computeVisualDisplayBox(state, state.zoomPercent);
            if (box !== null) {
                dom.canvas.style.width = `${box.canvasWidth}px`;
                dom.canvas.style.height = `${box.canvasHeight}px`;
                dom.image.style.width = `${box.mediaWidth}px`;
                dom.image.style.height = `${box.mediaHeight}px`;
            } else {
                dom.canvas.style.width = "";
                dom.canvas.style.height = "";
                dom.image.style.width = `${state.zoomPercent}%`;
                dom.image.style.height = "auto";
            }
        } else if (useExplicitFitDimensions) {
            const box = computeVisualFitBox(state, dom.stage, globalObject);
            if (box !== null) {
                dom.canvas.style.width = `${box.canvasWidth}px`;
                dom.canvas.style.height = `${box.canvasHeight}px`;
                dom.image.style.width = `${box.mediaWidth}px`;
                dom.image.style.height = `${box.mediaHeight}px`;
            }
        } else {
            dom.canvas.style.width = "";
            dom.canvas.style.height = "";
            dom.image.style.width = "";
            dom.image.style.height = "";
        }

        const pannable = canPanStage();
        dom.stage.setAttribute("data-backdrop", state.backdrop);
        dom.stage.setAttribute(
            "data-checkerboard",
            state.backdrop === "checkerboard" ? "true" : "false"
        );
        dom.stage.setAttribute("data-fit-mode", state.fitMode);
        dom.stage.setAttribute("data-pannable", pannable ? "true" : "false");
        dom.stage.setAttribute("data-zoomed", isManualZoom ? "true" : "false");

        dom.zoomReadout.textContent = isFit
            ? "Fit"
            : isFitWidth
              ? "Width"
              : `${state.zoomPercent}%`;
        dom.zoomReadout.title =
            isFit && hasNaturalSize && hasMeasuredStage
                ? `Fit to window (${effectiveScale}%)`
                : isFitWidth && hasNaturalSize && hasMeasuredStage
                  ? `Fit width (${effectiveScale}%)`
                  : `${state.zoomPercent}%`;
        dom.fitButton.classList?.toggle("is-active", isFit);
        dom.fitButton.setAttribute("aria-pressed", isFit ? "true" : "false");
        const isActual = isManualZoom && state.zoomPercent === 100;
        dom.actualButton.classList?.toggle("is-active", isActual);
        dom.actualButton.setAttribute("aria-pressed", isActual ? "true" : "false");
        dom.infoButton.classList?.toggle("is-active", state.showMeta);
        dom.infoButton.setAttribute("aria-pressed", state.showMeta ? "true" : "false");
        if (annotatorController !== null) {
            annotatorController.refreshLayout();
        }
    };

    /** @type {ReturnType<typeof createMediaMetaBarController> | null} */
    let metaBarController = null;

    const presentationOverlay = createPresentationOverlayController({
        chromeElements: [dom.toolbar, dom.annotatorToolbarHost, dom.statusBanner, dom.metaBar],
        documentObject,
        fullscreenButton: dom.fullscreenButton,
        isKeepVisible: () =>
            annotatorController !== null ||
            activePopover !== null ||
            overlayService?.isModalOpen?.() === true ||
            metaBarController?.isOverlayOpen() === true,
        onModeChange: (nextMode) => {
            state.presentationMode = nextMode;
            state.isFullscreen = nextMode === "app-fullscreen" || nextMode === "os-fullscreen";
            applyImagePresentation();
        },
        paneFullButton: dom.paneFullButton,
        shellElement: dom.shell,
        stageTarget: dom.stage,
        ui,
        windowShell,
    });
    state.presentationMode = presentationOverlay.getMode();
    state.isFullscreen = presentationOverlay.isFullscreen();
    disposers.push(() => presentationOverlay.dispose());

    metaBarController = createMediaMetaBarController({
        documentObject,
        globalObject,
        log,
        metaBar: dom.metaBar,
        onOverlayOpenChange: (open) => {
            if (open) {
                presentationOverlay.revealOverlay();
            } else {
                presentationOverlay.scheduleAutoHide();
            }
        },
        shell,
        ui,
    });
    disposers.push(() => metaBarController?.dispose());

    const loader = createManagedImageLoader({
        canRestore: options.canRestore ?? null,
        files: options.files ?? null,
        globalObject,
        imageElement: dom.image,
        log,
        onError: (message) => {
            setStatusError(message);
        },
        onLoaded: ({ naturalHeight, naturalWidth }) => {
            state.naturalWidth = naturalWidth;
            state.naturalHeight = naturalHeight;
            setStatusError("");
            applyImagePresentation();
            updateMetadataBar();
            if (pendingEditMode) {
                enterAnnotateMode();
            } else if (annotatorController !== null) {
                annotatorController.refreshLayout();
            }
            options.onDimensionsLoaded?.({
                naturalHeight,
                naturalWidth,
                relativePath: currentFile.relativePath,
            });
        },
        onProbeReport: (probeState) => {
            if (!disposed) {
                options.onProbeReport?.({
                    relativePath: currentFile.relativePath,
                    sourceKey: getMediaSourceKey(currentFile),
                    state: probeState,
                });
            }
        },
        scope: options.loaderScope ?? "lazy",
        signal: options.signal ?? null,
        transport: options.transport,
    });

    const updateMetadataBar = () => {
        const prefixParts = [];
        const dims = formatDimensionsSummary(state.naturalWidth, state.naturalHeight);
        if (dims.length > 0) {
            prefixParts.push(dims);
        }
        prefixParts.push(getMediaFormatBadge(currentFile.fileName || currentFile.displayPath));
        if (typeof currentFile.sizeBytes === "number" && currentFile.sizeBytes >= 0) {
            prefixParts.push(formatByteSize(currentFile.sizeBytes));
        }
        metaBarController.update({
            displayPath: currentFile.displayPath,
            prefixParts,
            sourceKey: getMediaSourceKey(currentFile),
            sourceKind: currentFile.sourceKind,
            visible: state.showMeta,
        });
    };

    const syncAnnotateButtonState = () => {
        const annotating = annotatorController !== null;
        dom.annotateButton.classList?.toggle("is-active", annotating);
        dom.annotateButton.setAttribute("aria-pressed", annotating ? "true" : "false");
        dom.rotateCwButton.disabled = annotating;
        dom.stage.setAttribute("data-annotating", annotating ? "true" : "false");
        if (annotating) {
            presentationOverlay.revealOverlay();
        } else {
            presentationOverlay.scheduleAutoHide();
        }
    };

    const exitAnnotateMode = () => {
        pendingEditMode = false;
        if (annotatorController !== null) {
            const controller = annotatorController;
            annotatorController = null;
            controller.dispose();
        }
        syncAnnotateButtonState();
        applyImagePresentation();
    };

    const enterAnnotateMode = () => {
        if (disposed) {
            return false;
        }
        if (annotatorController !== null) {
            annotatorController.refreshLayout();
            return true;
        }
        const naturalWidth = Math.round(Number(dom.image.naturalWidth ?? state.naturalWidth));
        const naturalHeight = Math.round(Number(dom.image.naturalHeight ?? state.naturalHeight));
        if (naturalWidth <= 0 || naturalHeight <= 0) {
            pendingEditMode = true;
            return false;
        }
        pendingEditMode = false;
        closeActivePopover();
        cancelActivePan();
        if (state.rotationDegrees !== 0 || state.flipHorizontal || state.flipVertical) {
            state.rotationDegrees = 0;
            state.flipHorizontal = false;
            state.flipVertical = false;
            applyImagePresentation();
        }
        annotatorController = createImageAnnotatorController({
            canvasWrapper: dom.canvas,
            documentObject,
            files: options.files ?? null,
            getCurrentFile: () => currentFile,
            getExistingVaultPaths: options.getExistingVaultPaths ?? null,
            globalObject,
            imageElement: dom.image,
            isInteractionBlocked: options.isInteractionBlocked ?? null,
            log,
            onAnnotatedCopySaved: options.onAnnotatedCopySaved ?? null,
            onDirtyChange: options.onDirtyChange ?? null,
            onExit: () => {
                exitAnnotateMode();
            },
            shell,
            shellRoot: dom.shell,
            toolbarHost: dom.annotatorToolbarHost,
            ui,
        });
        syncAnnotateButtonState();
        return true;
    };

    const confirmDiscardAnnotationsIfDirty = async () => {
        if (annotatorController === null) {
            return true;
        }
        return annotatorController.confirmDiscardIfDirty();
    };

    const toggleAnnotateMode = async () => {
        if (annotatorController !== null) {
            const confirmed = await confirmDiscardAnnotationsIfDirty();
            if (confirmed && !disposed) {
                exitAnnotateMode();
            }
            return;
        }
        enterAnnotateMode();
    };

    const setManualZoom = (nextPercent, anchorPoint = null) => {
        applyCursorAnchoredZoom({
            anchorPoint,
            applyNextZoom: (clamped) => {
                userOverrides.fitMode = true;
                state.fitMode = clamped === 100 ? "actual" : "custom";
                state.zoomPercent = clamped;
                applyImagePresentation();
            },
            computeBoxForScale: (scale) => computeVisualDisplayBox(state, scale),
            computeCurrentScale: computeEffectiveScalePercent,
            nextPercent,
            stage: dom.stage,
        });
    };

    const stepZoom = (direction, anchorPoint = null) => {
        setManualZoom(stepZoomPercent(computeEffectiveScalePercent(), direction), anchorPoint);
    };

    const resetView = () => {
        userOverrides.fitMode = false;
        userOverrides.backdrop = false;
        userOverrides.pixelated = false;
        state.fitMode = prefs.defaultFitMode;
        state.backdrop = prefs.defaultBackdrop;
        state.pixelated = prefs.pixelatedRendering;
        state.zoomPercent = DEFAULT_ZOOM_PERCENT;
        state.rotationDegrees = 0;
        state.flipHorizontal = false;
        state.flipVertical = false;
        applyImagePresentation();
    };

    const getCurrentSourceKey = () => getMediaSourceKey(currentFile);

    const readVaultEpoch = () =>
        typeof shell?.getVaultEpoch === "function" ? (shell.getVaultEpoch() ?? null) : null;

    const copyCurrentImage = async () => {
        if (disposed || options.signal?.aborted) {
            return false;
        }
        if (annotatorController !== null) {
            return annotatorController.copyAnnotatedPng();
        }
        const capturedSourceKey = getCurrentSourceKey();
        const capturedVaultEpoch = readVaultEpoch();
        const isStaleCopy = () =>
            disposed ||
            Boolean(options.signal?.aborted) ||
            getCurrentSourceKey() !== capturedSourceKey ||
            (typeof shell?.getVaultEpoch === "function" && readVaultEpoch() !== capturedVaultEpoch);

        const width = Math.round(Number(dom.image.naturalWidth ?? state.naturalWidth));
        const height = Math.round(Number(dom.image.naturalHeight ?? state.naturalHeight));
        const ClipboardItemCtor = /** @type {any} */ (
            globalObject?.ClipboardItem ?? globalThis.ClipboardItem
        );
        const canWriteNativeImage = typeof shell?.clipboard?.writeImage === "function";
        const canWriteBrowserImage =
            typeof ClipboardItemCtor === "function" &&
            typeof globalObject?.navigator?.clipboard?.write === "function";

        /** @type {ReturnType<typeof buildImageExportErrorDiagnostics> | null} */
        let lastCopyDiagnostics = null;
        const exportBounds = clampCanvasExportDimensions(width, height);
        if (exportBounds !== null && (canWriteNativeImage || canWriteBrowserImage)) {
            /** @type {"canvas_export" | "clipboard_write"} */
            let copyStage = "canvas_export";
            try {
                /** @type {Blob | null} */
                let blob = null;
                /** @type {Uint8Array | null} */
                let pngBytes = null;
                const canvas = documentObject.createElement("canvas");
                try {
                    canvas.width = exportBounds.width;
                    canvas.height = exportBounds.height;
                    const canvasContext =
                        typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
                    if (canvasContext && typeof canvasContext.drawImage === "function") {
                        canvasContext.drawImage(
                            dom.image,
                            0,
                            0,
                            exportBounds.width,
                            exportBounds.height
                        );
                        if (typeof canvas.toBlob === "function") {
                            blob = await new Promise((resolve) => {
                                canvas.toBlob((result) => resolve(result), "image/png");
                            });
                            if (blob && typeof blob.arrayBuffer === "function") {
                                pngBytes = new Uint8Array(await blob.arrayBuffer());
                            }
                        }
                        if (pngBytes === null && typeof canvas.toDataURL === "function") {
                            const dataUrl = canvas.toDataURL("image/png");
                            const prefix = "data:image/png;base64,";
                            if (typeof dataUrl === "string" && dataUrl.startsWith(prefix)) {
                                pngBytes = decodeBase64ToBytes(
                                    dataUrl.slice(prefix.length),
                                    globalObject
                                );
                            }
                        }
                    }
                } finally {
                    canvas.width = 0;
                    canvas.height = 0;
                }
                if (isStaleCopy()) {
                    return false;
                }
                copyStage = "clipboard_write";
                if (canWriteNativeImage && pngBytes !== null && pngBytes.length > 0) {
                    const pngBase64 = encodeUint8ArrayToBase64(pngBytes, globalObject);
                    const nativeCopied = Boolean(await shell?.clipboard?.writeImage?.(pngBase64));
                    if (isStaleCopy()) {
                        return false;
                    }
                    if (nativeCopied) {
                        shell?.notify?.("Copied image to clipboard.", "info");
                        return true;
                    }
                }
                if (canWriteBrowserImage && blob) {
                    await globalObject.navigator.clipboard.write([
                        new ClipboardItemCtor({ "image/png": blob }),
                    ]);
                    if (isStaleCopy()) {
                        return false;
                    }
                    shell?.notify?.("Copied image to clipboard.", "info");
                    return true;
                }
            } catch (error) {
                if (isStaleCopy()) {
                    return false;
                }
                lastCopyDiagnostics = buildImageExportErrorDiagnostics({
                    error,
                    extension: extractLowercaseExtension(
                        currentFile.fileName || currentFile.displayPath
                    ),
                    imageElement: dom.image,
                    operation: "image_copy",
                    sourceKind: currentFile.sourceKind,
                    stage: copyStage,
                });
                void log?.warn?.(
                    "media.image_copy_fallback",
                    lastCopyDiagnostics.fields,
                    lastCopyDiagnostics.logMessage
                );
            }
        }
        if (isStaleCopy()) {
            return false;
        }
        if (
            currentFile.sourceKind === "vault" &&
            currentFile.relativePath.length > 0 &&
            typeof shell?.clipboard?.write === "function"
        ) {
            const copiedFileName = currentFile.fileName;
            await shell.clipboard.write({
                dataByType: {
                    "stratomicon/vault-files": {
                        entries: [
                            {
                                isDir: false,
                                mimeType: currentFile.mimeType || null,
                                relativePath: currentFile.relativePath,
                            },
                        ],
                    },
                    "text/plain": currentFile.relativePath,
                },
                effect: "copy",
                types: ["stratomicon/vault-files", "text/plain"],
            });
            if (isStaleCopy()) {
                return false;
            }
            shell?.notify?.(`Copied ${copiedFileName} to clipboard.`, "info");
            return true;
        }
        if (lastCopyDiagnostics !== null) {
            shell?.notify?.(lastCopyDiagnostics.userMessage, "warn");
        }
        return false;
    };

    const navigateSiblingByOffset = (offset) => {
        if (annotatorController !== null && annotatorController.isDirty()) {
            const capturedSourceKey = getCurrentSourceKey();
            void confirmDiscardAnnotationsIfDirty().then((confirmed) => {
                if (!confirmed || disposed || getCurrentSourceKey() !== capturedSourceKey) {
                    return;
                }
                exitAnnotateMode();
                siblingNav.navigate(offset);
            });
            return;
        }
        if (annotatorController !== null) {
            exitAnnotateMode();
        }
        siblingNav.navigate(offset);
    };

    const fileDeleter = createVaultMediaDeleter({
        fallbackErrorMessage: "Could not delete this image.",
        files: options.files ?? null,
        getConfirmBodySuffix: () =>
            annotatorController !== null && annotatorController.isDirty()
                ? "Unsaved annotations will be discarded."
                : "",
        getCurrentFile: () => currentFile,
        isDisposed: () => disposed,
        log,
        mediaKind: "image",
        onAfterDelete: () => {
            exitAnnotateMode();
        },
        onFileDeleted: options.onFileDeleted ?? null,
        overlayService,
        setStatusError,
        shell,
        signal: options.signal ?? null,
    });

    const openMoreMenu = () => {
        metaBarController.closeOverlay();
        if (activePopover !== null) {
            closeActivePopover();
            return;
        }
        dom.moreButton.setAttribute("aria-expanded", "true");
        presentationOverlay.revealOverlay();
        activePopover = openAnchoredMenuPopover({
            anchor: dom.moreButton,
            ariaLabel: "More image controls",
            documentObject,
            mount: (popoverContainer, close) => {
                const isAnnotating = annotatorController !== null;
                const isSystemFile = currentFile.sourceKind === "system";
                const modeItems = buildPresentationMenuItems({
                    currentMode: presentationOverlay.getMode(),
                    hasWindowShell: presentationOverlay.hasWindowShell(),
                    onSelectMode: (mode) => {
                        void presentationOverlay.setMode(mode);
                    },
                });
                buildOverflowMenu(
                    documentObject,
                    popoverContainer,
                    close,
                    [
                        {
                            action: "fit-width",
                            active: state.fitMode === "width",
                            icon: "cover",
                            label: "Fit width",
                            onSelect: () => {
                                userOverrides.fitMode = true;
                                state.fitMode = "width";
                                applyImagePresentation();
                            },
                        },
                        {
                            action: "rotate-ccw",
                            disabled: isAnnotating,
                            icon: "rotate-ccw",
                            label: "Rotate left 90°",
                            onSelect: () => {
                                if (!isAnnotating) {
                                    state.rotationDegrees = normalizeRotationDegrees(
                                        state.rotationDegrees - 90
                                    );
                                    applyImagePresentation();
                                }
                            },
                            shortcut: "Shift+R",
                        },
                        {
                            action: "flip-h",
                            active: state.flipHorizontal,
                            disabled: isAnnotating,
                            icon: "flip-h",
                            label: "Flip horizontal",
                            onSelect: () => {
                                if (!isAnnotating) {
                                    state.flipHorizontal = !state.flipHorizontal;
                                    applyImagePresentation();
                                }
                            },
                            shortcut: "H",
                        },
                        {
                            action: "flip-v",
                            active: state.flipVertical,
                            disabled: isAnnotating,
                            icon: "flip-v",
                            label: "Flip vertical",
                            onSelect: () => {
                                if (!isAnnotating) {
                                    state.flipVertical = !state.flipVertical;
                                    applyImagePresentation();
                                }
                            },
                            shortcut: "V",
                        },
                        { divider: true },
                        {
                            action: "pixelated",
                            active: state.pixelated,
                            icon: "pixelated",
                            label: "Pixelated zoom",
                            onSelect: () => {
                                userOverrides.pixelated = true;
                                state.pixelated = !state.pixelated;
                                applyImagePresentation();
                            },
                            shortcut: "P",
                        },
                        {
                            action: "backdrop",
                            active: state.backdrop !== "theme",
                            icon: "backdrop",
                            label: `Backdrop: ${BACKDROP_LABELS[state.backdrop] ?? "Theme"}`,
                            onSelect: () => {
                                userOverrides.backdrop = true;
                                state.backdrop = nextBackdropMode(state.backdrop);
                                applyImagePresentation();
                            },
                            shortcut: "B",
                        },
                        { divider: true },
                        ...modeItems,
                        { divider: true, hidden: isSystemFile },
                        {
                            action: "open-external",
                            disabled: isSystemFile,
                            hidden: isSystemFile,
                            icon: "external",
                            label: "Open externally",
                            onSelect: () => {
                                void openVaultMediaExternally({
                                    fallbackErrorMessage: "Could not open this image externally.",
                                    getCurrentFile: () => currentFile,
                                    isDisposed: () => disposed,
                                    setStatusError,
                                    shell,
                                    transport: options.transport,
                                });
                            },
                        },
                        {
                            action: "reveal",
                            disabled: isSystemFile,
                            hidden: isSystemFile,
                            icon: "folder",
                            label: "Reveal in explorer",
                            onSelect: () => {
                                void revealVaultMediaInExplorer({
                                    fallbackErrorMessage:
                                        "Could not reveal this image in explorer.",
                                    getCurrentFile: () => currentFile,
                                    isDisposed: () => disposed,
                                    shell,
                                    transport: options.transport,
                                });
                            },
                        },
                        ...buildDeleteFileMenuItems({
                            canDelete: fileDeleter.canDelete(),
                            disabled: fileDeleter.isDeleting(),
                            onDelete: () => {
                                void fileDeleter.deleteCurrentFile();
                            },
                        }),
                    ],
                    ui
                );
            },
            onClose: () => {
                activePopover = null;
                dom.moreButton.setAttribute("aria-expanded", "false");
                presentationOverlay.scheduleAutoHide();
            },
            overlayService,
            placement: "bottom",
        });
    };

    const cancelActivePan = bindImageInteractions({
        allowPlainWheel: options.loaderScope === "workspace",
        canPanStage,
        computeEffectiveScalePercent,
        copyCurrentImage,
        disposers,
        dom,
        isAnnotating: () => annotatorController !== null,
        isInteractionBlocked: options.isInteractionBlocked ?? null,
        navigateSiblingByOffset,
        onOpenInWindow: options.onOpenInWindow
            ? () => options.onOpenInWindow?.(currentFile.relativePath)
            : null,
        openMoreMenu,
        resetView,
        rotateBy: (deltaDegrees) => {
            if (annotatorController !== null) {
                return;
            }
            state.rotationDegrees = normalizeRotationDegrees(state.rotationDegrees + deltaDegrees);
            applyImagePresentation();
        },
        setFitMode: (mode) => {
            userOverrides.fitMode = true;
            state.fitMode = mode;
            if (mode === "actual") {
                state.zoomPercent = 100;
            }
            applyImagePresentation();
        },
        setManualZoom,
        state,
        stepZoom,
        toggleAnnotate: () => {
            void toggleAnnotateMode();
        },
        toggleBackdrop: () => {
            userOverrides.backdrop = true;
            state.backdrop = nextBackdropMode(state.backdrop);
            applyImagePresentation();
        },
        toggleFlipHorizontal: () => {
            if (annotatorController !== null) {
                return;
            }
            state.flipHorizontal = !state.flipHorizontal;
            applyImagePresentation();
        },
        toggleFlipVertical: () => {
            if (annotatorController !== null) {
                return;
            }
            state.flipVertical = !state.flipVertical;
            applyImagePresentation();
        },
        toggleFullscreen: () => presentationOverlay.toggleFullscreen(),
        toggleInfo: () => {
            state.showMeta = !state.showMeta;
            updateMetadataBar();
            applyImagePresentation();
            options.onShowMetaChange?.(state.showMeta);
        },
        togglePixelated: () => {
            userOverrides.pixelated = true;
            state.pixelated = !state.pixelated;
            applyImagePresentation();
        },
    });

    const loadFile = (nextFile, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        exitAnnotateMode();
        pendingEditMode = Boolean(loadOptions?.initialEditMode);
        closeActivePopover();
        cancelActivePan();
        siblingNav.resetPending();
        currentFile = normalizeMediaFileDescriptor(nextFile);
        state.naturalWidth = 0;
        state.naturalHeight = 0;
        state.rotationDegrees = 0;
        state.flipHorizontal = false;
        state.flipVertical = false;
        userOverrides.fitMode = false;
        state.fitMode = prefs.defaultFitMode;
        state.zoomPercent = DEFAULT_ZOOM_PERCENT;
        dom.image.alt = currentFile.fileName;
        statusBannerController.reset();
        setStatusError("");
        siblingNav.updateControls();
        updateMetadataBar();
        applyImagePresentation();
        if (currentFile.sourceKind === "system") {
            loader.load(
                {
                    displayPath: currentFile.displayPath,
                    fileName: currentFile.fileName,
                    fileUrl: currentFile.fileUrl,
                    kind: "system",
                    mimeType: currentFile.mimeType,
                    probeMedia: currentFile.probeMedia,
                    readBase64: currentFile.readBase64,
                },
                loadOptions
            );
        } else {
            loader.load(currentFile.relativePath, loadOptions);
        }
    };

    /** @type {number | null} */
    let resizeRafId = null;
    const cancelScheduledResize = () => {
        if (resizeRafId !== null) {
            const pendingId = resizeRafId;
            resizeRafId = null;
            if (typeof globalObject?.cancelAnimationFrame === "function") {
                globalObject.cancelAnimationFrame(pendingId);
            }
        }
    };
    const ResizeObserverCtor = /** @type {typeof ResizeObserver | undefined} */ (
        globalObject?.ResizeObserver ?? globalThis.ResizeObserver
    );
    if (typeof ResizeObserverCtor === "function") {
        const applyResizedPresentation = () => {
            resizeRafId = null;
            if (
                !disposed &&
                (state.fitMode === "fit" || state.fitMode === "width") &&
                state.naturalWidth > 0 &&
                state.naturalHeight > 0
            ) {
                applyImagePresentation();
            }
        };
        const stageResizeObserver = new ResizeObserverCtor(() => {
            if (disposed) {
                return;
            }
            if (typeof globalObject?.requestAnimationFrame === "function") {
                if (resizeRafId === null) {
                    resizeRafId = globalObject.requestAnimationFrame(applyResizedPresentation);
                }
                return;
            }
            applyResizedPresentation();
        });
        stageResizeObserver.observe(dom.stage);
        disposers.push(() => {
            cancelScheduledResize();
            stageResizeObserver.disconnect();
        });
    }

    loadFile(currentFile, { initialEditMode: Boolean(options.initialEditMode) });

    return {
        applyPreferences(nextPreferences) {
            const normalized = normalizeMediaPreferences(nextPreferences);
            prefs.defaultBackdrop = normalized.defaultBackdrop;
            prefs.defaultFitMode = normalized.defaultFitMode;
            prefs.imageShowMetadata = normalized.imageShowMetadata;
            prefs.pixelatedRendering = normalized.pixelatedRendering;
            if (!userOverrides.backdrop) {
                state.backdrop = prefs.defaultBackdrop;
            }
            if (!userOverrides.fitMode) {
                state.fitMode = prefs.defaultFitMode;
                if (state.fitMode === "actual") {
                    state.zoomPercent = DEFAULT_ZOOM_PERCENT;
                }
            }
            if (!userOverrides.pixelated) {
                state.pixelated = prefs.pixelatedRendering;
            }
            if (!disposed) {
                applyImagePresentation();
            }
        },
        canNavigateOffset: (offset) => siblingNav.canNavigateOffset(offset),
        confirmDiscardAnnotationsIfDirty,
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            cancelScheduledResize();
            exitAnnotateMode();
            releaseAnnotatorScratchCanvas(documentObject);
            closeActivePopover();
            cancelActivePan();
            for (const dispose of disposers) {
                dispose();
            }
            disposers.length = 0;
            loader.dispose();
        },
        elements: dom,
        enterAnnotateMode,
        exitAnnotateMode,
        getAnnotatorController: () => annotatorController,
        getCurrentRelativePath: () => currentFile.relativePath,
        getCurrentSourceKey,
        getPresentationMode: () => presentationOverlay.getMode(),
        getState: () => ({ ...state }),
        handleSystemSiblingBoundary: (offset) => siblingNav.handleSystemBoundary(offset),
        isAnnotating: () => annotatorController !== null,
        loadFile,
        navigateSiblingByOffset,
        openMoreMenu,
        reload(cacheBustToken = Date.now()) {
            if (annotatorController !== null && annotatorController.isDirty()) {
                return;
            }
            const preserveEditMode = annotatorController !== null || pendingEditMode;
            loadFile(currentFile, { cacheBustToken, initialEditMode: preserveEditMode });
        },
        restoreIfTrimmed() {
            loader.restoreIfTrimmed();
        },
        setPresentationMode: (mode) => presentationOverlay.setMode(mode),
        setShowMeta(visible) {
            const nextShowMeta = Boolean(visible);
            if (state.showMeta === nextShowMeta) {
                return;
            }
            state.showMeta = nextShowMeta;
            if (!disposed) {
                updateMetadataBar();
                applyImagePresentation();
            }
        },
        setSiblings(nextSiblings) {
            siblings = Array.isArray(nextSiblings) ? nextSiblings : [];
            siblingNav.updateControls();
        },
        trimMemory() {
            cancelScheduledResize();
            releaseAnnotatorScratchCanvas(documentObject);
            loader.trimMemory();
        },
    };
}

/**
 * Binds toolbar buttons, cursor-anchored wheel/double-click/pinch zoom, drag-to-pan, and
 * image keyboard shortcuts.
 * @param {Record<string, any>} config Bound callbacks and DOM handles.
 * @returns {() => void}
 */
function bindImageInteractions(config) {
    const { disposers, dom, state } = config;
    const on = (target, type, handler, listenerOptions = undefined) => {
        target.addEventListener(type, handler, listenerOptions);
        disposers.push(() => target.removeEventListener(type, handler, listenerOptions));
    };

    on(dom.prevButton, "click", () => config.navigateSiblingByOffset(-1));
    on(dom.nextButton, "click", () => config.navigateSiblingByOffset(1));
    on(dom.zoomOutButton, "click", () => config.stepZoom(-1));
    on(dom.zoomInButton, "click", () => config.stepZoom(1));
    on(dom.fitButton, "click", () => config.setFitMode("fit"));
    on(dom.actualButton, "click", () => config.setManualZoom(100));
    on(dom.rotateCwButton, "click", () => config.rotateBy(90));
    on(dom.resetButton, "click", () => config.resetView());
    on(dom.annotateButton, "click", () => config.toggleAnnotate());
    on(dom.copyImageButton, "click", () => {
        void config.copyCurrentImage();
    });
    on(dom.infoButton, "click", () => config.toggleInfo());
    on(dom.moreButton, "click", () => config.openMoreMenu());
    if (dom.openInWindowButton && typeof config.onOpenInWindow === "function") {
        on(dom.openInWindowButton, "click", () => config.onOpenInWindow());
    }

    on(dom.image, "dblclick", (event) => {
        if (config.isAnnotating?.() === true) {
            return;
        }
        const mouseEvent = /** @type {MouseEvent} */ (event);
        if (state.fitMode === "fit" || state.fitMode === "width") {
            const rect =
                typeof dom.stage.getBoundingClientRect === "function"
                    ? dom.stage.getBoundingClientRect()
                    : { left: 0, top: 0 };
            const anchorPoint = {
                offsetX: Math.max(0, (mouseEvent.clientX ?? 0) - rect.left),
                offsetY: Math.max(0, (mouseEvent.clientY ?? 0) - rect.top),
            };
            const effectiveScale = config.computeEffectiveScalePercent();
            config.setManualZoom(effectiveScale >= 95 && effectiveScale <= 105 ? 200 : 100, anchorPoint);
        } else {
            config.setFitMode("fit");
        }
    });

    bindStageWheelZoom({
        allowPlainWheel: Boolean(config.allowPlainWheel),
        disposers,
        onStepZoom: (direction, anchorPoint) => config.stepZoom(direction, anchorPoint),
        stage: dom.stage,
    });

    const releasePanState = bindStagePanAndPinch({
        canPan: config.canPanStage,
        disposers,
        enablePinch: true,
        getEffectiveScalePercent: config.computeEffectiveScalePercent,
        isBlocked: () => config.isAnnotating?.() === true,
        onSetManualZoom: config.setManualZoom,
        stage: dom.stage,
    });

    on(dom.shell, "keydown", (event) => {
        const keyboardEvent = /** @type {KeyboardEvent} */ (event);
        if (
            keyboardEvent.defaultPrevented ||
            isEditableEventTarget(keyboardEvent.target) ||
            config.isInteractionBlocked?.() === true
        ) {
            return;
        }
        const key = keyboardEvent.key;
        if ((keyboardEvent.ctrlKey || keyboardEvent.metaKey) && !keyboardEvent.altKey) {
            if (key === "c" || key === "C") {
                keyboardEvent.preventDefault();
                void config.copyCurrentImage();
            }
            return;
        }
        if (keyboardEvent.altKey) {
            return;
        }
        if (config.isAnnotating?.() === true) {
            if (key === "+" || key === "=") {
                keyboardEvent.preventDefault();
                config.stepZoom(1);
            } else if (key === "-") {
                keyboardEvent.preventDefault();
                config.stepZoom(-1);
            } else if (key === "0") {
                keyboardEvent.preventDefault();
                config.setFitMode("fit");
            }
            return;
        }
        const isPannable = config.canPanStage();
        if (key === "+" || key === "=") {
            keyboardEvent.preventDefault();
            config.stepZoom(1);
        } else if (key === "-") {
            keyboardEvent.preventDefault();
            config.stepZoom(-1);
        } else if (key === "0") {
            keyboardEvent.preventDefault();
            config.setFitMode("fit");
        } else if (key === "1") {
            keyboardEvent.preventDefault();
            config.setManualZoom(100);
        } else if (key === "a" || key === "A") {
            keyboardEvent.preventDefault();
            config.toggleAnnotate();
        } else if (key === "r" || key === "R") {
            keyboardEvent.preventDefault();
            config.rotateBy(keyboardEvent.shiftKey ? -90 : 90);
        } else if (key === "h" || key === "H") {
            keyboardEvent.preventDefault();
            config.toggleFlipHorizontal();
        } else if (key === "v" || key === "V") {
            keyboardEvent.preventDefault();
            config.toggleFlipVertical();
        } else if (key === "b" || key === "B") {
            keyboardEvent.preventDefault();
            config.toggleBackdrop();
        } else if (key === "p" || key === "P") {
            keyboardEvent.preventDefault();
            config.togglePixelated();
        } else if (key === "f" || key === "F") {
            keyboardEvent.preventDefault();
            void config.toggleFullscreen();
        } else if (key === "i" || key === "I") {
            keyboardEvent.preventDefault();
            config.toggleInfo();
        } else if (key === "ArrowLeft") {
            keyboardEvent.preventDefault();
            if (isPannable && !keyboardEvent.shiftKey) {
                dom.stage.scrollLeft = Math.max(0, dom.stage.scrollLeft - ARROW_PAN_STEP_PX);
            } else {
                config.navigateSiblingByOffset(-1);
            }
        } else if (key === "ArrowRight") {
            keyboardEvent.preventDefault();
            if (isPannable && !keyboardEvent.shiftKey) {
                dom.stage.scrollLeft = dom.stage.scrollLeft + ARROW_PAN_STEP_PX;
            } else {
                config.navigateSiblingByOffset(1);
            }
        } else if (key === "ArrowUp" && isPannable) {
            keyboardEvent.preventDefault();
            dom.stage.scrollTop = Math.max(0, dom.stage.scrollTop - ARROW_PAN_STEP_PX);
        } else if (key === "ArrowDown" && isPannable) {
            keyboardEvent.preventDefault();
            dom.stage.scrollTop = dom.stage.scrollTop + ARROW_PAN_STEP_PX;
        }
    });

    return releasePanState;
}

/**
 * Builds the compact icon-first safe-DOM structure for the image viewport shell, toolbar, stage, and metadata bar.
 * @param {Document} documentObject DOM factory.
 * @param {{ hasOpenInWindow: boolean, ui?: Readonly<StratomiconUiApi> | null }} options Builder flags.
 */
function buildImageViewportDom(documentObject, options) {
    const ui = options.ui ?? null;
    const shell = documentObject.createElement("div");
    shell.className = "media-viewer-shell image-viewer-shell";
    shell.tabIndex = 0;

    const { navGroup, nextButton, prevButton, siblingReadout } = buildSiblingNavGroup(
        documentObject,
        ui,
        {
            nextLabel: "Next image (Right arrow)",
            prevLabel: "Previous image (Left arrow)",
        }
    );

    const centerGroup = documentObject.createElement("div");
    centerGroup.className = "media-viewer-toolbar-group";
    const zoomOutButton = makeMediaIconButton(documentObject, ui, {
        action: "zoom-out",
        ariaLabel: "Zoom out (-)",
        icon: "zoom-out",
    });
    const zoomReadout = documentObject.createElement("span");
    zoomReadout.className = "media-viewer-zoom-readout skit-tabular";
    zoomReadout.textContent = "Fit";
    const zoomInButton = makeMediaIconButton(documentObject, ui, {
        action: "zoom-in",
        ariaLabel: "Zoom in (+)",
        icon: "zoom-in",
    });
    const fitButton = makeMediaCompactButton(documentObject, ui, {
        action: "fit",
        label: "Fit",
        pressed: true,
        title: "Fit to window (0)",
    });
    const actualButton = makeMediaCompactButton(documentObject, ui, {
        action: "actual",
        label: "100%",
        pressed: false,
        title: "Actual size (1)",
    });
    const rotateCwButton = makeMediaIconButton(documentObject, ui, {
        action: "rotate-cw",
        ariaLabel: "Rotate right (R)",
        icon: "rotate-cw",
    });
    const resetButton = makeMediaIconButton(documentObject, ui, {
        action: "reset",
        ariaLabel: "Reset zoom and orientation",
        icon: "reset",
    });
    centerGroup.append(
        zoomOutButton,
        zoomReadout,
        zoomInButton,
        fitButton,
        actualButton,
        rotateCwButton,
        resetButton
    );

    const rightControls = [];
    const annotateButton = makeMediaIconButton(documentObject, ui, {
        action: "annotate",
        ariaLabel: "Annotate image (A)",
        icon: "annotate",
        pressed: false,
    });
    const copyImageButton = makeMediaIconButton(documentObject, ui, {
        action: "copy-image",
        ariaLabel: "Copy image (Ctrl+C)",
        icon: "copy",
    });
    const paneFullButton = makeMediaIconButton(documentObject, ui, {
        action: "pane-full",
        ariaLabel: "Window full overlay (Alt+F)",
        icon: "pane-full",
        pressed: false,
    });
    paneFullButton.hidden = true;
    const fullscreenButton = makeMediaIconButton(documentObject, ui, {
        action: "fullscreen",
        ariaLabel: "Fullscreen (F)",
        icon: "fullscreen",
        pressed: false,
    });
    fullscreenButton.setAttribute("data-icon-name", "fullscreen");
    const infoButton = makeMediaIconButton(documentObject, ui, {
        action: "info",
        ariaLabel: "Toggle metadata bar (I)",
        icon: "info",
        pressed: true,
    });
    rightControls.push(annotateButton, copyImageButton, paneFullButton, fullscreenButton, infoButton);

    let openInWindowButton = null;
    if (options.hasOpenInWindow) {
        openInWindowButton = makeMediaIconButton(documentObject, ui, {
            action: "open-in-window",
            ariaLabel: "Open in Media viewer window",
            icon: "external",
        });
        rightControls.push(openInWindowButton);
    }

    const moreButton = makeMediaIconButton(documentObject, ui, {
        action: "more",
        ariaLabel: "More image controls",
        icon: "more",
    });
    moreButton.setAttribute("aria-haspopup", "menu");
    moreButton.setAttribute("aria-expanded", "false");
    rightControls.push(moreButton);

    const toolbar =
        typeof ui?.components?.createToolbar === "function"
            ? ui.components.createToolbar(documentObject, {
                  attrs: { "aria-label": "Image viewer controls" },
                  center: centerGroup,
                  className: "media-viewer-toolbar",
                  compact: true,
                  left: navGroup,
                  right: rightControls,
              })
            : createMediaFallbackToolbar(documentObject, {
                  ariaLabel: "Image viewer controls",
                  center: centerGroup,
                  className: "media-viewer-toolbar",
                  left: navGroup,
                  right: rightControls,
              });

    const annotatorToolbarHost = documentObject.createElement("div");
    annotatorToolbarHost.className = "media-annotator-toolbar-host";
    annotatorToolbarHost.hidden = true;

    const statusBanner = documentObject.createElement("div");
    statusBanner.className = "media-viewer-status";
    statusBanner.setAttribute("role", "alert");
    statusBanner.hidden = true;

    const stage = documentObject.createElement("div");
    stage.className = "media-viewer-stage";
    stage.setAttribute("data-backdrop", "theme");
    stage.setAttribute("data-checkerboard", "false");
    stage.setAttribute("data-fit-mode", "fit");
    stage.setAttribute("data-pannable", "false");
    stage.setAttribute("data-zoomed", "false");

    const canvas = documentObject.createElement("div");
    canvas.className = "media-viewer-canvas";

    const image = documentObject.createElement("img");
    image.className = "media-viewer-img media-viewer-img-fit";
    image.crossOrigin = "anonymous";
    image.draggable = false;
    canvas.appendChild(image);
    stage.appendChild(canvas);

    const metaBar = documentObject.createElement("div");
    metaBar.className = "media-viewer-meta-bar media-viewer-meta";

    shell.append(toolbar, annotatorToolbarHost, statusBanner, stage, metaBar);

    return {
        actualButton,
        annotateButton,
        annotatorToolbarHost,
        canvas,
        copyImageButton,
        fitButton,
        fullscreenButton,
        image,
        infoButton,
        metaBar,
        moreButton,
        navGroup,
        nextButton,
        openInWindowButton,
        paneFullButton,
        prevButton,
        resetButton,
        rotateCwButton,
        shell,
        siblingReadout,
        stage,
        statusBanner,
        toolbar,
        zoomInButton,
        zoomOutButton,
        zoomReadout,
    };
}
