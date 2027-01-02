// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Interactive non-destructive image annotation controller mounted inside `app-media`'s image
 * viewport. Manages vector layer drawing, select/move/resize handles, inline text editing,
 * keyboard shortcuts, OS clipboard PNG export, and collision-safe sibling copy saving.
 */

import {
    ANNOTATION_COLOR_PRESETS,
    ARROW_STYLES,
    DEFAULT_ANNOTATION_COLOR,
    DEFAULT_ANNOTATION_FONT_SIZE,
    DEFAULT_ANNOTATION_STROKE_WIDTH,
    DEFAULT_REDACT_BLOCK_SIZE,
    MAX_FREEHAND_POINTS,
    MIN_CROP_EDGE_PX,
    MIN_SHAPE_EDGE_PX,
    REDACT_STYLES,
    TEXT_STYLES,
    buildAnnotatedCopyPath,
    buildEightBoxHandles,
    clampCropRect,
    constrainLineAngle,
    constrainSquareRect,
    createAnnotationDocument,
    getSelectionHandles,
    hitTestHandleList,
    hitTestLayer,
    normalizeAnnotationColor,
    normalizeRect,
    resizeLayerByHandle,
    resizeRectByHandle,
    translateLayer,
} from "./image_annotator_model.js";
import {
    exportAnnotatedPngBytes,
    releaseAnnotatorScratchCanvas,
    renderAnnotationOverlay,
} from "./image_annotator_renderer.js";
import { buildAnnotatorToolbar } from "./image_annotator_toolbar.js";
import { buildImageExportErrorDiagnostics } from "./image_export_diagnostics.js";
import {
    encodeUint8ArrayToBase64,
    extractLowercaseExtension,
    isEditableEventTarget,
} from "./media_model.js";
import {
    emitMediaLog,
    measureMediaDurationMs,
    readMediaPerfNow,
} from "./media_playback_diagnostics.js";

/**
 * Creates a self-contained annotation session bound to an active `image_viewport.js` instance.
 * @param {{
 *   canvasWrapper: HTMLElement,
 *   documentObject: Document,
 *   files?: Readonly<PluginFilesApi> | null,
 *   getCurrentFile: () => { fileName: string, relativePath: string, sourceKind: "vault" | "system" },
 *   getExistingVaultPaths?: (() => Iterable<string>) | null,
 *   globalObject: StratomiconGlobalObject,
 *   imageElement: HTMLImageElement,
 *   isInteractionBlocked?: (() => boolean) | null,
 *   log?: Readonly<PluginLogApi> | null,
 *   onAnnotatedCopySaved?: ((createdRelativePath: string) => void) | null,
 *   onDirtyChange?: ((dirty: boolean) => void) | null,
 *   onExit: () => void,
 *   shell?: Partial<ShellPluginApi> | null,
 *   shellRoot: HTMLElement,
 *   toolbarHost: HTMLElement,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Controller dependencies.
 */
