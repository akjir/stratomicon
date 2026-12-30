// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable interactive image viewport shared by the multi-window `app-images:viewer` Tile Window
 * and the embedded `<stratomicon-image-viewer>` `file_handler` fallback custom element.
 *
 * Provides zoom (`10%` to `1600%`, fit, fit width, `100%`, cursor-anchored `Ctrl/Meta+Wheel`),
 * pointer drag-to-pan, 90-degree rotation with swapped axis layout, horizontal/vertical flip,
 * four contrast backdrops, pixelated rendering toggle, keyboard shortcuts, sibling navigation,
 * metadata readout, and safe `<img>` rendering with `bytesBase64` fallback and `trimPluginMemory`.
 */

import {
    DEFAULT_ZOOM_PERCENT,
    buildTransformCss,
    extractFileName,
    formatByteSize,
    formatDimensionsSummary,
    getImageFormatBadge,
    isEditableEventTarget,
    nextBackdropMode,
    normalizeImagePreferences,
    normalizeRotationDegrees,
    normalizeZoomPercent,
    resolveSiblingNavigation,
    stepZoomPercent,
} from "./image_model.js";
import { createManagedImageLoader } from "./image_source_loader.js";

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
 *   globalObject?: StratomiconGlobalObject,
 *   isInteractionBlocked?: (() => boolean) | null,
 *   loaderScope?: "lazy" | "workspace",
 *   onDimensionsLoaded?: ((metrics: { naturalHeight: number, naturalWidth: number, relativePath: string }) => void) | null,
 *   onNavigateSibling?: ((nextRelativePath: string) => void) | null,
 *   onNavigateSystemSibling?: ((offset: -1 | 1) => Promise<void> | void) | null,
 *   onOpenInWindow?: ((relativePath: string) => void) | null,
 *   preferences?: Partial<import("./image_model.js").ImagePreferences> | null,
 *   siblings?: Array<VaultFileEntry>,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Viewport configuration.
 */
