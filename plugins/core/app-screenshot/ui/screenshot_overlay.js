// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Omasnap-inspired full-viewport screenshot selection overlay for `app-screenshot`.
 *
 * Renders over a frozen pre-captured frame of Stratomicon with:
 * - Four-panel dimmed scrim and bright cutout border with corner brackets
 * - Hairline crosshair guides and pointer-side native-pixel ruler (`X, Y` / `W × H px`)
 * - Smart single-click Tile Window (`[data-window-id]`) capture and drag-region selection
 * - Aspect ratio cycling (`Tab` / `Shift+Tab`, `Shift` 1:1), last-region restore (`R`),
 *   immediate edit handoff toggle (`E` / `A`), full-window capture (`Enter` / `Ctrl+A`),
 *   collapsible `?` shortcut cheat sheet, and lossless native-pixel PNG cropping.
 */

import {
    MIN_SELECTION_EDGE_PX,
    applyAspectConstraint,
    clampViewportRect,
    cycleAspectMode,
    decodeBase64ToBytes,
    encodeUint8ArrayToBase64,
    findHoveredTileRect,
    projectSelectionToImageCrop,
} from "./screenshot_model.js";

const ASPECT_LABELS = Object.freeze({
    "16:9": "16:9",
    "1:1": "1:1",
    "4:3": "4:3",
    free: "Free",
});

const SHORTCUT_ENTRIES = Object.freeze([
    ["Drag", "Select custom region"],
    ["Click tile", "Capture highlighted window"],
    ["Enter / Ctrl+A", "Capture full window"],
    ["Shift + drag", "Lock 1:1 square"],
    ["Tab", "Cycle aspect ratio"],
    ["R", "Restore last region"],
    ["E / A", "Toggle open in editor"],
    ["Esc / Right-click", "Cancel capture"],
]);

/**
 * Collects visible Tile Window rectangles from the live DOM before freezing the viewport.
 * @param {Document} documentObject Live host document.
 * @returns {Array<import("./screenshot_model.js").TileWindowRect>}
 */
export function collectVisibleTileWindowRects(documentObject) {
    /** @type {Array<import("./screenshot_model.js").TileWindowRect>} */
    const results = [];
    if (typeof documentObject?.querySelectorAll !== "function") {
        return results;
    }
    const tileElements = documentObject.querySelectorAll(".tile-window[data-window-id]");
    for (const rawElement of tileElements) {
        const element = /** @type {HTMLElement | null} */ (rawElement);
        if (!element || element.hidden) {
            continue;
        }
        const rect =
            typeof element.getBoundingClientRect === "function"
                ? element.getBoundingClientRect()
                : null;
        if (!rect || rect.width < MIN_SELECTION_EDGE_PX || rect.height < MIN_SELECTION_EDGE_PX) {
            continue;
        }
        const windowId = String(element.getAttribute?.("data-window-id") ?? "").trim();
        const titleNode = element.querySelector?.(".tile-window-title");
        const title = String(titleNode?.textContent ?? "").trim() || windowId || "Window";
        results.push({
            height: Math.round(rect.height),
            title,
            width: Math.round(rect.width),
            windowId,
            x: Math.round(rect.left),
            y: Math.round(rect.top),
        });
    }
    return results;
}

/**
 * Crops a captured PNG image to `cropRect` (native image pixels) on an offscreen `<canvas>`
 * and returns the lossless PNG Base64 payload, zeroing the canvas immediately after encoding.
 * @param {{
 *   cropRect: import("./screenshot_model.js").PixelRect,
 *   documentObject: Document,
 *   globalObject: StratomiconGlobalObject,
 *   sourceImage: HTMLImageElement | null,
 *   sourcePngBase64: string,
 *   sourceWidth: number,
 *   sourceHeight: number,
 * }} options Crop options.
 * @returns {Promise<{ height: number, pngBase64: string, width: number }>}
 */