export function createImageAnnotatorController(options) {
    const {
        canvasWrapper,
        documentObject,
        files = null,
        getCurrentFile,
        getExistingVaultPaths = null,
        globalObject,
        imageElement,
        isInteractionBlocked = null,
        log = null,
        onAnnotatedCopySaved = null,
        onDirtyChange = null,
        onExit,
        shell = null,
        shellRoot,
        toolbarHost,
        ui = null,
    } = options;

    const abortController = new AbortController();
    const signal = abortController.signal;
    const doc = createAnnotationDocument();
    /** @type {Set<string>} */
    const locallySavedPaths = new Set();

    /** @type {import("./image_annotator_model.js").AnnotationTool} */
    let activeTool = "arrow";
    let activeColor = DEFAULT_ANNOTATION_COLOR;
    let strokeWidth = DEFAULT_ANNOTATION_STROKE_WIDTH;
    /** @type {import("./image_annotator_model.js").ArrowStyle} */
    let arrowStyle = "standard";
    /** @type {import("./image_annotator_model.js").RedactStyle} */
    let redactStyle = "pixelate";
    /** @type {import("./image_annotator_model.js").TextStyle} */
    let textStyle = "pill";
    let shapeFilled = false;
    /** @type {string | null} */
    let selectedLayerId = null;
    /** @type {import("./image_annotator_model.js").AnnotationLayer | null} */
    let draftLayer = null;
    /** @type {import("./image_annotator_model.js").ImageRect | null} */
    let draftCrop = null;
    let disposed = false;
    let exitConfirmPending = false;
    let isBusy = false;
    let lastReportedDirty = false;
    /** @type {number | null} */
    let rafId = null;
    /** @type {{ close: () => void } | null} */
    let activeTextEditor = null;

    /**
     * @type {{
     *   handleId?: string,
     *   kind: "draw" | "move" | "resize-layer" | "crop-draw" | "crop-resize",
     *   layerId?: string,
     *   originalCrop?: import("./image_annotator_model.js").ImageRect,
     *   originalLayer?: import("./image_annotator_model.js").AnnotationLayer,
     *   pointerId: number | undefined,
     *   startX: number,
     *   startY: number,
     * } | null}
     */
    let activeGesture = null;

    const overlayCanvas = documentObject.createElement("canvas");
    overlayCanvas.className = "media-annotator-canvas";
    overlayCanvas.setAttribute("data-tool", activeTool);

    const canSaveCurrentFileToVault = () => {
        const current = getCurrentFile();
        return (
            current.sourceKind === "vault" &&
            typeof current.relativePath === "string" &&
            current.relativePath.length > 0 &&
            typeof files?.createBinaryVaultFile === "function"
        );
    };

    const getNaturalDimensions = () => ({
        height: Math.max(0, Math.round(Number(imageElement.naturalHeight ?? 0))),
        width: Math.max(0, Math.round(Number(imageElement.naturalWidth ?? 0))),
    });

    const syncDirtyState = () => {
        const nextDirty = doc.isDirty();
        if (nextDirty !== lastReportedDirty) {
            lastReportedDirty = nextDirty;
            onDirtyChange?.(nextDirty);
        }
    };

    const syncToolbar = () => {
        if (disposed) {
            return;
        }
        toolbar.sync({
            activeColor,
            activeTool,
            arrowStyle,
            canRedo: doc.canRedo(),
            canSaveToVault: canSaveCurrentFileToVault(),
            canUndo: doc.canUndo(),
            crop: draftCrop ?? doc.getCrop(),
            hasLayers: doc.getLayers().length > 0,
            hasSelection: selectedLayerId !== null && doc.getLayerById(selectedLayerId) !== null,
            isBusy,
            redactStyle,
            shapeFilled,
            strokeWidth,
            textStyle,
        });
        overlayCanvas.setAttribute("data-tool", activeTool);
        syncDirtyState();
    };

    const renderNow = () => {
        rafId = null;
        if (disposed) {
            return;
        }
        const { height: naturalHeight, width: naturalWidth } = getNaturalDimensions();
        if (naturalWidth <= 0 || naturalHeight <= 0) {
            return;
        }
        const rect =
            typeof imageElement.getBoundingClientRect === "function"
                ? imageElement.getBoundingClientRect()
                : { height: naturalHeight, left: 0, top: 0, width: naturalWidth };
        const cssWidth = Math.max(1, Math.round(rect.width || naturalWidth));
        const cssHeight = Math.max(1, Math.round(rect.height || naturalHeight));
        const dpr = Math.max(1, Math.min(3, Number(globalObject?.devicePixelRatio ?? 1) || 1));
        const backingW = Math.max(1, Math.round(cssWidth * dpr));
        const backingH = Math.max(1, Math.round(cssHeight * dpr));
        if (overlayCanvas.width !== backingW || overlayCanvas.height !== backingH) {
            overlayCanvas.width = backingW;
            overlayCanvas.height = backingH;
        }
        overlayCanvas.style.width = `${cssWidth}px`;
        overlayCanvas.style.height = `${cssHeight}px`;
        const offsetLeft = Number.isFinite(imageElement.offsetLeft) ? imageElement.offsetLeft : 0;
        const offsetTop = Number.isFinite(imageElement.offsetTop) ? imageElement.offsetTop : 0;
        overlayCanvas.style.left = `${offsetLeft}px`;
        overlayCanvas.style.top = `${offsetTop}px`;
        const ctx =
            typeof overlayCanvas.getContext === "function" ? overlayCanvas.getContext("2d") : null;
        if (!ctx) {
            return;
        }
        renderAnnotationOverlay(ctx, {
            activeTool,
            crop: doc.getCrop(),
            documentObject,
            draftCrop,
            draftLayer,
            layers: doc.getLayers(),
            naturalHeight,
            naturalWidth,
            scaleX: backingW / naturalWidth,
            scaleY: backingH / naturalHeight,
            selectedLayerId,
            sourceImage: imageElement,
        });
    };

    const scheduleRender = () => {
        if (disposed) {
            return;
        }
        if (typeof globalObject?.requestAnimationFrame === "function") {
            if (rafId === null) {
                rafId = globalObject.requestAnimationFrame(renderNow);
            }
            return;
        }
        renderNow();
    };

    const closeActiveTextEditor = () => {
        if (activeTextEditor !== null) {
            const handle = activeTextEditor;
            activeTextEditor = null;
            handle.close();
        }
    };

    const toImageCoordinates = (clientX, clientY) => {
        const { height: naturalHeight, width: naturalWidth } = getNaturalDimensions();
        const rect =
            typeof overlayCanvas.getBoundingClientRect === "function"
                ? overlayCanvas.getBoundingClientRect()
                : { height: naturalHeight || 1, left: 0, top: 0, width: naturalWidth || 1 };
        const cssW = rect.width > 0 ? rect.width : naturalWidth || 1;
        const cssH = rect.height > 0 ? rect.height : naturalHeight || 1;
        const rawX = ((clientX - rect.left) / cssW) * naturalWidth;
        const rawY = ((clientY - rect.top) / cssH) * naturalHeight;
        return {
            x: Math.max(0, Math.min(naturalWidth, Math.round(rawX))),
            y: Math.max(0, Math.min(naturalHeight, Math.round(rawY))),
        };
    };

    const computeHitTolerance = () => {
        const { width: naturalWidth } = getNaturalDimensions();
        const rect =
            typeof overlayCanvas.getBoundingClientRect === "function"
                ? overlayCanvas.getBoundingClientRect()
                : { width: naturalWidth || 1 };
        const scale = rect.width > 0 && naturalWidth > 0 ? naturalWidth / rect.width : 1;
        return Math.max(6, Math.round(10 * scale));
    };

    const cycleActiveStyle = () => {
        if (activeTool === "arrow") {
            const nextIndex = (ARROW_STYLES.indexOf(arrowStyle) + 1) % ARROW_STYLES.length;
            arrowStyle = ARROW_STYLES[nextIndex];
            if (selectedLayerId !== null) {
                const selected = doc.getLayerById(selectedLayerId);
                if (selected?.type === "arrow") {
                    doc.replaceLayer(selectedLayerId, (layer) => ({ ...layer, style: arrowStyle }));
                }
            }
        } else if (activeTool === "rect" || activeTool === "ellipse") {
            shapeFilled = !shapeFilled;
            if (selectedLayerId !== null) {
                const selected = doc.getLayerById(selectedLayerId);
                if (selected && (selected.type === "rect" || selected.type === "ellipse")) {
                    doc.replaceLayer(selectedLayerId, (layer) => ({ ...layer, filled: shapeFilled }));
                }
            }
        } else if (activeTool === "redact") {
            const nextIndex = (REDACT_STYLES.indexOf(redactStyle) + 1) % REDACT_STYLES.length;
            redactStyle = REDACT_STYLES[nextIndex];
            if (selectedLayerId !== null) {
                const selected = doc.getLayerById(selectedLayerId);
                if (selected?.type === "redact") {
                    doc.replaceLayer(selectedLayerId, (layer) => ({ ...layer, style: redactStyle }));
                }
            }
        } else if (activeTool === "text") {
            const nextIndex = (TEXT_STYLES.indexOf(textStyle) + 1) % TEXT_STYLES.length;
            textStyle = TEXT_STYLES[nextIndex];
            if (selectedLayerId !== null) {
                const selected = doc.getLayerById(selectedLayerId);
                if (selected?.type === "text") {
                    doc.replaceLayer(selectedLayerId, (layer) => ({ ...layer, style: textStyle }));
                }
            }
        }
        syncToolbar();
        scheduleRender();
    };

    const selectTool = (nextTool) => {
        closeActiveTextEditor();
        if (nextTool === activeTool && (nextTool === "arrow" || nextTool === "redact" || nextTool === "text")) {
            cycleActiveStyle();
            return;
        }
        activeTool = nextTool;
        if (nextTool !== "select") {
            selectedLayerId = null;
        }
        syncToolbar();
        scheduleRender();
    };

    const selectColor = (rawHex) => {
        activeColor = normalizeAnnotationColor(rawHex);
        if (selectedLayerId !== null && doc.getLayerById(selectedLayerId) !== null) {
            doc.replaceLayer(selectedLayerId, (layer) => ({ ...layer, color: activeColor }));
        }
        syncToolbar();
        scheduleRender();
    };

    const selectStrokeWidth = (nextWidth) => {
        strokeWidth = Math.max(1, Math.round(nextWidth));
        if (selectedLayerId !== null && doc.getLayerById(selectedLayerId) !== null) {
            doc.replaceLayer(selectedLayerId, (layer) => ({
                ...layer,
                strokeWidth,
            }));
        }
        syncToolbar();
        scheduleRender();
    };

    const openInlineTextEditor = (imageX, imageY, existingLayer = null) => {
        closeActiveTextEditor();
        const { height: naturalHeight, width: naturalWidth } = getNaturalDimensions();
        if (naturalWidth <= 0 || naturalHeight <= 0) {
            return;
        }
        const rect =
            typeof overlayCanvas.getBoundingClientRect === "function"
                ? overlayCanvas.getBoundingClientRect()
                : { height: naturalHeight, width: naturalWidth };
        const scaleX = (rect.width || naturalWidth) / naturalWidth;
        const scaleY = (rect.height || naturalHeight) / naturalHeight;

        const editor = documentObject.createElement("textarea");
        editor.className = "media-annotator-text-editor";
        editor.setAttribute("aria-label", "Annotation text");
        editor.rows = 1;
        editor.value = existingLayer?.text ?? "";
        editor.placeholder = "Type label...";
        const offsetLeft = Number.isFinite(imageElement.offsetLeft) ? imageElement.offsetLeft : 0;
        const offsetTop = Number.isFinite(imageElement.offsetTop) ? imageElement.offsetTop : 0;
        const clampedLeft = Math.max(0, Math.min(Math.max(0, cssWidthForEditor(rect, naturalWidth) - 120), Math.round(imageX * scaleX)));
        const clampedTop = Math.max(0, Math.min(Math.max(0, cssHeightForEditor(rect, naturalHeight) - 32), Math.round(imageY * scaleY)));
        editor.style.left = `${offsetLeft + clampedLeft}px`;
        editor.style.top = `${offsetTop + clampedTop}px`;
        editor.style.color = existingLayer?.color ?? activeColor;

        let settled = false;
        const finalize = (commit) => {
            if (settled) {
                return;
            }
            settled = true;
            activeTextEditor = null;
            editor.remove();
            if (!disposed && commit) {
                const value = editor.value.trim();
                if (existingLayer !== null) {
                    if (value.length === 0) {
                        doc.deleteLayer(existingLayer.id);
                        if (selectedLayerId === existingLayer.id) {
                            selectedLayerId = null;
                        }
                    } else {
                        doc.replaceLayer(existingLayer.id, (layer) => ({
                            ...layer,
                            text: value,
                        }));
                    }
                } else if (value.length > 0) {
                    const created = doc.addLayer({
                        color: activeColor,
                        fontSize: Math.max(DEFAULT_ANNOTATION_FONT_SIZE, strokeWidth * 5),
                        style: textStyle,
                        text: value,
                        type: "text",
                        x: imageX,
                        y: imageY,
                    });
                    if (created) {
                        selectedLayerId = created.id;
                    }
                }
                syncToolbar();
                scheduleRender();
            }
            shellRoot.focus?.();
        };

        editor.addEventListener("keydown", (event) => {
            event.stopPropagation();
            if (event.key === "Escape") {
                event.preventDefault();
                finalize(false);
                return;
            }
            if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                finalize(true);
            }
        });
        editor.addEventListener("blur", () => finalize(true));

        activeTextEditor = { close: () => finalize(true) };
        canvasWrapper.appendChild(editor);
        editor.focus?.();
    };

    const exportCurrentPngBytes = async () => {
        closeActiveTextEditor();
        const crop = doc.getCrop();
        const layers = doc.getLayers();
        const startedAtMs = readMediaPerfNow(globalObject);
        const exportedBytes = await exportAnnotatedPngBytes(
            documentObject,
            imageElement,
            { crop, layers },
            { globalObject }
        );
        emitMediaLog(log, "trace", "media.annotator.export", {
            cropped: crop !== null,
            duration_ms: measureMediaDurationMs(startedAtMs, globalObject),
            layerCount: layers.length,
            outputBytes: exportedBytes !== null ? exportedBytes.byteLength : 0,
            sourceKind: getCurrentFile().sourceKind,
        });
        return exportedBytes;
    };

    const copyAnnotatedPng = async ({ silentSuccess = false } = {}) => {
        if (disposed || isBusy) {
            return false;
        }
        const sourceFile = getCurrentFile();
        const extension = extractLowercaseExtension(sourceFile.fileName || sourceFile.relativePath);
        const capturedEpoch = shell?.getVaultEpoch?.() ?? null;
        /** @type {"canvas_export" | "clipboard_write"} */
        let copyStage = "canvas_export";
        isBusy = true;
        syncToolbar();
        try {
            const pngBytes = await exportCurrentPngBytes();
            if (disposed || (shell?.getVaultEpoch?.() ?? null) !== capturedEpoch) {
                return false;
            }
            if (pngBytes === null || pngBytes.length === 0) {
                const diagnostics = buildImageExportErrorDiagnostics({
                    extension,
                    imageElement,
                    operation: "annotate_copy",
                    reasonOverride: "empty_png_export",
                    sourceKind: sourceFile.sourceKind,
                    stage: "canvas_export",
                });
                void log?.warn?.(
                    "media.annotate_copy_failed",
                    diagnostics.fields,
                    diagnostics.logMessage
                );
                shell?.notify?.(diagnostics.userMessage, "warn");
                return false;
            }
            copyStage = "clipboard_write";
            const pngBase64 = encodeUint8ArrayToBase64(pngBytes, globalObject);
            let copied = false;
            if (typeof shell?.clipboard?.writeImage === "function") {
                copied = Boolean(await shell.clipboard.writeImage(pngBase64));
            } else {
                const ClipboardItemCtor = /** @type {any} */ (
                    globalObject?.ClipboardItem ?? globalThis.ClipboardItem
                );
                const BlobCtor = /** @type {typeof Blob | undefined} */ (
                    globalObject?.Blob ?? globalThis.Blob
                );
                if (
                    typeof ClipboardItemCtor === "function" &&
                    typeof BlobCtor === "function" &&
                    typeof globalObject?.navigator?.clipboard?.write === "function"
                ) {
                    const blob = new BlobCtor([/** @type {BlobPart} */ (pngBytes)], {
                        type: "image/png",
                    });
                    await globalObject.navigator.clipboard.write([
                        new ClipboardItemCtor({ "image/png": blob }),
                    ]);
                    copied = true;
                }
            }
            if (disposed || (shell?.getVaultEpoch?.() ?? null) !== capturedEpoch) {
                return false;
            }
            if (copied) {
                if (!silentSuccess) {
                    shell?.notify?.("Copied annotated image to clipboard.", "success");
                }
                return true;
            }
            const diagnostics = buildImageExportErrorDiagnostics({
                extension,
                imageElement,
                operation: "annotate_copy",
                reasonOverride: "clipboard_unavailable",
                sourceKind: sourceFile.sourceKind,
                stage: "clipboard_write",
            });
            void log?.warn?.(
                "media.annotate_copy_failed",
                diagnostics.fields,
                diagnostics.logMessage
            );
            shell?.notify?.(diagnostics.userMessage, "warn");
            return false;
        } catch (error) {
            if (!disposed) {
                const diagnostics = buildImageExportErrorDiagnostics({
                    error,
                    extension,
                    imageElement,
                    operation: "annotate_copy",
                    sourceKind: sourceFile.sourceKind,
                    stage: copyStage,
                });
                void log?.warn?.(
                    "media.annotate_copy_failed",
                    diagnostics.fields,
                    diagnostics.logMessage
                );
                shell?.notify?.(diagnostics.userMessage, "warn");
            }
            return false;
        } finally {
            isBusy = false;
            syncToolbar();
        }
    };

    const saveAnnotatedCopy = async ({ alsoCopy = false } = {}) => {
        if (disposed || isBusy) {
            return null;
        }
        if (!canSaveCurrentFileToVault()) {
            shell?.notify?.(
                "Saving copies to vault is available only for vault images. Use Copy instead.",
                "warn"
            );
            return null;
        }
        const sourceFile = getCurrentFile();
        const capturedPath = sourceFile.relativePath;
        const extension = extractLowercaseExtension(capturedPath);
        const capturedEpoch = shell?.getVaultEpoch?.() ?? null;
        const isStale = () =>
            disposed ||
            getCurrentFile().relativePath !== capturedPath ||
            (shell?.getVaultEpoch?.() ?? null) !== capturedEpoch;

        /** @type {"canvas_export" | "vault_write"} */
        let saveStage = "canvas_export";
        isBusy = true;
        syncToolbar();
        try {
            const pngBytes = await exportCurrentPngBytes();
            if (isStale()) {
                return null;
            }
            if (pngBytes === null || pngBytes.length === 0) {
                const diagnostics = buildImageExportErrorDiagnostics({
                    extension,
                    imageElement,
                    operation: "annotate_save",
                    reasonOverride: "empty_png_export",
                    sourceKind: sourceFile.sourceKind,
                    stage: "canvas_export",
                });
                void log?.warn?.(
                    "media.annotate_save_failed",
                    diagnostics.fields,
                    diagnostics.logMessage
                );
                shell?.notify?.(diagnostics.userMessage, "warn");
                return null;
            }
            saveStage = "vault_write";
            const pngBase64 = encodeUint8ArrayToBase64(pngBytes, globalObject);
            const existingPaths = [
                ...(getExistingVaultPaths?.() ?? [capturedPath]),
                ...locallySavedPaths,
            ];
            const targetPath = buildAnnotatedCopyPath(existingPaths, capturedPath);
            const created = await files?.createBinaryVaultFile?.(targetPath, pngBase64);
            if (isStale()) {
                return null;
            }
            const createdPath = created?.relativePath ?? targetPath;
            locallySavedPaths.add(createdPath);
            doc.markClean();
            syncDirtyState();
            onAnnotatedCopySaved?.(createdPath);

            if (alsoCopy && typeof shell?.clipboard?.writeImage === "function") {
                let copied = false;
                try {
                    copied = Boolean(await shell.clipboard.writeImage(pngBase64));
                } catch (copyError) {
                    if (!isStale()) {
                        const copyDiagnostics = buildImageExportErrorDiagnostics({
                            error: copyError,
                            extension,
                            imageElement,
                            operation: "annotate_copy",
                            sourceKind: sourceFile.sourceKind,
                            stage: "clipboard_write",
                        });
                        void log?.warn?.(
                            "media.annotate_copy_failed",
                            copyDiagnostics.fields,
                            copyDiagnostics.logMessage
                        );
                        shell?.notify?.(
                            `Saved annotated copy to ${createdPath}, but could not copy it to clipboard.`,
                            "warn"
                        );
                    }
                    return createdPath;
                }
                if (!isStale()) {
                    shell?.notify?.(
                        copied
                            ? `Saved annotated copy to ${createdPath} and copied to clipboard.`
                            : `Saved annotated copy to ${createdPath}, but could not copy it to clipboard.`,
                        copied ? "success" : "warn"
                    );
                }
            } else {
                shell?.notify?.(`Saved annotated copy to ${createdPath}.`, "success");
            }
            return createdPath;
        } catch (error) {
            if (!isStale()) {
                const diagnostics = buildImageExportErrorDiagnostics({
                    error,
                    extension,
                    imageElement,
                    operation: "annotate_save",
                    sourceKind: sourceFile.sourceKind,
                    stage: saveStage,
                });
                void log?.warn?.(
                    "media.annotate_save_failed",
                    diagnostics.fields,
                    diagnostics.logMessage
                );
                shell?.notify?.(diagnostics.userMessage, "error");
            }
            return null;
        } finally {
            isBusy = false;
            syncToolbar();
        }
    };

    const requestExit = async () => {
        if (disposed || exitConfirmPending) {
            return false;
        }
        closeActiveTextEditor();
        if (doc.isDirty() && typeof shell?.showConfirm === "function") {
            exitConfirmPending = true;
            try {
                const confirmed = await shell.showConfirm({
                    body: "You have unsaved annotations. Discard them and exit edit mode?",
                    cancelLabel: "Keep editing",
                    confirmDanger: true,
                    confirmLabel: "Discard",
                    title: "Discard unsaved annotations?",
                });
                if (!confirmed || disposed) {
                    return false;
                }
            } finally {
                exitConfirmPending = false;
            }
        }
        if (!disposed) {
            onExit();
        }
        return true;
    };

    const toolbar = buildAnnotatorToolbar(documentObject, {
        canSaveToVault: canSaveCurrentFileToVault(),
        handlers: {
            onClearAll: () => {
                closeActiveTextEditor();
                selectedLayerId = null;
                if (doc.clearAll()) {
                    syncToolbar();
                    scheduleRender();
                }
            },
            onCopyPng: () => {
                void copyAnnotatedPng();
            },
            onCycleStyle: cycleActiveStyle,
            onDeleteSelected: () => {
                if (selectedLayerId !== null && doc.deleteLayer(selectedLayerId)) {
                    selectedLayerId = null;
                    syncToolbar();
                    scheduleRender();
                }
            },
            onDone: () => {
                void requestExit();
            },
            onRedo: () => {
                closeActiveTextEditor();
                if (doc.redo()) {
                    if (selectedLayerId !== null && doc.getLayerById(selectedLayerId) === null) {
                        selectedLayerId = null;
                    }
                    syncToolbar();
                    scheduleRender();
                }
            },
            onResetCrop: () => {
                const { height, width } = getNaturalDimensions();
                draftCrop = null;
                doc.setCrop(null, width, height);
                syncToolbar();
                scheduleRender();
            },
            onSaveAndCopy: () => {
                void saveAnnotatedCopy({ alsoCopy: true });
            },
            onSaveCopy: () => {
                void saveAnnotatedCopy({ alsoCopy: false });
            },
            onSelectColor: selectColor,
            onSelectStrokeWidth: selectStrokeWidth,
            onSelectTool: selectTool,
            onUndo: () => {
                closeActiveTextEditor();
                if (doc.undo()) {
                    if (selectedLayerId !== null && doc.getLayerById(selectedLayerId) === null) {
                        selectedLayerId = null;
                    }
                    syncToolbar();
                    scheduleRender();
                }
            },
        },
        signal,
        ui,
    });

    const handlePointerDown = (event) => {
        const pointerEvent = /** @type {PointerEvent} */ (event);
        if (disposed || isBusy || pointerEvent.button !== 0) {
            return;
        }
        pointerEvent.preventDefault();
        pointerEvent.stopPropagation();
        closeActiveTextEditor();

        const { height: naturalHeight, width: naturalWidth } = getNaturalDimensions();
        if (naturalWidth <= 0 || naturalHeight <= 0) {
            return;
        }
        const pt = toImageCoordinates(pointerEvent.clientX ?? 0, pointerEvent.clientY ?? 0);
        const tolerance = computeHitTolerance();

        if (activeTool === "text") {
            const hitText = hitTestLayer(doc.getLayers(), pt.x, pt.y, tolerance);
            if (hitText?.type === "text") {
                selectedLayerId = hitText.id;
                openInlineTextEditor(hitText.x ?? pt.x, hitText.y ?? pt.y, hitText);
            } else {
                openInlineTextEditor(pt.x, pt.y, null);
            }
            return;
        }

        if (activeTool === "marker") {
            const created = doc.addLayer({
                color: activeColor,
                size: Math.max(14, strokeWidth * 3.5),
                type: "marker",
                x: pt.x,
                y: pt.y,
            });
            if (created) {
                selectedLayerId = created.id;
            }
            syncToolbar();
            scheduleRender();
            return;
        }

        if (activeTool === "crop") {
            const existingCrop = doc.getCrop();
            if (existingCrop !== null) {
                const hitHandle = hitTestHandleList(
                    buildEightBoxHandles(existingCrop),
                    pt.x,
                    pt.y,
                    tolerance
                );
                if (hitHandle !== null) {
                    activeGesture = {
                        handleId: hitHandle.id,
                        kind: "crop-resize",
                        originalCrop: { ...existingCrop },
                        pointerId: pointerEvent.pointerId,
                        startX: pt.x,
                        startY: pt.y,
                    };
                    capturePointerSafe(overlayCanvas, pointerEvent.pointerId);
                    return;
                }
            }
            draftCrop = { height: 1, width: 1, x: pt.x, y: pt.y };
            activeGesture = {
                kind: "crop-draw",
                pointerId: pointerEvent.pointerId,
                startX: pt.x,
                startY: pt.y,
            };
            capturePointerSafe(overlayCanvas, pointerEvent.pointerId);
            scheduleRender();
            return;
        }

        if (activeTool === "select") {
            if (selectedLayerId !== null) {
                const selected = doc.getLayerById(selectedLayerId);
                if (selected !== null) {
                    const hitHandle = hitTestHandleList(
                        getSelectionHandles(selected),
                        pt.x,
                        pt.y,
                        tolerance
                    );
                    if (hitHandle !== null) {
                        activeGesture = {
                            handleId: hitHandle.id,
                            kind: "resize-layer",
                            layerId: selected.id,
                            originalLayer: structuredClone(selected),
                            pointerId: pointerEvent.pointerId,
                            startX: pt.x,
                            startY: pt.y,
                        };
                        capturePointerSafe(overlayCanvas, pointerEvent.pointerId);
                        return;
                    }
                }
            }
            const hit = hitTestLayer(doc.getLayers(), pt.x, pt.y, tolerance);
            selectedLayerId = hit ? hit.id : null;
            if (hit !== null) {
                activeGesture = {
                    kind: "move",
                    layerId: hit.id,
                    originalLayer: structuredClone(hit),
                    pointerId: pointerEvent.pointerId,
                    startX: pt.x,
                    startY: pt.y,
                };
                capturePointerSafe(overlayCanvas, pointerEvent.pointerId);
            }
            syncToolbar();
            scheduleRender();
            return;
        }

        // Drawing gesture for arrow, line, rect, ellipse, freehand, highlighter, redact.
        draftLayer = buildInitialDraftLayer({
            activeColor,
            activeTool,
            arrowStyle,
            redactStyle,
            shapeFilled,
            startX: pt.x,
            startY: pt.y,
            strokeWidth,
        });
        activeGesture = {
            kind: "draw",
            pointerId: pointerEvent.pointerId,
            startX: pt.x,
            startY: pt.y,
        };
        capturePointerSafe(overlayCanvas, pointerEvent.pointerId);
        scheduleRender();
    };

    const handlePointerMove = (event) => {
        const pointerEvent = /** @type {PointerEvent} */ (event);
        if (disposed || activeGesture === null) {
            return;
        }
        if (
            activeGesture.pointerId !== undefined &&
            pointerEvent.pointerId !== undefined &&
            pointerEvent.pointerId !== activeGesture.pointerId
        ) {
            return;
        }
        const pt = toImageCoordinates(pointerEvent.clientX ?? 0, pointerEvent.clientY ?? 0);
        const shiftKey = Boolean(pointerEvent.shiftKey);

        if (activeGesture.kind === "crop-draw") {
            draftCrop = shiftKey
                ? constrainSquareRect(activeGesture.startX, activeGesture.startY, pt.x, pt.y)
                : normalizeRect(activeGesture.startX, activeGesture.startY, pt.x, pt.y);
            syncToolbar();
            scheduleRender();
            return;
        }
        if (activeGesture.kind === "crop-resize" && activeGesture.originalCrop && activeGesture.handleId) {
            const { height, width } = getNaturalDimensions();
            const resized = resizeRectByHandle(
                activeGesture.originalCrop,
                activeGesture.handleId,
                pt.x,
                pt.y,
                shiftKey
            );
            draftCrop = clampCropRect(resized, width, height);
            syncToolbar();
            scheduleRender();
            return;
        }
        if (activeGesture.kind === "move" && activeGesture.layerId && activeGesture.originalLayer) {
            const dx = pt.x - activeGesture.startX;
            const dy = pt.y - activeGesture.startY;
            doc.replaceLayer(
                activeGesture.layerId,
                () => translateLayer(/** @type {any} */ (activeGesture?.originalLayer), dx, dy),
                { recordHistory: false }
            );
            scheduleRender();
            return;
        }
        if (
            activeGesture.kind === "resize-layer" &&
            activeGesture.layerId &&
            activeGesture.originalLayer &&
            activeGesture.handleId
        ) {
            const updated = resizeLayerByHandle(
                activeGesture.originalLayer,
                activeGesture.handleId,
                pt.x,
                pt.y,
                shiftKey
            );
            doc.replaceLayer(activeGesture.layerId, () => updated, { recordHistory: false });
            scheduleRender();
            return;
        }
        if (activeGesture.kind === "draw" && draftLayer !== null) {
            updateDraftLayer(draftLayer, activeGesture.startX, activeGesture.startY, pt.x, pt.y, shiftKey);
            scheduleRender();
        }
    };

    const finishGesture = (event, cancelled = false) => {
        const pointerEvent = /** @type {PointerEvent} */ (event);
        if (activeGesture === null) {
            return;
        }
        if (
            !cancelled &&
            activeGesture.pointerId !== undefined &&
            pointerEvent?.pointerId !== undefined &&
            pointerEvent.pointerId !== activeGesture.pointerId
        ) {
            return;
        }
        const gesture = activeGesture;
        activeGesture = null;
        releasePointerSafe(overlayCanvas, gesture.pointerId);

        if (cancelled) {
            if (
                (gesture.kind === "move" || gesture.kind === "resize-layer") &&
                gesture.layerId &&
                gesture.originalLayer
            ) {
                doc.replaceLayer(gesture.layerId, () => /** @type {any} */ (gesture.originalLayer), {
                    recordHistory: false,
                });
            }
            draftLayer = null;
            draftCrop = null;
            syncToolbar();
            scheduleRender();
            return;
        }
        const { height: naturalHeight, width: naturalWidth } = getNaturalDimensions();
        if (gesture.kind === "crop-draw" || gesture.kind === "crop-resize") {
            if (
                draftCrop !== null &&
                draftCrop.width >= MIN_CROP_EDGE_PX &&
                draftCrop.height >= MIN_CROP_EDGE_PX
            ) {
                doc.setCrop(draftCrop, naturalWidth, naturalHeight);
            }
            draftCrop = null;
            syncToolbar();
            scheduleRender();
            return;
        }
        if (gesture.kind === "move" || gesture.kind === "resize-layer") {
            doc.commitSnapshot();
            syncToolbar();
            scheduleRender();
            return;
        }
        if (gesture.kind === "draw" && draftLayer !== null) {
            const candidate = draftLayer;
            draftLayer = null;
            if (isMeaningfulLayer(candidate)) {
                const { id: _ignored, ...spec } = candidate;
                const added = doc.addLayer(spec);
                if (added) {
                    selectedLayerId = added.id;
                }
            }
            syncToolbar();
            scheduleRender();
        }
    };

    const handleDoubleClick = (event) => {
        const mouseEvent = /** @type {MouseEvent} */ (event);
        if (disposed || isBusy) {
            return;
        }
        mouseEvent.preventDefault();
        mouseEvent.stopPropagation();
        const pt = toImageCoordinates(mouseEvent.clientX ?? 0, mouseEvent.clientY ?? 0);
        const hit = hitTestLayer(doc.getLayers(), pt.x, pt.y, computeHitTolerance());
        if (hit?.type === "text") {
            selectedLayerId = hit.id;
            openInlineTextEditor(hit.x ?? pt.x, hit.y ?? pt.y, hit);
        }
    };

    const handleContextMenu = (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (activeGesture !== null) {
            finishGesture(event, true);
            return;
        }
        if (activeTool !== "select") {
            selectTool("select");
        }
    };

    const handleKeyDown = (event) => {
        const keyboardEvent = /** @type {KeyboardEvent} */ (event);
        if (
            disposed ||
            keyboardEvent.defaultPrevented ||
            isEditableEventTarget(keyboardEvent.target) ||
            isInteractionBlocked?.() === true
        ) {
            return;
        }
        const key = keyboardEvent.key;
        const lower = key.toLowerCase();

        if (keyboardEvent.ctrlKey || keyboardEvent.metaKey) {
            if (lower === "z") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                if (keyboardEvent.shiftKey) {
                    doc.redo();
                } else {
                    doc.undo();
                }
                if (selectedLayerId !== null && doc.getLayerById(selectedLayerId) === null) {
                    selectedLayerId = null;
                }
                syncToolbar();
                scheduleRender();
                return;
            }
            if (lower === "y") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                doc.redo();
                syncToolbar();
                scheduleRender();
                return;
            }
            if (lower === "c") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                void copyAnnotatedPng();
                return;
            }
            if (lower === "s") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                void saveAnnotatedCopy({ alsoCopy: false });
                return;
            }
            if (key === "Enter") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                void saveAnnotatedCopy({ alsoCopy: true });
                return;
            }
            return;
        }

        if (keyboardEvent.altKey) {
            if (lower === "d" && selectedLayerId !== null) {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                const { height, width } = getNaturalDimensions();
                const copy = doc.duplicateSelected(selectedLayerId, width, height);
                if (copy) {
                    selectedLayerId = copy.id;
                    syncToolbar();
                    scheduleRender();
                }
            }
            return;
        }

        if (key === "Escape") {
            keyboardEvent.preventDefault();
            keyboardEvent.stopPropagation();
            if (activeGesture !== null) {
                finishGesture(keyboardEvent, true);
                return;
            }
            if (selectedLayerId !== null) {
                selectedLayerId = null;
                syncToolbar();
                scheduleRender();
                return;
            }
            void requestExit();
            return;
        }

        if ((key === "Delete" || key === "Backspace") && selectedLayerId !== null) {
            keyboardEvent.preventDefault();
            keyboardEvent.stopPropagation();
            if (doc.deleteLayer(selectedLayerId)) {
                selectedLayerId = null;
                syncToolbar();
                scheduleRender();
            }
            return;
        }

        if (key === "Enter" && selectedLayerId !== null) {
            const selected = doc.getLayerById(selectedLayerId);
            if (selected?.type === "text") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                openInlineTextEditor(selected.x ?? 0, selected.y ?? 0, selected);
                return;
            }
        }

        if (
            selectedLayerId !== null &&
            (key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown")
        ) {
            keyboardEvent.preventDefault();
            keyboardEvent.stopPropagation();
            const step = keyboardEvent.shiftKey ? 10 : 1;
            const dx = key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0;
            const dy = key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0;
            doc.replaceLayer(selectedLayerId, (layer) => translateLayer(layer, dx, dy));
            syncToolbar();
            scheduleRender();
            return;
        }

        if (key >= "1" && key <= "8") {
            const presetIndex = Number.parseInt(key, 10) - 1;
            if (presetIndex >= 0 && presetIndex < ANNOTATION_COLOR_PRESETS.length) {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                selectColor(ANNOTATION_COLOR_PRESETS[presetIndex]);
            }
            return;
        }

        /** @type {Record<string, import("./image_annotator_model.js").AnnotationTool>} */
        const toolShortcuts = {
            a: "arrow",
            c: "marker",
            d: "redact",
            e: "ellipse",
            f: "freehand",
            h: "highlighter",
            k: "crop",
            l: "line",
            r: "rect",
            t: "text",
            v: "select",
        };
        if (Object.prototype.hasOwnProperty.call(toolShortcuts, lower)) {
            keyboardEvent.preventDefault();
            keyboardEvent.stopPropagation();
            selectTool(toolShortcuts[lower]);
        }
    };

    overlayCanvas.addEventListener("pointerdown", handlePointerDown, { signal });
    overlayCanvas.addEventListener("pointermove", handlePointerMove, { signal });
    overlayCanvas.addEventListener("pointerup", (event) => finishGesture(event, false), { signal });
    overlayCanvas.addEventListener("pointercancel", (event) => finishGesture(event, true), { signal });
    overlayCanvas.addEventListener("dblclick", handleDoubleClick, { signal });
    overlayCanvas.addEventListener("contextmenu", handleContextMenu, { signal });
    shellRoot.addEventListener("keydown", handleKeyDown, { capture: true, signal });

    toolbarHost.replaceChildren(toolbar.root);
    toolbarHost.hidden = false;
    canvasWrapper.classList?.add("is-annotating");
    canvasWrapper.appendChild(overlayCanvas);

    /** @type {ResizeObserver | null} */
    let resizeObserver = null;
    const ResizeObserverCtor = /** @type {typeof ResizeObserver | undefined} */ (
        globalObject?.ResizeObserver ?? globalThis.ResizeObserver
    );
    if (typeof ResizeObserverCtor === "function") {
        resizeObserver = new ResizeObserverCtor(() => scheduleRender());
        resizeObserver.observe(imageElement);
    }

    syncToolbar();
    scheduleRender();

    return {
        confirmDiscardIfDirty: async () => {
            closeActiveTextEditor();
            if (!doc.isDirty()) {
                return true;
            }
            if (typeof shell?.showConfirm !== "function") {
                return true;
            }
            return Boolean(
                await shell.showConfirm({
                    body: "You have unsaved annotations on this image. Discard them?",
                    cancelLabel: "Cancel",
                    confirmDanger: true,
                    confirmLabel: "Discard",
                    title: "Discard unsaved annotations?",
                })
            );
        },
        copyAnnotatedPng,
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            closeActiveTextEditor();
            if (rafId !== null && typeof globalObject?.cancelAnimationFrame === "function") {
                globalObject.cancelAnimationFrame(rafId);
                rafId = null;
            }
            resizeObserver?.disconnect();
            resizeObserver = null;
            abortController.abort();
            overlayCanvas.width = 0;
            overlayCanvas.height = 0;
            overlayCanvas.remove();
            releaseAnnotatorScratchCanvas(documentObject);
            canvasWrapper.classList?.remove("is-annotating");
            toolbarHost.replaceChildren();
            toolbarHost.hidden = true;
            if (lastReportedDirty) {
                lastReportedDirty = false;
                onDirtyChange?.(false);
            }
        },
        doc,
        elements: { overlayCanvas, toolbar },
        isDirty: () => doc.isDirty(),
        refreshLayout: scheduleRender,
        saveAnnotatedCopy,
        selectColor,
        selectStrokeWidth,
        selectTool,
    };
}