export function createImageViewportController(options) {
    const documentObject = options.documentObject ?? options.container.ownerDocument;
    const globalObject = options.globalObject ?? globalThis;
    const prefs = normalizeImagePreferences(options.preferences);

    /** @type {Array<() => void>} */
    const disposers = [];
    let currentFile = normalizeFileDescriptor(options.file);
    let siblings = Array.isArray(options.siblings) ? options.siblings : [];
    let disposed = false;
    let systemNavigationPending = false;
    let systemNavigationToken = 0;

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
        naturalHeight: 0,
        naturalWidth: 0,
        pixelated: prefs.pixelatedRendering,
        rotationDegrees: 0,
        showMeta: true,
        zoomPercent: DEFAULT_ZOOM_PERCENT,
    };

    const dom = buildViewportDom(documentObject, {
        hasOpenInWindow: typeof options.onOpenInWindow === "function",
    });
    options.container.replaceChildren(dom.shell);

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
        onError: (message) => {
            setStatusError(message);
        },
        onLoaded: ({ naturalHeight, naturalWidth }) => {
            state.naturalWidth = naturalWidth;
            state.naturalHeight = naturalHeight;
            setStatusError("");
            applyImagePresentation();
            updateMetadataBar();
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
        parts.push(getImageFormatBadge(currentFile.fileName || currentFile.displayPath));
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

    const syncExternalActionVisibility = () => {
        const isSystemGrant = currentFile.sourceKind === "system";
        dom.openExternalButton.hidden = isSystemGrant;
        dom.openExternalButton.disabled = isSystemGrant;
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

        dom.image.classList?.toggle("image-viewer-img-fit", isFit && !swapped);
        dom.image.classList?.toggle("image-viewer-img-fit-width", isFitWidth && !swapped);
        dom.image.classList?.toggle("image-viewer-img-pixelated", state.pixelated);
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
        dom.fitWidthButton.classList?.toggle("is-active", isFitWidth);
        dom.fitWidthButton.setAttribute("aria-pressed", isFitWidth ? "true" : "false");
        const isActual = isManualZoom && state.zoomPercent === 100;
        dom.actualButton.classList?.toggle("is-active", isActual);
        dom.actualButton.setAttribute("aria-pressed", isActual ? "true" : "false");
        dom.backdropButton.textContent = `Backdrop: ${BACKDROP_LABELS[state.backdrop] ?? "Theme"}`;
        dom.backdropButton.classList?.toggle("is-active", state.backdrop !== "theme");
        dom.backdropButton.setAttribute(
            "aria-pressed",
            state.backdrop !== "theme" ? "true" : "false"
        );
        dom.pixelatedButton.classList?.toggle("is-active", state.pixelated);
        dom.pixelatedButton.setAttribute("aria-pressed", state.pixelated ? "true" : "false");
        dom.infoButton.classList?.toggle("is-active", state.showMeta);
        dom.infoButton.setAttribute("aria-pressed", state.showMeta ? "true" : "false");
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
            const message =
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : "Could not open this image externally.";
            setStatusError(message);
        }
    };

    const navigateSiblingByOffset = (offset) => {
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

    const cancelActivePan = bindViewportInteractions({
        disposers,
        dom,
        isInteractionBlocked: options.isInteractionBlocked ?? null,
        navigateSiblingByOffset,
        onOpenExternally: openCurrentExternally,
        onOpenInWindow: options.onOpenInWindow
            ? () => options.onOpenInWindow?.(currentFile.relativePath)
            : null,
        resetView,
        rotateBy: (deltaDegrees) => {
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
        toggleBackdrop: () => {
            userOverrides.backdrop = true;
            state.backdrop = nextBackdropMode(state.backdrop);
            applyImagePresentation();
        },
        toggleFlipHorizontal: () => {
            state.flipHorizontal = !state.flipHorizontal;
            applyImagePresentation();
        },
        toggleFlipVertical: () => {
            state.flipVertical = !state.flipVertical;
            applyImagePresentation();
        },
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
        syncExternalActionVisibility();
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

    loadFile(currentFile);

    return {
        applyPreferences(nextPreferences) {
            const normalized = normalizeImagePreferences(nextPreferences);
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
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            cancelActivePan();
            for (const dispose of disposers) {
                dispose();
            }
            disposers.length = 0;
            loader.dispose();
        },
        elements: dom,
        getCurrentRelativePath: () => currentFile.relativePath,
        getCurrentSourceKey: () =>
            currentFile.sourceKind === "system"
                ? `system:${currentFile.grantToken ?? currentFile.displayPath}`
                : `vault:${currentFile.relativePath}`,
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
        loadFile,
        reload(cacheBustToken = Date.now()) {
            loadFile(currentFile, { cacheBustToken });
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
 * Binds toolbar buttons, drag-to-pan pointer handlers, cursor-anchored wheel zoom,
 * double-click toggle, and keyboard shortcuts onto the mounted viewport DOM.
 * Returns a disposer releasing any in-flight pointer pan capture.
 * @param {Record<string, any>} config Bound interaction callbacks and DOM elements.
 * @returns {() => void}
 */
function bindViewportInteractions(config) {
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
    on(dom.fitWidthButton, "click", () => config.setFitMode("width"));
    on(dom.actualButton, "click", () => config.setManualZoom(100));
    on(dom.rotateCcwButton, "click", () => config.rotateBy(-90));
    on(dom.rotateCwButton, "click", () => config.rotateBy(90));
    on(dom.flipHorizontalButton, "click", () => config.toggleFlipHorizontal());
    on(dom.flipVerticalButton, "click", () => config.toggleFlipVertical());
    on(dom.resetButton, "click", () => config.resetView());
    on(dom.backdropButton, "click", () => config.toggleBackdrop());
    on(dom.pixelatedButton, "click", () => config.togglePixelated());
    on(dom.infoButton, "click", () => config.toggleInfo());
    on(dom.openExternalButton, "click", () => {
        void config.onOpenExternally();
    });
    if (dom.openInWindowButton && typeof config.onOpenInWindow === "function") {
        on(dom.openInWindowButton, "click", () => config.onOpenInWindow());
    }

    on(dom.image, "dblclick", () => {
        if (state.fitMode === "fit" || state.fitMode === "width") {
            config.setManualZoom(100);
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

    /** @type {{ pointerId: number | undefined, startScrollLeft: number, startScrollTop: number, startX: number, startY: number } | null} */
    let dragState = null;

    const releasePanState = () => {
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
        const pointerEvent = /** @type {PointerEvent} */ (event);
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
        if (dragState === null) {
            return;
        }
        const pointerEvent = /** @type {PointerEvent} */ (event);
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
        if (dragState === null) {
            return;
        }
        const pointerEvent = /** @type {PointerEvent} */ (event);
        if (
            dragState.pointerId !== undefined &&
            pointerEvent.pointerId !== undefined &&
            pointerEvent.pointerId !== dragState.pointerId
        ) {
            return;
        }
        releasePanState();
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
        if (keyboardEvent.ctrlKey || keyboardEvent.metaKey || keyboardEvent.altKey) {
            return;
        }
        const key = keyboardEvent.key;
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
        } else if (key === "i" || key === "I") {
            keyboardEvent.preventDefault();
            config.toggleInfo();
        } else if (key === "ArrowLeft") {
            keyboardEvent.preventDefault();
            config.navigateSiblingByOffset(-1);
        } else if (key === "ArrowRight") {
            keyboardEvent.preventDefault();
            config.navigateSiblingByOffset(1);
        }
    });

    return releasePanState;
}

/**
 * Builds the complete safe-DOM structure for the image viewport shell, toolbar, stage, and metadata bar.
 * @param {Document} documentObject DOM factory.
 * @param {{ hasOpenInWindow: boolean }} flags Optional action flags.
 */
function buildViewportDom(documentObject, flags) {
    const shell = documentObject.createElement("div");
    shell.className = "image-viewer-shell";
    shell.tabIndex = 0;

    const toolbar = documentObject.createElement("div");
    toolbar.className = "image-viewer-toolbar";
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", "Image viewer controls");

    const navGroup = documentObject.createElement("div");
    navGroup.className = "image-viewer-toolbar-group";
    navGroup.hidden = true;
    const prevButton = makeToolbarButton(documentObject, "Prev", "Previous image (Left arrow)");
    prevButton.setAttribute("data-action", "prev");
    const siblingReadout = documentObject.createElement("span");
    siblingReadout.className = "image-viewer-meta";
    const nextButton = makeToolbarButton(documentObject, "Next", "Next image (Right arrow)");
    nextButton.setAttribute("data-action", "next");
    navGroup.append(prevButton, siblingReadout, nextButton);

    const zoomGroup = documentObject.createElement("div");
    zoomGroup.className = "image-viewer-toolbar-group";
    const zoomOutButton = makeToolbarButton(documentObject, "-", "Zoom out (-)");
    zoomOutButton.setAttribute("data-action", "zoom-out");
    const zoomReadout = documentObject.createElement("span");
    zoomReadout.className = "image-viewer-zoom-readout";
    zoomReadout.textContent = "Fit";
    const zoomInButton = makeToolbarButton(documentObject, "+", "Zoom in (+)");
    zoomInButton.setAttribute("data-action", "zoom-in");
    const fitButton = makeToolbarButton(documentObject, "Fit", "Fit to window (0)");
    fitButton.setAttribute("data-action", "fit");
    const fitWidthButton = makeToolbarButton(documentObject, "Width", "Fit width");
    fitWidthButton.setAttribute("data-action", "fit-width");
    const actualButton = makeToolbarButton(documentObject, "100%", "Actual size (1)");
    actualButton.setAttribute("data-action", "actual");
    zoomGroup.append(
        zoomOutButton,
        zoomReadout,
        zoomInButton,
        fitButton,
        fitWidthButton,
        actualButton
    );

    const transformGroup = documentObject.createElement("div");
    transformGroup.className = "image-viewer-toolbar-group";
    const rotateCcwButton = makeToolbarButton(documentObject, "↺", "Rotate left (Shift+R)");
    rotateCcwButton.setAttribute("data-action", "rotate-ccw");
    const rotateCwButton = makeToolbarButton(documentObject, "↻", "Rotate right (R)");
    rotateCwButton.setAttribute("data-action", "rotate-cw");
    const flipHorizontalButton = makeToolbarButton(documentObject, "Flip H", "Flip horizontal (H)");
    flipHorizontalButton.setAttribute("data-action", "flip-h");
    const flipVerticalButton = makeToolbarButton(documentObject, "Flip V", "Flip vertical (V)");
    flipVerticalButton.setAttribute("data-action", "flip-v");
    const resetButton = makeToolbarButton(documentObject, "Reset", "Reset zoom and orientation");
    resetButton.setAttribute("data-action", "reset");
    transformGroup.append(
        rotateCcwButton,
        rotateCwButton,
        flipHorizontalButton,
        flipVerticalButton,
        resetButton
    );

    const viewGroup = documentObject.createElement("div");
    viewGroup.className = "image-viewer-toolbar-group";
    const backdropButton = makeToolbarButton(documentObject, "Backdrop: Theme", "Cycle backdrop (B)");
    backdropButton.setAttribute("data-action", "backdrop");
    const pixelatedButton = makeToolbarButton(documentObject, "Pixels", "Toggle pixelated zoom (P)");
    pixelatedButton.setAttribute("data-action", "pixelated");
    const infoButton = makeToolbarButton(documentObject, "Info", "Toggle metadata bar (I)");
    infoButton.setAttribute("data-action", "info");
    let openInWindowButton = null;
    if (flags.hasOpenInWindow) {
        openInWindowButton = makeToolbarButton(
            documentObject,
            "Open in window",
            "Open this image in an Image viewer window"
        );
        openInWindowButton.setAttribute("data-action", "open-in-window");
        viewGroup.appendChild(openInWindowButton);
    }
    const openExternalButton = makeToolbarButton(
        documentObject,
        "Open externally",
        "Open image in default system application"
    );
    openExternalButton.setAttribute("data-action", "open-external");
    viewGroup.append(backdropButton, pixelatedButton, infoButton, openExternalButton);

    toolbar.append(navGroup, zoomGroup, transformGroup, viewGroup);

    const statusBanner = documentObject.createElement("div");
    statusBanner.className = "image-viewer-status";
    statusBanner.setAttribute("role", "alert");
    statusBanner.hidden = true;

    const stage = documentObject.createElement("div");
    stage.className = "image-viewer-stage";
    stage.setAttribute("data-backdrop", "theme");
    stage.setAttribute("data-checkerboard", "false");

    const canvas = documentObject.createElement("div");
    canvas.className = "image-viewer-canvas";

    const image = documentObject.createElement("img");
    image.className = "image-viewer-img image-viewer-img-fit";
    image.draggable = false;
    canvas.appendChild(image);
    stage.appendChild(canvas);

    const metaBar = documentObject.createElement("div");
    metaBar.className = "image-viewer-meta-bar image-viewer-meta";

    shell.append(toolbar, statusBanner, stage, metaBar);

    return {
        actualButton,
        backdropButton,
        canvas,
        fitButton,
        fitWidthButton,
        flipHorizontalButton,
        flipVerticalButton,
        image,
        infoButton,
        metaBar,
        navGroup,
        nextButton,
        openExternalButton,
        openInWindowButton,
        pixelatedButton,
        prevButton,
        resetButton,
        rotateCcwButton,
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
 * Returns true when a pointerdown on `stage` landed on its native vertical or horizontal scrollbar.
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
 * Creates one compact Sentence-case toolbar button.
 * @param {Document} documentObject DOM factory.
 * @param {string} label Visible button label.
 * @param {string} title Accessible title tooltip.
 * @returns {HTMLButtonElement}
 */
function makeToolbarButton(documentObject, label, title) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs image-viewer-btn";
    button.textContent = label;
    button.title = title;
    button.setAttribute("aria-label", title);
    return button;
}

/**
 * Normalizes a partial vault or host-granted system image descriptor.
 * @param {{
 *   canNavigateSiblings?: boolean,
 *   displayPath?: string,
 *   fileName?: string,
 *   fileUrl?: string | null,
 *   grantToken?: string | null,
 *   mimeType?: string,
 *   readBase64?: (() => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
 *   relativePath: string,
 *   siblingCount?: number,
 *   siblingIndex?: number,
 *   sizeBytes?: number,
 *   sourceKind?: "vault" | "system",
 * } | null | undefined} file Candidate file metadata.
 * @returns {{
 *   canNavigateSiblings: boolean,
 *   displayPath: string,
 *   fileName: string,
 *   fileUrl: string | null,
 *   grantToken: string | null,
 *   mimeType: string,
 *   readBase64: (() => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
 *   relativePath: string,
 *   siblingCount: number,
 *   siblingIndex: number,
 *   sizeBytes: number,
 *   sourceKind: "vault" | "system",
 * }}
 */
function normalizeFileDescriptor(file) {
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
        Number.isInteger(file?.siblingCount) && /** @type {number} */ (file?.siblingCount) >= 1
            ? /** @type {number} */ (file?.siblingCount)
            : 1;
    const siblingIndex =
        Number.isInteger(file?.siblingIndex) &&
        /** @type {number} */ (file?.siblingIndex) >= 0 &&
        /** @type {number} */ (file?.siblingIndex) < siblingCount
            ? /** @type {number} */ (file?.siblingIndex)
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