export async function cropCapturedPngBase64(options) {
    const {
        cropRect,
        documentObject,
        globalObject,
        sourceHeight,
        sourceImage,
        sourcePngBase64,
        sourceWidth,
    } = options;
    const isFullImage =
        cropRect.x === 0 &&
        cropRect.y === 0 &&
        cropRect.width === sourceWidth &&
        cropRect.height === sourceHeight;
    if (isFullImage || !sourceImage) {
        return {
            height: sourceHeight,
            pngBase64: sourcePngBase64,
            width: sourceWidth,
        };
    }

    if (
        sourceImage.complete === false &&
        typeof sourceImage.decode === "function"
    ) {
        try {
            await sourceImage.decode();
        } catch {
            // Continue with drawImage fallback if decode rejects in synthetic environments.
        }
    }

    const canvas = documentObject.createElement("canvas");
    try {
        canvas.width = cropRect.width;
        canvas.height = cropRect.height;
        const canvasContext =
            typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
        if (!canvasContext || typeof canvasContext.drawImage !== "function") {
            return {
                height: sourceHeight,
                pngBase64: sourcePngBase64,
                width: sourceWidth,
            };
        }
        canvasContext.drawImage(
            sourceImage,
            cropRect.x,
            cropRect.y,
            cropRect.width,
            cropRect.height,
            0,
            0,
            cropRect.width,
            cropRect.height
        );
        const croppedBytes = await extractCanvasPngBytes(canvas, globalObject);
        if (croppedBytes !== null && croppedBytes.length > 0) {
            return {
                height: cropRect.height,
                pngBase64: encodeUint8ArrayToBase64(croppedBytes, globalObject),
                width: cropRect.width,
            };
        }
        return {
            height: sourceHeight,
            pngBase64: sourcePngBase64,
            width: sourceWidth,
        };
    } finally {
        canvas.width = 0;
        canvas.height = 0;
    }
}

/**
 * Renders a deterministic structural PNG snapshot of the current Tile Shell layout when native
 * pixel capture (`captureWindowScreenshot`) is unavailable (HTTP server browser / headless tests).
 * @param {Document} documentObject Live document.
 * @param {StratomiconGlobalObject} globalObject Host window/global object.
 * @param {ReadonlyArray<import("./screenshot_model.js").TileWindowRect>} tileRects Visible tile windows.
 * @returns {Promise<{ height: number, pngBase64: string, synthetic: boolean, width: number } | null>}
 */
export async function renderStructuralViewportSnapshot(documentObject, globalObject, tileRects) {
    const viewport = resolveViewportSize(documentObject, globalObject);
    const width = Math.max(1, viewport.width);
    const height = Math.max(1, viewport.height);
    const canvas = documentObject.createElement("canvas");
    try {
        canvas.width = width;
        canvas.height = height;
        const canvasContext =
            typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
        if (!canvasContext || typeof canvasContext.fillRect !== "function") {
            return null;
        }
        const palette = readThemePalette(documentObject, globalObject);
        canvasContext.fillStyle = palette.background;
        canvasContext.fillRect(0, 0, width, height);

        for (const tile of tileRects) {
            canvasContext.fillStyle = palette.surface;
            canvasContext.fillRect(tile.x, tile.y, tile.width, tile.height);
            canvasContext.strokeStyle = palette.border;
            canvasContext.lineWidth = 1;
            canvasContext.strokeRect(tile.x + 0.5, tile.y + 0.5, tile.width - 1, tile.height - 1);
            canvasContext.fillStyle = palette.text;
            canvasContext.font = "600 13px system-ui, -apple-system, sans-serif";
            canvasContext.fillText(tile.title, tile.x + 12, tile.y + 22);
        }

        const pngBytes = await extractCanvasPngBytes(canvas, globalObject);
        if (pngBytes === null || pngBytes.length === 0) {
            return null;
        }
        return {
            height,
            pngBase64: encodeUint8ArrayToBase64(pngBytes, globalObject),
            synthetic: true,
            width,
        };
    } finally {
        canvas.width = 0;
        canvas.height = 0;
    }
}

/**
 * Opens an interactive Omasnap-style full-viewport screenshot selection overlay over `capture`.
 * @param {{
 *   capture: { height: number, pngBase64: string, synthetic?: boolean, width: number },
 *   documentObject: Document,
 *   globalObject: StratomiconGlobalObject,
 *   lastRegion?: import("./screenshot_model.js").PixelRect | null,
 *   onCancel: () => void,
 *   onCommit: (result: {
 *     editImmediately: boolean,
 *     height: number,
 *     pngBase64: string,
 *     region: import("./screenshot_model.js").PixelRect,
 *     width: number,
 *   }) => void,
 *   tileRects: ReadonlyArray<import("./screenshot_model.js").TileWindowRect>,
 * }} options Overlay configuration.
 * @returns {{ dispose: () => void, root: HTMLElement }}
 */