/**
 * Builds the initial transient draft vector layer when a drawing pointer gesture starts.
 * @param {{
 *   activeColor: string,
 *   activeTool: import("./image_annotator_model.js").AnnotationTool,
 *   arrowStyle: import("./image_annotator_model.js").ArrowStyle,
 *   redactStyle: import("./image_annotator_model.js").RedactStyle,
 *   shapeFilled: boolean,
 *   startX: number,
 *   startY: number,
 *   strokeWidth: number,
 * }} config Draft initialization inputs.
 * @returns {import("./image_annotator_model.js").AnnotationLayer}
 */
function buildInitialDraftLayer(config) {
    const { activeColor, activeTool, arrowStyle, redactStyle, shapeFilled, startX, startY, strokeWidth } = config;
    if (activeTool === "arrow") {
        return {
            color: activeColor,
            id: "draft",
            strokeWidth,
            style: arrowStyle,
            type: "arrow",
            x1: startX,
            x2: startX,
            y1: startY,
            y2: startY,
        };
    }
    if (activeTool === "line") {
        return {
            color: activeColor,
            id: "draft",
            strokeWidth,
            type: "line",
            x1: startX,
            x2: startX,
            y1: startY,
            y2: startY,
        };
    }
    if (activeTool === "freehand" || activeTool === "highlighter") {
        return {
            color: activeColor,
            id: "draft",
            points: [{ x: startX, y: startY }],
            strokeWidth,
            type: activeTool,
        };
    }
    if (activeTool === "redact") {
        return {
            blockSize: DEFAULT_REDACT_BLOCK_SIZE,
            color: activeColor,
            height: 0,
            id: "draft",
            style: redactStyle,
            type: "redact",
            width: 0,
            x: startX,
            y: startY,
        };
    }
    return {
        color: activeColor,
        cornerRadius: activeTool === "rect" ? 4 : 0,
        filled: shapeFilled,
        height: 0,
        id: "draft",
        strokeWidth,
        type: activeTool === "ellipse" ? "ellipse" : "rect",
        width: 0,
        x: startX,
        y: startY,
    };
}

