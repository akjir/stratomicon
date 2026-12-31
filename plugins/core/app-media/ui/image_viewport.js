// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable interactive image viewport shared by the multi-window `app-media:viewer` Tile Window
 * and the embedded `<stratomicon-media-viewer>` `file_handler` fallback custom element.
 *
 * Provides a compact icon-first top utility toolbar (`createToolbar({ compact: true })`,
 * `createIconButton`, `More` overflow popover), zoom (`10%` to `1600%`, fit, fit width, `100%`,
 * cursor-anchored `Ctrl/Meta+Wheel`, cursor-anchored double-click zoom, two-finger touch pinch),
 * drag-to-pan and arrow-key panning while zoomed (`Shift+Arrow` for siblings), Copy Image
 * (`Ctrl+C`), Fullscreen (`F`), rotation, flip H/V, four contrast backdrops, pixelated toggle,
 * metadata readout, and safe `<img>` loading with `trimPluginMemory`.
 */

import { createImageAnnotatorController } from "./image_annotator_controller.js";
import { buildImageExportErrorDiagnostics } from "./image_export_diagnostics.js";
import { createManagedImageLoader } from "./image_source_loader.js";
import { createMediaIcon } from "./media_icons.js";
import {
    DEFAULT_ZOOM_PERCENT,
    buildTransformCss,
    decodeBase64ToBytes,
    encodeUint8ArrayToBase64,
    extractFileName,
    extractLowercaseExtension,
    formatByteSize,
    formatDimensionsSummary,
    getMediaFormatBadge,
    isEditableEventTarget,
    nextBackdropMode,
    normalizeMediaPreferences,
    normalizeRotationDegrees,
    normalizeZoomPercent,
    resolveSiblingNavigation,
    stepZoomPercent,
} from "./media_model.js";
import { openAnchoredMenuPopover } from "./video_hud.js";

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
 *   file: {
 *     canNavigateSiblings?: boolean,
 *     displayPath?: string,
 *     fileName?: string,
 *     fileUrl?: string | null,
 *     grantToken?: string | null,
 *     mimeType?: string,
 *     readBase64?: (() => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
 *     relativePath: string,
 *     siblingCount?: number,
 *     siblingIndex?: number,
 *     sizeBytes?: number,
 *     sourceKind?: "vault" | "system",
 *   },
 *   files?: Readonly<PluginFilesApi> | null,
 *   getExistingVaultPaths?: (() => Iterable<string>) | null,
 *   globalObject?: StratomiconGlobalObject,
 *   initialEditMode?: boolean,
 *   isInteractionBlocked?: (() => boolean) | null,
 *   loaderScope?: "lazy" | "workspace",
 *   log?: Readonly<PluginLogApi> | null,
 *   onAnnotatedCopySaved?: ((createdRelativePath: string) => void) | null,
 *   onDimensionsLoaded?: ((metrics: { naturalHeight: number, naturalWidth: number, relativePath: string }) => void) | null,
 *   onDirtyChange?: ((dirty: boolean) => void) | null,
 *   onNavigateSibling?: ((nextRelativePath: string) => void) | null,
 *   onNavigateSystemSibling?: ((offset: -1 | 1) => Promise<void> | void) | null,
 *   onOpenInWindow?: ((relativePath: string) => void) | null,
 *   preferences?: Partial<import("./media_model.js").MediaPreferences> | null,
 *   shell?: Partial<ShellPluginApi> | null,
 *   siblings?: Array<VaultFileEntry>,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Viewport configuration.
 */
export function createImageViewportController(options) {
    const documentObject = options.documentObject ?? options.container.ownerDocument;
    const globalObject = options.globalObject ?? globalThis;
    const ui = options.ui ?? null;
    const log = options.log ?? null;
    const shell = options.shell ?? null;
    const prefs = normalizeMediaPreferences(options.preferences);

    /** @type {Array<() => void>} */
    const disposers = [];
    let currentFile = normalizeFileDescriptor(options.file);
    let siblings = Array.isArray(options.siblings) ? options.siblings : [];
    let disposed = false;
    let systemNavigationPending = false;
    let systemNavigationToken = 0;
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
        rotationDegrees: 0,
        showMeta: true,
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

    const setStatusError = (message) => {
        if (typeof message === "string" && message.length > 0) {
            dom.statusBanner.textContent = message;
            dom.statusBanner.hidden = false;
        } else {
            dom.statusBanner.textContent = "";
            dom.statusBanner.hidden = true;
        }
    };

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
        scope: options.loaderScope ?? "lazy",
        signal: options.signal ?? null,
        transport: options.transport,
    });

    const updateMetadataBar = () => {
        dom.metaBar.hidden = !state.showMeta;
        const parts = [];
        const dims = formatDimensionsSummary(state.naturalWidth, state.naturalHeight);
        if (dims.length > 0) {
            parts.push(dims);
        }
        parts.push(getMediaFormatBadge(currentFile.fileName || currentFile.displayPath));
        if (typeof currentFile.sizeBytes === "number" && currentFile.sizeBytes >= 0) {
            parts.push(formatByteSize(currentFile.sizeBytes));
        }
        parts.push(currentFile.displayPath);
        dom.metaBar.textContent = parts.join(" · ");
    };

    const updateSiblingControls = () => {
        if (currentFile.sourceKind === "system") {
            const totalCount = currentFile.siblingCount;
            const currentIndex = currentFile.siblingIndex;
            const showNav =
                typeof options.onNavigateSystemSibling === "function" &&
                currentFile.canNavigateSiblings &&
                totalCount > 1 &&
                currentIndex >= 0 &&
                currentIndex < totalCount;
            dom.navGroup.hidden = !showNav;
            dom.prevButton.disabled = !showNav || systemNavigationPending || currentIndex <= 0;
            dom.nextButton.disabled =
                !showNav || systemNavigationPending || currentIndex + 1 >= totalCount;
            dom.siblingReadout.textContent = showNav ? `${currentIndex + 1} / ${totalCount}` : "";
            return;
        }
        const nav = resolveSiblingNavigation(siblings, currentFile.relativePath);
        const showNav =
            typeof options.onNavigateSibling === "function" &&
            nav.totalCount > 1 &&
            nav.currentIndex >= 0;
        dom.navGroup.hidden = !showNav;
        dom.prevButton.disabled = nav.previousPath === null;
        dom.nextButton.disabled = nav.nextPath === null;
        dom.siblingReadout.textContent =
            nav.currentIndex >= 0 ? `${nav.currentIndex + 1} / ${nav.totalCount}` : "";
    };

    const computeStageAvailableBox = () => {
        const clientWidth = Number(dom.stage.clientWidth ?? 0);
        const clientHeight = Number(dom.stage.clientHeight ?? 0);
        return {
            height: Math.max(0, clientHeight - 32),
            width: Math.max(0, clientWidth - 32),
        };
    };

    const computeEffectiveScalePercent = () => {
        if (state.fitMode === "actual" || state.fitMode === "custom") {
            return state.zoomPercent;
        }
        if (state.naturalWidth <= 0 || state.naturalHeight <= 0) {
            return DEFAULT_ZOOM_PERCENT;
        }
        const swapped = state.rotationDegrees === 90 || state.rotationDegrees === 270;
        const visualW = swapped ? state.naturalHeight : state.naturalWidth;
        const visualH = swapped ? state.naturalWidth : state.naturalHeight;
        const box = computeStageAvailableBox();
        if (box.width <= 0) {
            return DEFAULT_ZOOM_PERCENT;
        }
        if (state.fitMode === "width") {
            return normalizeZoomPercent((box.width / visualW) * 100);
        }
        if (box.height <= 0) {
            return normalizeZoomPercent(Math.min(1, box.width / visualW) * 100);
        }
        return normalizeZoomPercent(Math.min(1, box.width / visualW, box.height / visualH) * 100);
    };

    const computeTargetDisplayBox = (scalePercent) => {
        if (state.naturalWidth <= 0 || state.naturalHeight <= 0) {
            return null;
        }
        const swapped = state.rotationDegrees === 90 || state.rotationDegrees === 270;
        const imageWidth = Math.max(1, Math.round((state.naturalWidth * scalePercent) / 100));
        const imageHeight = Math.max(1, Math.round((state.naturalHeight * scalePercent) / 100));
        return {
            canvasHeight: swapped ? imageWidth : imageHeight,
            canvasWidth: swapped ? imageHeight : imageWidth,
            imageHeight,
            imageWidth,
        };
    };

    const applyImagePresentation = () => {
        const isFit = state.fitMode === "fit";
        const isFitWidth = state.fitMode === "width";
        const isManualZoom = !isFit && !isFitWidth;
        const swapped = state.rotationDegrees === 90 || state.rotationDegrees === 270;
        const transformCss = buildTransformCss(state);

        dom.image.classList?.toggle("media-viewer-img-fit", isFit && !swapped);
        dom.image.classList?.toggle("media-viewer-img-fit-width", isFitWidth && !swapped);
        dom.image.classList?.toggle("media-viewer-img-pixelated", state.pixelated);
        dom.image.style.transform = transformCss;

        if (isManualZoom) {
            const box = computeTargetDisplayBox(state.zoomPercent);
            if (box !== null) {
                dom.canvas.style.width = `${box.canvasWidth}px`;
                dom.canvas.style.height = `${box.canvasHeight}px`;
                dom.image.style.width = `${box.imageWidth}px`;
                dom.image.style.height = `${box.imageHeight}px`;
            } else {
                dom.canvas.style.width = "";
                dom.canvas.style.height = "";
                dom.image.style.width = `${state.zoomPercent}%`;
                dom.image.style.height = "auto";
            }
        } else if (swapped && state.naturalWidth > 0 && state.naturalHeight > 0) {
            const box = computeTargetDisplayBox(computeEffectiveScalePercent());
            if (box !== null) {
                dom.canvas.style.width = `${box.canvasWidth}px`;
                dom.canvas.style.height = `${box.canvasHeight}px`;
                dom.image.style.width = `${box.imageWidth}px`;
                dom.image.style.height = `${box.imageHeight}px`;
            }
        } else {
            dom.canvas.style.width = "";
            dom.canvas.style.height = "";
            dom.image.style.width = "";
            dom.image.style.height = "";
        }

        dom.stage.setAttribute("data-backdrop", state.backdrop);
        dom.stage.setAttribute(
            "data-checkerboard",
            state.backdrop === "checkerboard" ? "true" : "false"
        );
        dom.stage.setAttribute("data-zoomed", isManualZoom ? "true" : "false");

        dom.zoomReadout.textContent = isFit
            ? "Fit"
            : isFitWidth
              ? "Width"
              : `${state.zoomPercent}%`;
        dom.fitButton.classList?.toggle("is-active", isFit);
        dom.fitButton.setAttribute("aria-pressed", isFit ? "true" : "false");
        const isActual = isManualZoom && state.zoomPercent === 100;
        dom.actualButton.classList?.toggle("is-active", isActual);
        dom.actualButton.setAttribute("aria-pressed", isActual ? "true" : "false");
        dom.infoButton.classList?.toggle("is-active", state.showMeta);
        dom.infoButton.setAttribute("aria-pressed", state.showMeta ? "true" : "false");
        dom.fullscreenButton.classList?.toggle("is-active", state.isFullscreen);
        dom.fullscreenButton.setAttribute("aria-pressed", state.isFullscreen ? "true" : "false");
        if (annotatorController !== null) {
            annotatorController.refreshLayout();
        }
    };

    const syncAnnotateButtonState = () => {
        const annotating = annotatorController !== null;
        dom.annotateButton.classList?.toggle("is-active", annotating);
        dom.annotateButton.setAttribute("aria-pressed", annotating ? "true" : "false");
        dom.rotateCwButton.disabled = annotating;
        dom.stage.setAttribute("data-annotating", annotating ? "true" : "false");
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
        const clamped = normalizeZoomPercent(nextPercent);
        const stage = dom.stage;
        const previousScale = computeEffectiveScalePercent();
        const previousBox = computeTargetDisplayBox(previousScale);
        const previousContentW = previousBox ? previousBox.canvasWidth + 32 : stage.scrollWidth || 1;
        const previousContentH = previousBox
            ? previousBox.canvasHeight + 32
            : stage.scrollHeight || 1;
        const ratioX =
            anchorPoint !== null && previousContentW > 0
                ? (stage.scrollLeft + anchorPoint.offsetX) / previousContentW
                : null;
        const ratioY =
            anchorPoint !== null && previousContentH > 0
                ? (stage.scrollTop + anchorPoint.offsetY) / previousContentH
                : null;

        userOverrides.fitMode = true;
        state.fitMode = clamped === 100 ? "actual" : "custom";
        state.zoomPercent = clamped;
        applyImagePresentation();

        if (ratioX !== null && ratioY !== null && anchorPoint !== null) {
            const nextBox = computeTargetDisplayBox(clamped);
            const nextContentW = nextBox ? nextBox.canvasWidth + 32 : stage.scrollWidth || 1;
            const nextContentH = nextBox ? nextBox.canvasHeight + 32 : stage.scrollHeight || 1;
            stage.scrollLeft = Math.max(0, Math.round(ratioX * nextContentW - anchorPoint.offsetX));
            stage.scrollTop = Math.max(0, Math.round(ratioY * nextContentH - anchorPoint.offsetY));
        }
    };

    const stepZoom = (direction, anchorPoint = null) => {
        const baseline = computeEffectiveScalePercent();
        setManualZoom(stepZoomPercent(baseline, direction), anchorPoint);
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

    const getCurrentSourceKey = () =>
        currentFile.sourceKind === "system"
            ? `system:${currentFile.grantToken ?? currentFile.displayPath}`
            : `vault:${currentFile.relativePath}`;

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
        if (width > 0 && height > 0 && (canWriteNativeImage || canWriteBrowserImage)) {
            /** @type {"canvas_export" | "clipboard_write"} */
            let copyStage = "canvas_export";
            try {
                /** @type {Blob | null} */
                let blob = null;
                /** @type {Uint8Array | null} */
                let pngBytes = null;
                const canvas = documentObject.createElement("canvas");
                try {
                    canvas.width = width;
                    canvas.height = height;
                    const canvasContext =
                        typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
                    if (canvasContext && typeof canvasContext.drawImage === "function") {
                        canvasContext.drawImage(dom.image, 0, 0, width, height);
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

    const toggleFullscreen = async () => {
        const docAny = /** @type {any} */ (documentObject);
        const shellAny = /** @type {any} */ (dom.shell);
        try {
            if (docAny.fullscreenElement === dom.shell) {
                if (typeof docAny.exitFullscreen === "function") {
                    await docAny.exitFullscreen();
                }
                state.isFullscreen = false;
            } else if (typeof shellAny.requestFullscreen === "function") {
                await shellAny.requestFullscreen();
                state.isFullscreen = true;
            }
            applyImagePresentation();
        } catch {
            // Fullscreen API unavailable or denied.
        }
    };

    const openCurrentExternally = async () => {
        if (currentFile.sourceKind === "system") {
            return;
        }
        const transport = options.transport;
        const relativePath = currentFile.relativePath;
        if (!relativePath) {
            return;
        }
        try {
            if (typeof transport?.openFileExternally === "function") {
                await transport.openFileExternally(relativePath);
            } else if (typeof transport?.call === "function") {
                await transport.call("open_file_externally", { relativePath });
            } else {
                setStatusError("Opening files externally is unavailable in this environment.");
                return;
            }
            if (!disposed && currentFile.relativePath === relativePath) {
                setStatusError("");
            }
        } catch (error) {
            if (disposed || currentFile.relativePath !== relativePath) {
                return;
            }
            setStatusError(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : "Could not open this image externally."
            );
        }
    };

    const revealCurrentInExplorer = async () => {
        if (currentFile.sourceKind === "system" || !currentFile.relativePath) {
            return;
        }
        try {
            if (typeof options.transport?.revealFileInExplorer === "function") {
                await options.transport.revealFileInExplorer(currentFile.relativePath);
            }
        } catch (error) {
            if (!disposed) {
                shell?.notify?.(
                    typeof error?.message === "string" && error.message.length > 0
                        ? error.message
                        : "Could not reveal this image in explorer.",
                    "warn"
                );
            }
        }
    };

    const performSiblingNavigation = (offset) => {
        if (currentFile.sourceKind === "system") {
            if (
                systemNavigationPending ||
                !currentFile.canNavigateSiblings ||
                typeof options.onNavigateSystemSibling !== "function"
            ) {
                return;
            }
            const normalizedOffset = offset < 0 ? -1 : 1;
            if (
                (normalizedOffset < 0 && currentFile.siblingIndex <= 0) ||
                (normalizedOffset > 0 && currentFile.siblingIndex + 1 >= currentFile.siblingCount)
            ) {
                return;
            }
            systemNavigationToken += 1;
            const activeNavigationToken = systemNavigationToken;
            systemNavigationPending = true;
            updateSiblingControls();
            void Promise.resolve(options.onNavigateSystemSibling(normalizedOffset)).finally(() => {
                if (!disposed && systemNavigationToken === activeNavigationToken) {
                    systemNavigationPending = false;
                    updateSiblingControls();
                }
            });
            return;
        }
        if (typeof options.onNavigateSibling !== "function") {
            return;
        }
        const nav = resolveSiblingNavigation(siblings, currentFile.relativePath);
        const targetPath = offset < 0 ? nav.previousPath : nav.nextPath;
        if (targetPath !== null) {
            options.onNavigateSibling(targetPath);
        }
    };

    const navigateSiblingByOffset = (offset) => {
        if (annotatorController !== null && annotatorController.isDirty()) {
            const capturedSourceKey = getCurrentSourceKey();
            void confirmDiscardAnnotationsIfDirty().then((confirmed) => {
                if (!confirmed || disposed || getCurrentSourceKey() !== capturedSourceKey) {
                    return;
                }
                exitAnnotateMode();
                performSiblingNavigation(offset);
            });
            return;
        }
        if (annotatorController !== null) {
            exitAnnotateMode();
        }
        performSiblingNavigation(offset);
    };

    const openMoreMenu = () => {
        if (activePopover !== null) {
            closeActivePopover();
            return;
        }
        dom.moreButton.setAttribute("aria-expanded", "true");
        activePopover = openAnchoredMenuPopover({
            anchor: dom.moreButton,
            ariaLabel: "More image controls",
            documentObject,
            mount: (popoverContainer, close) => {
                mountImageMoreMenu(documentObject, popoverContainer, close, {
                    actions: {
                        copyImage: () => {
                            void copyCurrentImage();
                        },
                        cycleBackdrop: () => {
                            userOverrides.backdrop = true;
                            state.backdrop = nextBackdropMode(state.backdrop);
                            applyImagePresentation();
                        },
                        fitWidth: () => {
                            userOverrides.fitMode = true;
                            state.fitMode = "width";
                            applyImagePresentation();
                        },
                        flipHorizontal: () => {
                            if (annotatorController !== null) {
                                return;
                            }
                            state.flipHorizontal = !state.flipHorizontal;
                            applyImagePresentation();
                        },
                        flipVertical: () => {
                            if (annotatorController !== null) {
                                return;
                            }
                            state.flipVertical = !state.flipVertical;
                            applyImagePresentation();
                        },
                        openExternal: () => {
                            void openCurrentExternally();
                        },
                        revealInExplorer: () => {
                            void revealCurrentInExplorer();
                        },
                        rotateCcw: () => {
                            if (annotatorController !== null) {
                                return;
                            }
                            state.rotationDegrees = normalizeRotationDegrees(
                                state.rotationDegrees - 90
                            );
                            applyImagePresentation();
                        },
                        togglePixelated: () => {
                            userOverrides.pixelated = true;
                            state.pixelated = !state.pixelated;
                            applyImagePresentation();
                        },
                    },
                    isAnnotating: annotatorController !== null,
                    isSystemFile: currentFile.sourceKind === "system",
                    state,
                    ui,
                });
            },
            onClose: () => {
                activePopover = null;
                dom.moreButton.setAttribute("aria-expanded", "false");
            },
            overlayService,
            placement: "bottom",
        });
    };

    const cancelActivePan = bindViewportInteractions({
        computeEffectiveScalePercent,
        copyCurrentImage,
        disposers,
        documentObject,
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
        toggleFullscreen,
        toggleInfo: () => {
            state.showMeta = !state.showMeta;
            updateMetadataBar();
            applyImagePresentation();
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
        systemNavigationToken += 1;
        systemNavigationPending = false;
        currentFile = normalizeFileDescriptor(nextFile);
        state.naturalWidth = 0;
        state.naturalHeight = 0;
        state.rotationDegrees = 0;
        state.flipHorizontal = false;
        state.flipVertical = false;
        userOverrides.fitMode = false;
        state.fitMode = prefs.defaultFitMode;
        state.zoomPercent = DEFAULT_ZOOM_PERCENT;
        dom.image.alt = currentFile.fileName;
        setStatusError("");
        updateSiblingControls();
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
                    readBase64: currentFile.readBase64,
                },
                loadOptions
            );
        } else {
            loader.load(currentFile.relativePath, loadOptions);
        }
    };

    const ResizeObserverCtor = /** @type {typeof ResizeObserver | undefined} */ (
        globalObject?.ResizeObserver ?? globalThis.ResizeObserver
    );
    if (typeof ResizeObserverCtor === "function") {
        const stageResizeObserver = new ResizeObserverCtor(() => {
            if (
                !disposed &&
                (state.fitMode === "fit" || state.fitMode === "width") &&
                (state.rotationDegrees === 90 || state.rotationDegrees === 270) &&
                state.naturalWidth > 0 &&
                state.naturalHeight > 0
            ) {
                applyImagePresentation();
            }
        });
        stageResizeObserver.observe(dom.stage);
        disposers.push(() => stageResizeObserver.disconnect());
    }

    loadFile(currentFile, { initialEditMode: Boolean(options.initialEditMode) });

    return {
        applyPreferences(nextPreferences) {
            const normalized = normalizeMediaPreferences(nextPreferences);
            prefs.defaultBackdrop = normalized.defaultBackdrop;
            prefs.defaultFitMode = normalized.defaultFitMode;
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
        confirmDiscardAnnotationsIfDirty,
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            exitAnnotateMode();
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
        getState: () => ({ ...state }),
        handleSystemSiblingBoundary(offset) {
            if (disposed || currentFile.sourceKind !== "system") {
                return;
            }
            if (offset > 0) {
                currentFile = {
                    ...currentFile,
                    siblingCount: Math.max(1, currentFile.siblingIndex + 1),
                };
            } else if (offset < 0) {
                currentFile = {
                    ...currentFile,
                    siblingCount: Math.max(1, currentFile.siblingCount - currentFile.siblingIndex),
                    siblingIndex: 0,
                };
            }
            updateSiblingControls();
        },
        isAnnotating: () => annotatorController !== null,
        loadFile,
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
        setSiblings(nextSiblings) {
            siblings = Array.isArray(nextSiblings) ? nextSiblings : [];
            updateSiblingControls();
        },
        trimMemory() {
            loader.trimMemory();
        },
    };
}

/**
 * Binds toolbar buttons, drag-to-pan, two-finger touch pinch-to-zoom, cursor-anchored wheel &
 * double-click zoom, and keyboard shortcuts (including arrow panning while zoomed).
 * @param {Record<string, any>} config Bound callbacks and DOM elements.
 * @returns {() => void}
 */
function bindViewportInteractions(config) {
    const { disposers, documentObject, dom, state } = config;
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
    on(dom.fullscreenButton, "click", () => {
        void config.toggleFullscreen();
    });
    on(dom.infoButton, "click", () => config.toggleInfo());
    on(dom.moreButton, "click", () => config.openMoreMenu());
    if (dom.openInWindowButton && typeof config.onOpenInWindow === "function") {
        on(dom.openInWindowButton, "click", () => config.onOpenInWindow());
    }

    on(documentObject, "fullscreenchange", () => {
        state.isFullscreen = /** @type {any} */ (documentObject).fullscreenElement === dom.shell;
    });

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
            config.setManualZoom(effectiveScale >= 95 ? 200 : 100, anchorPoint);
        } else {
            config.setFitMode("fit");
        }
    });

    on(
        dom.stage,
        "wheel",
        (event) => {
            const wheelEvent = /** @type {WheelEvent} */ (event);
            if ((!wheelEvent.ctrlKey && !wheelEvent.metaKey) || wheelEvent.deltaY === 0) {
                return;
            }
            wheelEvent.preventDefault();
            const rect =
                typeof dom.stage.getBoundingClientRect === "function"
                    ? dom.stage.getBoundingClientRect()
                    : { left: 0, top: 0 };
            const anchorPoint = {
                offsetX: Math.max(0, (wheelEvent.clientX ?? 0) - rect.left),
                offsetY: Math.max(0, (wheelEvent.clientY ?? 0) - rect.top),
            };
            config.stepZoom(wheelEvent.deltaY < 0 ? 1 : -1, anchorPoint);
        },
        { passive: false }
    );

    /** @type {Map<number, { x: number, y: number }>} */
    const activeTouchPointers = new Map();
    /** @type {{ baseDistance: number, baseZoomPercent: number } | null} */
    let pinchSession = null;

    /** @type {{ pointerId: number | undefined, startScrollLeft: number, startScrollTop: number, startX: number, startY: number } | null} */
    let dragState = null;

    const releasePanState = () => {
        activeTouchPointers.clear();
        pinchSession = null;
        if (dragState === null) {
            return;
        }
        const activePointerId = dragState.pointerId;
        dragState = null;
        dom.stage.removeAttribute("data-panning");
        if (
            typeof dom.stage.releasePointerCapture === "function" &&
            activePointerId !== undefined
        ) {
            try {
                dom.stage.releasePointerCapture(activePointerId);
            } catch {
                // Ignore already-released capture.
            }
        }
    };

    on(dom.stage, "pointerdown", (event) => {
        if (config.isAnnotating?.() === true) {
            return;
        }
        const pointerEvent = /** @type {PointerEvent} */ (event);
        if (pointerEvent.pointerType === "touch" && pointerEvent.pointerId !== undefined) {
            activeTouchPointers.set(pointerEvent.pointerId, {
                x: pointerEvent.clientX ?? 0,
                y: pointerEvent.clientY ?? 0,
            });
            if (activeTouchPointers.size === 2) {
                const points = [...activeTouchPointers.values()];
                const distance = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
                if (distance > 1) {
                    pinchSession = {
                        baseDistance: distance,
                        baseZoomPercent: config.computeEffectiveScalePercent(),
                    };
                    dragState = null;
                    dom.stage.removeAttribute("data-panning");
                }
                return;
            }
        }
        if (dragState !== null || pointerEvent.button !== 0 || state.fitMode === "fit") {
            return;
        }
        if (
            pointerEvent.target === dom.stage &&
            isPointerOnStageScrollbar(dom.stage, pointerEvent)
        ) {
            return;
        }
        dragState = {
            pointerId: pointerEvent.pointerId,
            startScrollLeft: dom.stage.scrollLeft,
            startScrollTop: dom.stage.scrollTop,
            startX: pointerEvent.clientX,
            startY: pointerEvent.clientY,
        };
        dom.stage.setAttribute("data-panning", "true");
        if (
            typeof dom.stage.setPointerCapture === "function" &&
            pointerEvent.pointerId !== undefined
        ) {
            try {
                dom.stage.setPointerCapture(pointerEvent.pointerId);
            } catch {
                // Ignore synthetic test PointerEvents without active browser capture.
            }
        }
    });

    on(dom.stage, "pointermove", (event) => {
        const pointerEvent = /** @type {PointerEvent} */ (event);
        if (
            pointerEvent.pointerType === "touch" &&
            pointerEvent.pointerId !== undefined &&
            activeTouchPointers.has(pointerEvent.pointerId)
        ) {
            activeTouchPointers.set(pointerEvent.pointerId, {
                x: pointerEvent.clientX ?? 0,
                y: pointerEvent.clientY ?? 0,
            });
            if (pinchSession !== null && activeTouchPointers.size === 2) {
                const points = [...activeTouchPointers.values()];
                const distance = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
                if (distance > 1 && pinchSession.baseDistance > 1) {
                    const rect =
                        typeof dom.stage.getBoundingClientRect === "function"
                            ? dom.stage.getBoundingClientRect()
                            : { left: 0, top: 0 };
                    const midpoint = {
                        offsetX: Math.max(0, (points[0].x + points[1].x) / 2 - rect.left),
                        offsetY: Math.max(0, (points[0].y + points[1].y) / 2 - rect.top),
                    };
                    const nextZoom =
                        pinchSession.baseZoomPercent * (distance / pinchSession.baseDistance);
                    config.setManualZoom(nextZoom, midpoint);
                }
                return;
            }
        }
        if (dragState === null) {
            return;
        }
        if (
            dragState.pointerId !== undefined &&
            pointerEvent.pointerId !== undefined &&
            pointerEvent.pointerId !== dragState.pointerId
        ) {
            return;
        }
        dom.stage.scrollLeft = dragState.startScrollLeft - (pointerEvent.clientX - dragState.startX);
        dom.stage.scrollTop = dragState.startScrollTop - (pointerEvent.clientY - dragState.startY);
    });

    const endPan = (event) => {
        const pointerEvent = /** @type {PointerEvent} */ (event);
        if (pointerEvent.pointerId !== undefined && activeTouchPointers.has(pointerEvent.pointerId)) {
            activeTouchPointers.delete(pointerEvent.pointerId);
            if (activeTouchPointers.size < 2) {
                pinchSession = null;
            }
        }
        if (dragState === null) {
            return;
        }
        if (
            dragState.pointerId !== undefined &&
            pointerEvent.pointerId !== undefined &&
            pointerEvent.pointerId !== dragState.pointerId
        ) {
            return;
        }
        const activePointerId = dragState.pointerId;
        dragState = null;
        dom.stage.removeAttribute("data-panning");
        if (
            typeof dom.stage.releasePointerCapture === "function" &&
            activePointerId !== undefined
        ) {
            try {
                dom.stage.releasePointerCapture(activePointerId);
            } catch {
                // Ignore already-released capture.
            }
        }
    };
    on(dom.stage, "pointerup", endPan);
    on(dom.stage, "pointercancel", endPan);
    on(dom.stage, "lostpointercapture", endPan);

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
        const isZoomed = state.fitMode === "actual" || state.fitMode === "custom";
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
            if (isZoomed && !keyboardEvent.shiftKey) {
                dom.stage.scrollLeft = Math.max(0, dom.stage.scrollLeft - ARROW_PAN_STEP_PX);
            } else {
                config.navigateSiblingByOffset(-1);
            }
        } else if (key === "ArrowRight") {
            keyboardEvent.preventDefault();
            if (isZoomed && !keyboardEvent.shiftKey) {
                dom.stage.scrollLeft = dom.stage.scrollLeft + ARROW_PAN_STEP_PX;
            } else {
                config.navigateSiblingByOffset(1);
            }
        } else if (key === "ArrowUp" && isZoomed) {
            keyboardEvent.preventDefault();
            dom.stage.scrollTop = Math.max(0, dom.stage.scrollTop - ARROW_PAN_STEP_PX);
        } else if (key === "ArrowDown" && isZoomed) {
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
    shell.className = "media-viewer-shell";
    shell.tabIndex = 0;

    const navGroup = documentObject.createElement("div");
    navGroup.className = "media-viewer-toolbar-group";
    navGroup.hidden = true;
    const prevButton = makeIconBtn(documentObject, ui, {
        action: "prev",
        ariaLabel: "Previous image (Left arrow)",
        icon: "prev",
    });
    const siblingReadout = documentObject.createElement("span");
    siblingReadout.className = "media-viewer-meta skit-tabular";
    const nextButton = makeIconBtn(documentObject, ui, {
        action: "next",
        ariaLabel: "Next image (Right arrow)",
        icon: "next",
    });
    navGroup.append(prevButton, siblingReadout, nextButton);

    const centerGroup = documentObject.createElement("div");
    centerGroup.className = "media-viewer-toolbar-group";
    const zoomOutButton = makeIconBtn(documentObject, ui, {
        action: "zoom-out",
        ariaLabel: "Zoom out (-)",
        icon: "zoom-out",
    });
    const zoomReadout = documentObject.createElement("span");
    zoomReadout.className = "media-viewer-zoom-readout skit-tabular";
    zoomReadout.textContent = "Fit";
    const zoomInButton = makeIconBtn(documentObject, ui, {
        action: "zoom-in",
        ariaLabel: "Zoom in (+)",
        icon: "zoom-in",
    });
    const fitButton = makeCompactButton(documentObject, ui, {
        action: "fit",
        label: "Fit",
        pressed: true,
        title: "Fit to window (0)",
    });
    const actualButton = makeCompactButton(documentObject, ui, {
        action: "actual",
        label: "100%",
        pressed: false,
        title: "Actual size (1)",
    });
    const rotateCwButton = makeIconBtn(documentObject, ui, {
        action: "rotate-cw",
        ariaLabel: "Rotate right (R)",
        icon: "rotate-cw",
    });
    const resetButton = makeIconBtn(documentObject, ui, {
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
    const annotateButton = makeIconBtn(documentObject, ui, {
        action: "annotate",
        ariaLabel: "Annotate image (A)",
        icon: "annotate",
        pressed: false,
    });
    const copyImageButton = makeIconBtn(documentObject, ui, {
        action: "copy-image",
        ariaLabel: "Copy image (Ctrl+C)",
        icon: "copy",
    });
    const fullscreenButton = makeIconBtn(documentObject, ui, {
        action: "fullscreen",
        ariaLabel: "Fullscreen (F)",
        icon: "fullscreen",
        pressed: false,
    });
    const infoButton = makeIconBtn(documentObject, ui, {
        action: "info",
        ariaLabel: "Toggle metadata bar (I)",
        icon: "info",
        pressed: true,
    });
    rightControls.push(annotateButton, copyImageButton, fullscreenButton, infoButton);

    let openInWindowButton = null;
    if (options.hasOpenInWindow) {
        openInWindowButton = makeIconBtn(documentObject, ui, {
            action: "open-in-window",
            ariaLabel: "Open in Media viewer window",
            icon: "external",
        });
        rightControls.push(openInWindowButton);
    }

    const moreButton = makeIconBtn(documentObject, ui, {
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
            : createFallbackToolbar(documentObject, navGroup, centerGroup, rightControls);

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

/**
 * Mounts the `More` overflow menu for image viewer secondary actions.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} container Popover host container.
 * @param {() => void} closePopover Closes the popover.
 * @param {{
 *   actions: Record<string, () => void>,
 *   isAnnotating?: boolean,
 *   isSystemFile: boolean,
 *   state: ImageViewportState,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} config Menu actions and state.
 */
function mountImageMoreMenu(documentObject, container, closePopover, config) {
    const { actions, isAnnotating = false, isSystemFile, state, ui = null } = config;
    const menu = documentObject.createElement("div");
    menu.className = "media-overflow-menu";
    menu.setAttribute("role", "menu");

    const addItem = (item) => {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = item.active
            ? "media-overflow-item is-active"
            : "media-overflow-item";
        button.setAttribute("role", "menuitem");
        button.setAttribute("data-action", item.action);
        if (item.disabled) {
            button.disabled = true;
        }
        if (item.hidden) {
            button.hidden = true;
        }
        const leading = documentObject.createElement("span");
        leading.className = "media-overflow-item-leading";
        leading.append(
            createMediaIcon(documentObject, item.icon, { size: "xs", ui }),
            documentObject.createTextNode(item.label)
        );
        button.appendChild(leading);
        if (typeof item.shortcut === "string" && item.shortcut.length > 0) {
            const kbd =
                typeof ui?.dom?.createKbdBadge === "function"
                    ? ui.dom.createKbdBadge(documentObject, item.shortcut)
                    : createFallbackKbd(documentObject, item.shortcut);
            button.appendChild(kbd);
        }
        button.addEventListener("click", () => {
            closePopover();
            item.onSelect();
        });
        menu.appendChild(button);
    };

    const addDivider = () => {
        const divider = documentObject.createElement("div");
        divider.className = "media-overflow-divider";
        divider.setAttribute("role", "separator");
        menu.appendChild(divider);
    };

    addItem({
        action: "fit-width",
        active: state.fitMode === "width",
        icon: "cover",
        label: "Fit width",
        onSelect: actions.fitWidth,
    });
    addItem({
        action: "rotate-ccw",
        disabled: isAnnotating,
        icon: "rotate-ccw",
        label: "Rotate left 90°",
        onSelect: actions.rotateCcw,
        shortcut: "Shift+R",
    });
    addItem({
        action: "flip-h",
        active: state.flipHorizontal,
        disabled: isAnnotating,
        icon: "flip-h",
        label: "Flip horizontal",
        onSelect: actions.flipHorizontal,
        shortcut: "H",
    });
    addItem({
        action: "flip-v",
        active: state.flipVertical,
        disabled: isAnnotating,
        icon: "flip-v",
        label: "Flip vertical",
        onSelect: actions.flipVertical,
        shortcut: "V",
    });

    addDivider();

    addItem({
        action: "pixelated",
        active: state.pixelated,
        icon: "pixelated",
        label: "Pixelated zoom",
        onSelect: actions.togglePixelated,
        shortcut: "P",
    });
    addItem({
        action: "backdrop",
        active: state.backdrop !== "theme",
        icon: "backdrop",
        label: `Backdrop: ${BACKDROP_LABELS[state.backdrop] ?? "Theme"}`,
        onSelect: actions.cycleBackdrop,
        shortcut: "B",
    });

    addDivider();

    addItem({
        action: "open-external",
        disabled: isSystemFile,
        hidden: isSystemFile,
        icon: "external",
        label: "Open externally",
        onSelect: actions.openExternal,
    });
    addItem({
        action: "reveal",
        disabled: isSystemFile,
        hidden: isSystemFile,
        icon: "folder",
        label: "Reveal in explorer",
        onSelect: actions.revealInExplorer,
    });

    container.replaceChildren(menu);
}

/**
 * Fallback `<kbd>` element when `context.ui.dom` is unavailable.
 * @param {Document} documentObject DOM factory.
 * @param {string} label Key label.
 * @returns {HTMLElement}
 */
function createFallbackKbd(documentObject, label) {
    const kbd = documentObject.createElement("kbd");
    kbd.className = "skit-kbd";
    kbd.textContent = label;
    return kbd;
}

/**
 * Fallback toolbar wrapper when `context.ui.components.createToolbar` is unavailable.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} left Left group.
 * @param {HTMLElement} center Center group.
 * @param {Array<HTMLElement>} right Right controls.
 * @returns {HTMLDivElement}
 */
function createFallbackToolbar(documentObject, left, center, right) {
    const toolbar = documentObject.createElement("div");
    toolbar.className = "media-viewer-toolbar";
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", "Image viewer controls");
    const rightGroup = documentObject.createElement("div");
    rightGroup.className = "media-viewer-toolbar-group";
    for (const child of right) {
        rightGroup.appendChild(child);
    }
    toolbar.append(left, center, rightGroup);
    return toolbar;
}

/**
 * Returns true when a pointerdown on `stage` landed on its native scrollbar.
 * @param {HTMLElement} stage Scrollable stage element.
 * @param {PointerEvent} pointerEvent Pointer event.
 * @returns {boolean}
 */
function isPointerOnStageScrollbar(stage, pointerEvent) {
    if (typeof stage.getBoundingClientRect !== "function") {
        return false;
    }
    const rect = stage.getBoundingClientRect();
    const localX = (pointerEvent.clientX ?? 0) - rect.left;
    const localY = (pointerEvent.clientY ?? 0) - rect.top;
    const clientW = Number(stage.clientWidth ?? 0);
    const clientH = Number(stage.clientHeight ?? 0);
    return (clientW > 0 && localX >= clientW) || (clientH > 0 && localY >= clientH);
}

/**
 * Builds a compact text button via `context.ui.components.createButton` or fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ action: string, label: string, pressed?: boolean, title: string }} config Button config.
 * @returns {HTMLButtonElement}
 */
function makeCompactButton(documentObject, ui, config) {
    if (typeof ui?.components?.createButton === "function") {
        return ui.components.createButton(documentObject, {
            ariaLabel: config.title,
            attrs: { "data-action": config.action },
            className: "media-viewer-btn",
            label: config.label,
            pressed: config.pressed,
            size: "xs",
            title: config.title,
            variant: "ghost",
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs btn-ghost media-viewer-btn";
    button.textContent = config.label;
    button.title = config.title;
    button.setAttribute("data-action", config.action);
    button.setAttribute("aria-label", config.title);
    if (typeof config.pressed === "boolean") {
        button.setAttribute("aria-pressed", String(config.pressed));
    }
    return button;
}

/**
 * Builds a monochrome icon button via `context.ui.components.createIconButton` or fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ action: string, ariaLabel: string, icon: string, pressed?: boolean }} config Icon button config.
 * @returns {HTMLButtonElement}
 */
function makeIconBtn(documentObject, ui, config) {
    const iconNode = createMediaIcon(documentObject, config.icon, { size: "sm", ui });
    if (typeof ui?.components?.createIconButton === "function") {
        return ui.components.createIconButton(documentObject, {
            ariaLabel: config.ariaLabel,
            attrs: { "data-action": config.action },
            icon: iconNode,
            pressed: config.pressed,
            size: "sm",
            title: config.ariaLabel,
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "skit-icon-btn skit-icon-btn-sm";
    button.setAttribute("data-action", config.action);
    button.setAttribute("aria-label", config.ariaLabel);
    button.title = config.ariaLabel;
    if (typeof config.pressed === "boolean") {
        button.setAttribute("aria-pressed", String(config.pressed));
    }
    button.appendChild(iconNode);
    return button;
}

/**
 * Normalizes a partial vault or host-granted system image descriptor.
 * @param {any} file Candidate file metadata.
 */
function normalizeFileDescriptor(file) {
    /** @type {"vault" | "system"} */
    const sourceKind = file?.sourceKind === "system" ? "system" : "vault";
    const relativePath = String(file?.relativePath ?? "").trim();
    const displayPath =
        typeof file?.displayPath === "string" && file.displayPath.trim().length > 0
            ? file.displayPath.trim()
            : relativePath;
    const fileName =
        typeof file?.fileName === "string" && file.fileName.length > 0
            ? file.fileName
            : extractFileName(displayPath);
    const sizeBytes =
        typeof file?.sizeBytes === "number" && Number.isFinite(file.sizeBytes)
            ? file.sizeBytes
            : 0;
    const siblingCount =
        Number.isInteger(file?.siblingCount) && file.siblingCount >= 1 ? file.siblingCount : 1;
    const siblingIndex =
        Number.isInteger(file?.siblingIndex) &&
        file.siblingIndex >= 0 &&
        file.siblingIndex < siblingCount
            ? file.siblingIndex
            : 0;
    return {
        canNavigateSiblings: Boolean(file?.canNavigateSiblings),
        displayPath,
        fileName,
        fileUrl: typeof file?.fileUrl === "string" && file.fileUrl.length > 0 ? file.fileUrl : null,
        grantToken:
            typeof file?.grantToken === "string" && file.grantToken.length > 0
                ? file.grantToken
                : null,
        mimeType: typeof file?.mimeType === "string" ? file.mimeType : "",
        readBase64: typeof file?.readBase64 === "function" ? file.readBase64 : null,
        relativePath,
        siblingCount,
        siblingIndex,
        sizeBytes,
        sourceKind,
    };
}