export function openScreenshotSelectionOverlay(options) {
    const { capture, documentObject, globalObject, lastRegion = null, onCancel, onCommit, tileRects } =
        options;
    const viewport = resolveViewportSize(documentObject, globalObject);
    const abortController = new AbortController();
    const signal = abortController.signal;

    let disposed = false;
    let committing = false;
    /** @type {import("./screenshot_model.js").ScreenshotAspectMode} */
    let aspectMode = "free";
    let editAfterCapture = false;
    let shortcutsOpen = false;
    let pointerX = Math.round(viewport.width / 2);
    let pointerY = Math.round(viewport.height / 2);
    /** @type {import("./screenshot_model.js").TileWindowRect | null} */
    let hoveredTile = null;
    /** @type {import("./screenshot_model.js").PixelRect | null} */
    let selectedRect = null;
    /** @type {{ pointerId: number | undefined, startX: number, startY: number } | null} */
    let dragOrigin = null;

    const root = documentObject.createElement("div");
    root.className = "app-screenshot-overlay";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-label", "Screenshot region selection");
    root.tabIndex = 0;

    const frozenImage = documentObject.createElement("img");
    frozenImage.className = "app-screenshot-frozen-bg";
    frozenImage.alt = "";
    frozenImage.draggable = false;
    const backgroundSource = createManagedPngImageUrl(capture.pngBase64, globalObject);
    frozenImage.src = backgroundSource.url;

    const scrimTop = createDiv(documentObject, "app-screenshot-scrim app-screenshot-scrim-top");
    const scrimBottom = createDiv(
        documentObject,
        "app-screenshot-scrim app-screenshot-scrim-bottom"
    );
    const scrimLeft = createDiv(documentObject, "app-screenshot-scrim app-screenshot-scrim-left");
    const scrimRight = createDiv(documentObject, "app-screenshot-scrim app-screenshot-scrim-right");

    const guideHorizontal = createDiv(
        documentObject,
        "app-screenshot-guide app-screenshot-guide-horizontal"
    );
    const guideVertical = createDiv(
        documentObject,
        "app-screenshot-guide app-screenshot-guide-vertical"
    );

    const cutoutBox = createDiv(documentObject, "app-screenshot-cutout");
    cutoutBox.hidden = true;
    for (const corner of ["nw", "ne", "sw", "se"]) {
        const bracket = createDiv(documentObject, `app-screenshot-corner is-${corner}`);
        cutoutBox.appendChild(bracket);
    }

    const hudBadge = createDiv(documentObject, "app-screenshot-hud skit-tabular");
    hudBadge.textContent = "0, 0";

    const controlBar = createDiv(documentObject, "app-screenshot-bar");
    const aspectButton = createBarButton(
        documentObject,
        "aspect",
        `Aspect: ${ASPECT_LABELS[aspectMode]}`,
        "Cycle aspect ratio (Tab)"
    );
    const editToggleButton = createBarButton(
        documentObject,
        "edit-after",
        "Edit after capture",
        "Open directly in Media viewer annotation mode (E)"
    );
    editToggleButton.setAttribute("aria-pressed", "false");
    const fullWindowButton = createBarButton(
        documentObject,
        "full-window",
        "Full window",
        "Capture full Stratomicon window (Enter)"
    );
    const helpButton = createBarButton(
        documentObject,
        "help",
        "?",
        "Toggle keyboard shortcuts (?)"
    );
    helpButton.setAttribute("aria-pressed", "false");
    const cancelButton = createBarButton(
        documentObject,
        "cancel",
        "Cancel",
        "Cancel screenshot capture (Esc)"
    );
    controlBar.append(
        aspectButton,
        editToggleButton,
        fullWindowButton,
        helpButton,
        cancelButton
    );

    const helpCard = buildShortcutsCard(documentObject, capture.synthetic === true);
    helpCard.hidden = true;

    root.append(
        frozenImage,
        scrimTop,
        scrimBottom,
        scrimLeft,
        scrimRight,
        guideHorizontal,
        guideVertical,
        cutoutBox,
        hudBadge,
        controlBar,
        helpCard
    );

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        abortController.abort();
        backgroundSource.revoke();
        frozenImage.removeAttribute("src");
        root.remove();
    };

    const getActivePreviewRect = () => {
        if (selectedRect !== null) {
            return selectedRect;
        }
        if (hoveredTile !== null) {
            return {
                height: hoveredTile.height,
                width: hoveredTile.width,
                x: hoveredTile.x,
                y: hoveredTile.y,
            };
        }
        return null;
    };

    const syncOverlayVisuals = () => {
        if (disposed) {
            return;
        }
        const activeRect = getActivePreviewRect();
        const showGuides = dragOrigin === null;
        guideHorizontal.hidden = !showGuides;
        guideVertical.hidden = !showGuides;
        if (showGuides) {
            guideHorizontal.style.top = `${pointerY}px`;
            guideVertical.style.left = `${pointerX}px`;
        }

        if (activeRect !== null && activeRect.width > 0 && activeRect.height > 0) {
            const clamped = clampViewportRect(activeRect, viewport.width, viewport.height);
            scrimTop.style.top = "0px";
            scrimTop.style.left = "0px";
            scrimTop.style.width = `${viewport.width}px`;
            scrimTop.style.height = `${clamped.y}px`;

            scrimBottom.style.top = `${clamped.y + clamped.height}px`;
            scrimBottom.style.left = "0px";
            scrimBottom.style.width = `${viewport.width}px`;
            scrimBottom.style.height = `${Math.max(0, viewport.height - clamped.y - clamped.height)}px`;

            scrimLeft.style.top = `${clamped.y}px`;
            scrimLeft.style.left = "0px";
            scrimLeft.style.width = `${clamped.x}px`;
            scrimLeft.style.height = `${clamped.height}px`;

            scrimRight.style.top = `${clamped.y}px`;
            scrimRight.style.left = `${clamped.x + clamped.width}px`;
            scrimRight.style.width = `${Math.max(0, viewport.width - clamped.x - clamped.width)}px`;
            scrimRight.style.height = `${clamped.height}px`;

            cutoutBox.hidden = false;
            cutoutBox.style.left = `${clamped.x}px`;
            cutoutBox.style.top = `${clamped.y}px`;
            cutoutBox.style.width = `${clamped.width}px`;
            cutoutBox.style.height = `${clamped.height}px`;
            cutoutBox.classList?.toggle("is-window-target", selectedRect === null && hoveredTile !== null);

            const nativeCrop = projectSelectionToImageCrop(
                clamped,
                viewport.width,
                viewport.height,
                capture.width,
                capture.height
            );
            const prefix =
                selectedRect === null && hoveredTile !== null ? `${hoveredTile.title} · ` : "";
            const aspectSuffix = aspectMode !== "free" ? ` · ${ASPECT_LABELS[aspectMode]}` : "";
            hudBadge.textContent = `${prefix}${nativeCrop.width} × ${nativeCrop.height} px${aspectSuffix}`;
        } else {
            scrimTop.style.top = "0px";
            scrimTop.style.left = "0px";
            scrimTop.style.width = `${viewport.width}px`;
            scrimTop.style.height = `${viewport.height}px`;
            scrimBottom.style.height = "0px";
            scrimLeft.style.width = "0px";
            scrimRight.style.width = "0px";
            cutoutBox.hidden = true;

            const nativeX = Math.round((pointerX / Math.max(1, viewport.width)) * capture.width);
            const nativeY = Math.round((pointerY / Math.max(1, viewport.height)) * capture.height);
            hudBadge.textContent = `${nativeX}, ${nativeY} px`;
        }

        const hudX = Math.min(Math.max(12, pointerX + 16), Math.max(12, viewport.width - 200));
        const hudY = Math.min(Math.max(12, pointerY + 16), Math.max(12, viewport.height - 44));
        hudBadge.style.left = `${hudX}px`;
        hudBadge.style.top = `${hudY}px`;

        aspectButton.textContent = `Aspect: ${ASPECT_LABELS[aspectMode]}`;
        editToggleButton.classList?.toggle("is-active", editAfterCapture);
        editToggleButton.setAttribute("aria-pressed", editAfterCapture ? "true" : "false");
        helpButton.classList?.toggle("is-active", shortcutsOpen);
        helpButton.setAttribute("aria-pressed", shortcutsOpen ? "true" : "false");
        helpCard.hidden = !shortcutsOpen;
    };

    const commitRegion = async (regionRect) => {
        if (disposed || committing) {
            return;
        }
        committing = true;
        const clampedRegion = clampViewportRect(regionRect, viewport.width, viewport.height);
        const effectiveRegion =
            clampedRegion.width >= MIN_SELECTION_EDGE_PX &&
            clampedRegion.height >= MIN_SELECTION_EDGE_PX
                ? clampedRegion
                : { height: viewport.height, width: viewport.width, x: 0, y: 0 };
        const nativeCrop = projectSelectionToImageCrop(
            effectiveRegion,
            viewport.width,
            viewport.height,
            capture.width,
            capture.height
        );
        const cropped = await cropCapturedPngBase64({
            cropRect: nativeCrop,
            documentObject,
            globalObject,
            sourceHeight: capture.height,
            sourceImage: frozenImage,
            sourcePngBase64: capture.pngBase64,
            sourceWidth: capture.width,
        });
        if (disposed) {
            return;
        }
        const editImmediately = editAfterCapture;
        dispose();
        onCommit({
            editImmediately,
            height: cropped.height,
            pngBase64: cropped.pngBase64,
            region: effectiveRegion,
            width: cropped.width,
        });
    };

    const cancelOverlay = () => {
        if (disposed) {
            return;
        }
        dispose();
        onCancel();
    };

    const stopControlEvent = (event) => {
        event.stopPropagation();
    };
    controlBar.addEventListener("pointerdown", stopControlEvent, { signal });
    helpCard.addEventListener("pointerdown", stopControlEvent, { signal });

    aspectButton.addEventListener(
        "click",
        () => {
            aspectMode = cycleAspectMode(aspectMode, false);
            syncOverlayVisuals();
        },
        { signal }
    );
    editToggleButton.addEventListener(
        "click",
        () => {
            editAfterCapture = !editAfterCapture;
            syncOverlayVisuals();
        },
        { signal }
    );
    fullWindowButton.addEventListener(
        "click",
        () => {
            void commitRegion({ height: viewport.height, width: viewport.width, x: 0, y: 0 });
        },
        { signal }
    );
    helpButton.addEventListener(
        "click",
        () => {
            shortcutsOpen = !shortcutsOpen;
            syncOverlayVisuals();
        },
        { signal }
    );
    cancelButton.addEventListener("click", cancelOverlay, { signal });

    root.addEventListener(
        "pointerdown",
        (event) => {
            const pointerEvent = /** @type {PointerEvent} */ (event);
            if (disposed || committing) {
                return;
            }
            if (pointerEvent.button !== 0) {
                pointerEvent.preventDefault();
                cancelOverlay();
                return;
            }
            pointerEvent.preventDefault();
            pointerX = Math.round(pointerEvent.clientX ?? 0);
            pointerY = Math.round(pointerEvent.clientY ?? 0);
            dragOrigin = {
                pointerId: pointerEvent.pointerId,
                startX: pointerX,
                startY: pointerY,
            };
            selectedRect = null;
            if (
                pointerEvent.pointerId !== undefined &&
                typeof root.setPointerCapture === "function"
            ) {
                try {
                    root.setPointerCapture(pointerEvent.pointerId);
                } catch {
                    // Ignore synthetic test pointer capture failures.
                }
            }
            syncOverlayVisuals();
        },
        { signal }
    );

    root.addEventListener(
        "pointermove",
        (event) => {
            const pointerEvent = /** @type {PointerEvent} */ (event);
            if (disposed || committing) {
                return;
            }
            pointerX = Math.round(pointerEvent.clientX ?? 0);
            pointerY = Math.round(pointerEvent.clientY ?? 0);
            if (dragOrigin !== null) {
                const candidate = applyAspectConstraint(
                    dragOrigin.startX,
                    dragOrigin.startY,
                    pointerX,
                    pointerY,
                    aspectMode,
                    Boolean(pointerEvent.shiftKey)
                );
                selectedRect = clampViewportRect(candidate, viewport.width, viewport.height);
            } else {
                hoveredTile = findHoveredTileRect(tileRects, pointerX, pointerY);
            }
            syncOverlayVisuals();
        },
        { signal }
    );

    root.addEventListener(
        "pointerup",
        (event) => {
            const pointerEvent = /** @type {PointerEvent} */ (event);
            if (disposed || committing || dragOrigin === null) {
                return;
            }
            const origin = dragOrigin;
            dragOrigin = null;
            if (
                origin.pointerId !== undefined &&
                typeof root.releasePointerCapture === "function"
            ) {
                try {
                    root.releasePointerCapture(origin.pointerId);
                } catch {
                    // Ignore synthetic test pointer release failures.
                }
            }
            pointerX = Math.round(pointerEvent.clientX ?? origin.startX);
            pointerY = Math.round(pointerEvent.clientY ?? origin.startY);
            const dragDistance = Math.hypot(pointerX - origin.startX, pointerY - origin.startY);
            if (
                dragDistance >= MIN_SELECTION_EDGE_PX &&
                selectedRect !== null &&
                selectedRect.width >= MIN_SELECTION_EDGE_PX &&
                selectedRect.height >= MIN_SELECTION_EDGE_PX
            ) {
                void commitRegion(selectedRect);
                return;
            }
            const clickedTile = findHoveredTileRect(tileRects, pointerX, pointerY);
            if (clickedTile !== null) {
                void commitRegion({
                    height: clickedTile.height,
                    width: clickedTile.width,
                    x: clickedTile.x,
                    y: clickedTile.y,
                });
                return;
            }
            void commitRegion({ height: viewport.height, width: viewport.width, x: 0, y: 0 });
        },
        { signal }
    );

    root.addEventListener(
        "pointercancel",
        (event) => {
            const pointerEvent = /** @type {PointerEvent} */ (event);
            if (dragOrigin === null) {
                return;
            }
            const origin = dragOrigin;
            dragOrigin = null;
            selectedRect = null;
            if (
                origin.pointerId !== undefined &&
                typeof root.releasePointerCapture === "function"
            ) {
                try {
                    root.releasePointerCapture(origin.pointerId);
                } catch {
                    // Ignore synthetic pointer capture release failures.
                }
            }
            if (pointerEvent.pointerId === undefined || pointerEvent.pointerId === origin.pointerId) {
                syncOverlayVisuals();
            }
        },
        { signal }
    );

    root.addEventListener(
        "contextmenu",
        (event) => {
            event.preventDefault();
            cancelOverlay();
        },
        { signal }
    );

    documentObject.addEventListener(
        "keydown",
        (event) => {
            const keyboardEvent = /** @type {KeyboardEvent} */ (event);
            if (disposed || committing) {
                return;
            }
            const key = keyboardEvent.key;
            const lower = key.toLowerCase();
            if (key === "Escape") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                cancelOverlay();
                return;
            }
            if ((keyboardEvent.ctrlKey || keyboardEvent.metaKey) && lower === "a") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                void commitRegion({ height: viewport.height, width: viewport.width, x: 0, y: 0 });
                return;
            }
            if (key === "Enter") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                const targetRect = selectedRect ?? {
                    height: viewport.height,
                    width: viewport.width,
                    x: 0,
                    y: 0,
                };
                void commitRegion(targetRect);
                return;
            }
            if (key === "Tab") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                aspectMode = cycleAspectMode(aspectMode, Boolean(keyboardEvent.shiftKey));
                syncOverlayVisuals();
                return;
            }
            if (lower === "r" && lastRegion !== null) {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                selectedRect = clampViewportRect(lastRegion, viewport.width, viewport.height);
                syncOverlayVisuals();
                return;
            }
            if (lower === "e" || lower === "a") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                editAfterCapture = !editAfterCapture;
                syncOverlayVisuals();
                return;
            }
            if (key === "?") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                shortcutsOpen = !shortcutsOpen;
                syncOverlayVisuals();
            }
        },
        { capture: true, signal }
    );

    const mountTarget = documentObject.body ?? documentObject.documentElement;
    mountTarget?.appendChild(root);
    syncOverlayVisuals();
    root.focus?.();

    return { dispose, root };
}