function capturePointerSafe(element, pointerId) {
    if (pointerId !== undefined && typeof element.setPointerCapture === "function") {
        try {
            element.setPointerCapture(pointerId);
        } catch {
            // Ignore synthetic PointerEvents without browser capture.
        }
    }
}

function cssHeightForEditor(rect, naturalHeight) {
    return rect.height > 0 ? rect.height : naturalHeight;
}

function cssWidthForEditor(rect, naturalWidth) {
    return rect.width > 0 ? rect.width : naturalWidth;
}

function isMeaningfulLayer(layer) {
    if (layer.type === "arrow" || layer.type === "line") {
        return Math.hypot((layer.x2 ?? 0) - (layer.x1 ?? 0), (layer.y2 ?? 0) - (layer.y1 ?? 0)) >= 3;
    }
    if (layer.type === "freehand" || layer.type === "highlighter") {
        return Array.isArray(layer.points) && layer.points.length >= 2;
    }
    if (layer.type === "rect" || layer.type === "ellipse" || layer.type === "redact") {
        return (layer.width ?? 0) >= MIN_SHAPE_EDGE_PX && (layer.height ?? 0) >= MIN_SHAPE_EDGE_PX;
    }
    return true;
}

function releasePointerSafe(element, pointerId) {
    if (pointerId !== undefined && typeof element.releasePointerCapture === "function") {
        try {
            element.releasePointerCapture(pointerId);
        } catch {
            // Ignore already-released capture.
        }
    }
}

function updateDraftLayer(layer, startX, startY, currentX, currentY, shiftKey) {
    if (layer.type === "arrow" || layer.type === "line") {
        const pt = shiftKey
            ? constrainLineAngle(startX, startY, currentX, currentY)
            : { x: currentX, y: currentY };
        layer.x2 = pt.x;
        layer.y2 = pt.y;
        return;
    }
    if (layer.type === "freehand" || layer.type === "highlighter") {
        const points = layer.points ?? [];
        if (shiftKey && layer.type === "highlighter") {
            const dx = Math.abs(currentX - startX);
            const dy = Math.abs(currentY - startY);
            const locked =
                dx >= dy ? { x: currentX, y: startY } : { x: startX, y: currentY };
            layer.points = [{ x: startX, y: startY }, locked];
            return;
        }
        if (points.length < MAX_FREEHAND_POINTS) {
            const prev = points[points.length - 1];
            if (!prev || Math.hypot(currentX - prev.x, currentY - prev.y) >= 2) {
                points.push({ x: currentX, y: currentY });
            }
        }
        return;
    }
    const nextRect = shiftKey
        ? constrainSquareRect(startX, startY, currentX, currentY)
        : normalizeRect(startX, startY, currentX, currentY);
    layer.x = nextRect.x;
    layer.y = nextRect.y;
    layer.width = nextRect.width;
    layer.height = nextRect.height;
}