function buildShortcutsCard(documentObject, isSyntheticFallback) {
    const card = createDiv(documentObject, "app-screenshot-help-card");
    const heading = createDiv(documentObject, "app-screenshot-help-title");
    heading.textContent = "Screenshot shortcuts";
    card.appendChild(heading);

    const list = documentObject.createElement("dl");
    list.className = "app-screenshot-help-list";
    for (const [shortcut, description] of SHORTCUT_ENTRIES) {
        const term = documentObject.createElement("dt");
        const kbd = documentObject.createElement("kbd");
        kbd.className = "skit-kbd";
        kbd.textContent = shortcut;
        term.appendChild(kbd);
        const detail = documentObject.createElement("dd");
        detail.textContent = description;
        list.append(term, detail);
    }
    card.appendChild(list);

    if (isSyntheticFallback) {
        const note = documentObject.createElement("p");
        note.className = "app-screenshot-help-note";
        note.textContent = "Browser mode captures structural layout preview; desktop app captures exact pixels.";
        card.appendChild(note);
    }
    return card;
}

function createBarButton(documentObject, action, label, title) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "app-screenshot-bar-btn";
    button.setAttribute("data-action", action);
    button.title = title;
    button.textContent = label;
    return button;
}

function createDiv(documentObject, className) {
    const element = documentObject.createElement("div");
    element.className = className;
    return element;
}

function createManagedPngImageUrl(pngBase64, globalObject) {
    const BlobCtor = /** @type {typeof Blob | undefined} */ (globalObject?.Blob ?? globalThis.Blob);
    const urlBridge = /** @type {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | undefined} */ (
        globalObject?.URL ?? globalThis.URL
    );
    if (
        typeof BlobCtor === "function" &&
        typeof urlBridge?.createObjectURL === "function"
    ) {
        const bytes = decodeBase64ToBytes(pngBase64, globalObject);
        if (bytes !== null && bytes.length > 0) {
            const blobUrl = urlBridge.createObjectURL(
                new BlobCtor([/** @type {BlobPart} */ (bytes)], { type: "image/png" })
            );
            return {
                revoke: () => {
                    try {
                        urlBridge.revokeObjectURL?.(blobUrl);
                    } catch {
                        // Ignore synthetic URL revocation failures.
                    }
                },
                url: blobUrl,
            };
        }
    }
    return {
        revoke: () => {},
        url: `data:image/png;base64,${pngBase64}`,
    };
}

async function extractCanvasPngBytes(canvas, globalObject) {
    if (typeof canvas.toBlob === "function") {
        const blob = await new Promise((resolve) => {
            canvas.toBlob((result) => resolve(result), "image/png");
        });
        if (blob && typeof blob.arrayBuffer === "function") {
            return new Uint8Array(await blob.arrayBuffer());
        }
    }
    if (typeof canvas.toDataURL === "function") {
        const dataUrl = canvas.toDataURL("image/png");
        const prefix = "data:image/png;base64,";
        if (typeof dataUrl === "string" && dataUrl.startsWith(prefix)) {
            return decodeBase64ToBytes(dataUrl.slice(prefix.length), globalObject);
        }
    }
    return null;
}

function readThemePalette(documentObject, globalObject) {
    const fallback = {
        background: "#11161f",
        border: "#2c3547",
        surface: "#181e29",
        text: "#e5ecf6",
    };
    if (
        typeof globalObject?.getComputedStyle !== "function" ||
        !documentObject?.documentElement
    ) {
        return fallback;
    }
    try {
        const computed = globalObject.getComputedStyle(documentObject.documentElement);
        const readVar = (name, defaultValue) => {
            const value = String(computed.getPropertyValue(name) ?? "").trim();
            return value.length > 0 ? value : defaultValue;
        };
        return {
            background: readVar("--bg", fallback.background),
            border: readVar("--border", fallback.border),
            surface: readVar("--surface", fallback.surface),
            text: readVar("--text", fallback.text),
        };
    } catch {
        return fallback;
    }
}

function resolveViewportSize(documentObject, globalObject) {
    const width = Math.max(
        1,
        Math.round(
            Number(
                globalObject?.innerWidth ??
                    documentObject?.documentElement?.clientWidth ??
                    1280
            ) || 1280
        )
    );
    const height = Math.max(
        1,
        Math.round(
            Number(
                globalObject?.innerHeight ??
                    documentObject?.documentElement?.clientHeight ??
                    800
            ) || 800
        )
    );
    return { height, width };
}
