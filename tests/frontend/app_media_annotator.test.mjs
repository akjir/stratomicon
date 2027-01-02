// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and DOM integration tests for `app-media`'s non-destructive image annotation subsystem:
 * - Pure vector annotation model (`image_annotator_model.js`)
 * - Canvas 2D overlay renderer and lossless PNG exporter (`image_annotator_renderer.js`)
 * - Interactive annotation controller and image viewport integration (`image_viewport.js`)
 * - Multi-window `media_viewer_workspace.js` `mode: "edit"` handoff and unsaved-close guard
 */

import assert from "node:assert/strict";
import test from "node:test";

import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import {
    ANNOTATION_COLOR_PRESETS,
    DEFAULT_ANNOTATION_COLOR,
    MAX_ANNOTATION_LAYERS,
    buildAnnotatedCopyPath,
    buildEightBoxHandles,
    clampCropRect,
    constrainLineAngle,
    constrainSquareRect,
    createAnnotationDocument,
    hitTestHandleList,
    hitTestLayer,
    normalizeAnnotationColor,
    resizeLayerByHandle,
    resizeRectByHandle,
    translateLayer,
} from "../../plugins/core/app-media/ui/image_annotator_model.js";
import {
    exportAnnotatedPngBytes,
    releaseAnnotatorScratchCanvas,
    renderAnnotationOverlay,
} from "../../plugins/core/app-media/ui/image_annotator_renderer.js";
import { createManagedImageLoader } from "../../plugins/core/app-media/ui/image_source_loader.js";
import { createImageViewportController } from "../../plugins/core/app-media/ui/image_viewport.js";
import {
    MAX_MEDIA_CANVAS_DIMENSION,
    MAX_MEDIA_CANVAS_PIXELS,
} from "../../plugins/core/app-media/ui/media_security.js";
import { createMediaViewerWorkspaceController } from "../../plugins/core/app-media/ui/media_viewer_workspace.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

const SYNTHETIC_PNG_BYTES = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const SYNTHETIC_PNG_BASE64 = Buffer.from(SYNTHETIC_PNG_BYTES).toString("base64");

function createRecordingCanvasContext(canvas) {
    /** @type {Array<string>} */
    const ops = [];
    return {
        arc() {
            ops.push("arc");
        },
        beginPath() {
            ops.push("beginPath");
        },
        canvas,
        clearRect() {
            ops.push("clearRect");
        },
        closePath() {
            ops.push("closePath");
        },
        drawImage() {
            ops.push("drawImage");
        },
        ellipse() {
            ops.push("ellipse");
        },
        fill() {
            ops.push("fill");
        },
        fillRect() {
            ops.push("fillRect");
        },
        fillStyle: "",
        fillText() {
            ops.push("fillText");
        },
        font: "",
        globalAlpha: 1,
        imageSmoothingEnabled: true,
        lineCap: "butt",
        lineJoin: "miter",
        lineTo() {
            ops.push("lineTo");
        },
        lineWidth: 1,
        measureText(text) {
            return { width: String(text).length * 10 };
        },
        moveTo() {
            ops.push("moveTo");
        },
        ops,
        quadraticCurveTo() {
            ops.push("quadraticCurveTo");
        },
        rect() {
            ops.push("rect");
        },
        restore() {
            ops.push("restore");
        },
        save() {
            ops.push("save");
        },
        scale() {
            ops.push("scale");
        },
        setLineDash() {
            ops.push("setLineDash");
        },
        stroke() {
            ops.push("stroke");
        },
        strokeRect() {
            ops.push("strokeRect");
        },
        strokeStyle: "",
        strokeText() {
            ops.push("strokeText");
        },
        textAlign: "left",
        textBaseline: "alphabetic",
        translate() {
            ops.push("translate");
        },
    };
}

function createCanvasEnabledDocument() {
    const doc = createMockDocument();
    const originalCreateElement = doc.createElement.bind(doc);
    /** @type {Array<{ element: any, context: ReturnType<typeof createRecordingCanvasContext> }>} */
    const createdCanvases = [];

    doc.createElement = (tagName) => {
        const element = originalCreateElement(tagName);
        if (String(tagName).toLowerCase() === "canvas") {
            const context = createRecordingCanvasContext(element);
            element.width = 0;
            element.height = 0;
            element.getContext = (kind) => (kind === "2d" ? context : null);
            element.getBoundingClientRect = () => ({
                height: 400,
                left: 0,
                top: 0,
                width: 800,
            });
            element.toBlob = (callback) => {
                callback(new Blob([SYNTHETIC_PNG_BYTES], { type: "image/png" }));
            };
            element.toDataURL = () => `data:image/png;base64,${SYNTHETIC_PNG_BASE64}`;
            createdCanvases.push({ context, element });
        }
        return element;
    };

    return { createdCanvases, doc };
}

function dispatchPointer(element, type, coords) {
    let defaultPrevented = false;
    let propagationStopped = false;
    element.dispatchEvent({
        button: coords.button ?? 0,
        clientX: coords.clientX ?? 0,
        clientY: coords.clientY ?? 0,
        get defaultPrevented() {
            return defaultPrevented;
        },
        pointerId: coords.pointerId ?? 1,
        preventDefault() {
            defaultPrevented = true;
        },
        shiftKey: Boolean(coords.shiftKey),
        stopPropagation() {
            propagationStopped = true;
        },
        target: element,
        type,
    });
    return { defaultPrevented, propagationStopped };
}

function dispatchKey(element, key, modifiers = {}) {
    let defaultPrevented = false;
    let propagationStopped = false;
    element.dispatchEvent({
        altKey: Boolean(modifiers.altKey),
        ctrlKey: Boolean(modifiers.ctrlKey),
        get defaultPrevented() {
            return defaultPrevented;
        },
        key,
        metaKey: Boolean(modifiers.metaKey),
        preventDefault() {
            defaultPrevented = true;
        },
        shiftKey: Boolean(modifiers.shiftKey),
        stopPropagation() {
            propagationStopped = true;
        },
        target: modifiers.target ?? element,
        type: "keydown",
    });
    return { defaultPrevented, propagationStopped };
}

async function flushMicrotasks() {
    await new Promise((resolve) => setTimeout(resolve, 0));
}

test("buildAnnotatedCopyPath produces collision-free sibling PNG paths without overwriting original", () => {
    assert.equal(
        buildAnnotatedCopyPath(["Screenshots/shot-1.png"], "Screenshots/shot-1.png"),
        "Screenshots/shot-1-annotated.png"
    );
    assert.equal(
        buildAnnotatedCopyPath(
            ["Screenshots/shot-1.png", "Screenshots/shot-1-annotated.png"],
            "Screenshots/shot-1.png"
        ),
        "Screenshots/shot-1-annotated-2.png"
    );
    assert.equal(
        buildAnnotatedCopyPath(
            [
                "Screenshots/shot-1.png",
                "screenshots/shot-1-annotated.PNG",
                "Screenshots/shot-1-annotated-2.png",
            ],
            "Screenshots/shot-1.png"
        ),
        "Screenshots/shot-1-annotated-3.png"
    );
    assert.equal(
        buildAnnotatedCopyPath(
            ["Screenshots/shot-1-annotated.png"],
            "Screenshots/shot-1-annotated.png"
        ),
        "Screenshots/shot-1-annotated-2.png"
    );
    assert.equal(buildAnnotatedCopyPath(["photo.jpg"], "photo.jpg"), "photo-annotated.png");
});

test("createAnnotationDocument manages undo/redo, numbered markers, duplication, crop, and layer caps", () => {
    const doc = createAnnotationDocument();
    assert.equal(doc.isDirty(), false);
    assert.equal(doc.canUndo(), false);
    assert.equal(doc.canRedo(), false);

    const arrow = doc.addLayer({
        color: "#0A84FF",
        strokeWidth: 4,
        style: "standard",
        type: "arrow",
        x1: 10,
        x2: 120,
        y1: 20,
        y2: 90,
    });
    assert.ok(arrow !== null);
    assert.equal(arrow.color, "#0a84ff");
    assert.equal(doc.isDirty(), true);
    assert.equal(doc.canUndo(), true);

    const markerOne = doc.addLayer({ color: "#ff375f", size: 16, type: "marker", x: 50, y: 60 });
    const markerTwo = doc.addLayer({ color: "#ff375f", size: 16, type: "marker", x: 90, y: 60 });
    assert.equal(markerOne?.number, 1);
    assert.equal(markerTwo?.number, 2);

    const duplicated = doc.duplicateSelected(markerOne.id, 800, 600);
    assert.equal(duplicated?.number, 3);
    assert.equal(duplicated?.x, 68);
    assert.equal(doc.getLayers().length, 4);

    assert.equal(doc.undo(), true);
    assert.equal(doc.getLayers().length, 3);
    assert.equal(doc.canRedo(), true);

    assert.equal(doc.redo(), true);
    assert.equal(doc.getLayers().length, 4);

    const crop = doc.setCrop({ height: 200, width: 300, x: 40, y: 30 }, 800, 600);
    assert.equal(crop?.width, 300);
    assert.equal(crop?.height, 200);
    assert.equal(doc.getCrop()?.x, 40);

    doc.markClean();
    assert.equal(doc.isDirty(), false);

    assert.equal(doc.clearAll(), true);
    assert.equal(doc.getLayers().length, 0);
    assert.equal(doc.getCrop() === null, true);

    doc.reset();
    for (let index = 0; index < MAX_ANNOTATION_LAYERS + 5; index += 1) {
        doc.addLayer({ color: "#ff375f", type: "marker", x: 10, y: 10 });
    }
    assert.equal(doc.getLayers().length, MAX_ANNOTATION_LAYERS);
});

test("geometry helpers constrain angles, squares, crop bounds, handle resizing, and hit-testing", () => {
    const snapped = constrainLineAngle(0, 0, 98, 8);
    assert.equal(snapped.y, 0);
    assert.ok(snapped.x >= 95);

    const square = constrainSquareRect(100, 100, 140, 190);
    assert.equal(square.width, 90);
    assert.equal(square.height, 90);

    assert.equal(clampCropRect({ height: 3, width: 3, x: 10, y: 10 }, 200, 200), null);
    const clamped = clampCropRect({ height: 500, width: 500, x: 150, y: 150 }, 200, 200);
    assert.equal(clamped?.x, 150);
    assert.equal(clamped?.width, 50);

    const handles = buildEightBoxHandles({ height: 100, width: 200, x: 10, y: 20 });
    assert.equal(hitTestHandleList(handles, 210, 120, 8)?.id, "se");

    const resizedRect = resizeRectByHandle({ height: 100, width: 200, x: 10, y: 20 }, "se", 310, 170, true);
    assert.equal(Math.round(resizedRect.width / resizedRect.height), 2);

    const rectLayer = {
        color: "#ff375f",
        filled: false,
        height: 100,
        id: "r1",
        strokeWidth: 4,
        type: /** @type {"rect"} */ ("rect"),
        width: 100,
        x: 50,
        y: 50,
    };
    const resizedLayer = resizeLayerByHandle(rectLayer, "e", 210, 80, false);
    assert.equal(resizedLayer.width, 160);

    const moved = translateLayer(rectLayer, 15, -10);
    assert.equal(moved.x, 65);
    assert.equal(moved.y, 40);

    assert.equal(hitTestLayer([rectLayer], 50, 80, 6)?.id, "r1");
    assert.equal(hitTestLayer([rectLayer], 100, 100, 6), null);
    assert.equal(
        hitTestLayer([{ ...rectLayer, filled: true }], 100, 100, 6)?.id,
        "r1"
    );

    assert.equal(normalizeAnnotationColor("not-a-color"), DEFAULT_ANNOTATION_COLOR);
    assert.equal(normalizeAnnotationColor("#30D158"), "#30d158");
});

test("renderAnnotationOverlay and exportAnnotatedPngBytes render all tools and zero export canvas", async () => {
    const { createdCanvases, doc } = createCanvasEnabledDocument();
    const overlayCanvas = doc.createElement("canvas");
    overlayCanvas.width = 800;
    overlayCanvas.height = 400;
    const ctx = overlayCanvas.getContext("2d");

    const sourceImage = doc.createElement("img");
    sourceImage.naturalWidth = 800;
    sourceImage.naturalHeight = 400;

    const layers = [
        { color: "#ff375f", id: "1", strokeWidth: 4, style: "standard", type: "arrow", x1: 10, x2: 80, y1: 10, y2: 60 },
        { color: "#0a84ff", id: "2", strokeWidth: 4, style: "curved", type: "arrow", x1: 10, x2: 120, y1: 90, y2: 140 },
        { color: "#30d158", id: "3", strokeWidth: 4, style: "double", type: "arrow", x1: 20, x2: 140, y1: 160, y2: 160 },
        { color: "#ff9f0a", id: "4", strokeWidth: 3, type: "line", x1: 5, x2: 55, y1: 200, y2: 240 },
        { color: "#bf5af2", filled: true, height: 60, id: "5", strokeWidth: 3, type: "rect", width: 90, x: 200, y: 20 },
        { color: "#ffd60a", filled: false, height: 50, id: "6", strokeWidth: 3, type: "ellipse", width: 80, x: 320, y: 20 },
        { color: "#111827", id: "7", points: [{ x: 10, y: 10 }, { x: 25, y: 30 }, { x: 40, y: 15 }], strokeWidth: 3, type: "freehand" },
        { color: "#ffd60a", id: "8", points: [{ x: 60, y: 60 }, { x: 180, y: 60 }], strokeWidth: 4, type: "highlighter" },
        { color: "#ff375f", id: "9", number: 1, size: 16, type: "marker", x: 450, y: 80 },
        { color: "#ff375f", fontSize: 18, id: "10", style: "pill", text: "Check here", type: "text", x: 480, y: 60 },
        { color: "#ffffff", fontSize: 18, id: "11", style: "outlined", text: "Note", type: "text", x: 480, y: 120 },
        { blockSize: 12, color: "#111827", height: 40, id: "12", style: "pixelate", type: "redact", width: 80, x: 200, y: 180 },
        { blockSize: 12, color: "#111827", height: 30, id: "13", style: "solid", type: "redact", width: 60, x: 300, y: 180 },
    ];

    renderAnnotationOverlay(ctx, {
        activeTool: "select",
        crop: { height: 300, width: 600, x: 50, y: 40 },
        documentObject: doc,
        draftCrop: null,
        draftLayer: null,
        layers: /** @type {any} */ (layers),
        naturalHeight: 400,
        naturalWidth: 800,
        scaleX: 1,
        scaleY: 1,
        selectedLayerId: "5",
        sourceImage,
    });
    assert.ok(ctx.ops.includes("clearRect"));
    assert.ok(ctx.ops.includes("fillText"));
    assert.ok(ctx.ops.includes("quadraticCurveTo"));

    const pngBytes = await exportAnnotatedPngBytes(
        doc,
        sourceImage,
        { crop: { height: 200, width: 400, x: 20, y: 20 }, layers: /** @type {any} */ (layers) },
        { globalObject: globalThis }
    );
    assert.ok(pngBytes instanceof Uint8Array);
    assert.equal(pngBytes.length, SYNTHETIC_PNG_BYTES.length);

    // Every temporary export/sample canvas must be zeroed in finally.
    const exportCanvas = createdCanvases[createdCanvases.length - 1]?.element;
    assert.equal(exportCanvas.width, 0);
    assert.equal(exportCanvas.height, 0);
});

test("image viewport annotator saves collision-free sibling copy, copies PNG natively, and guards dirty exit", async (t) => {
    const { doc } = createCanvasEnabledDocument();
    const container = doc.createElement("div");
    /** @type {Array<{ path: string, base64: string }>} */
    const savedBinaryFiles = [];
    /** @type {Array<string>} */
    const writtenClipboardImages = [];
    /** @type {Array<boolean>} */
    const dirtyEvents = [];
    /** @type {Array<string>} */
    const savedCallbackPaths = [];
    /** @type {Array<{ message: string, tone: string }>} */
    const notifications = [];
    let confirmResult = false;
    let confirmCallCount = 0;

    const controller = createImageViewportController({
        container,
        documentObject: doc,
        file: {
            fileName: "capture.png",
            mimeType: "image/png",
            relativePath: "Screenshots/capture.png",
            sizeBytes: 2048,
            sourceKind: "vault",
        },
        files: /** @type {any} */ ({
            async createBinaryVaultFile(relativePath, bytesBase64) {
                savedBinaryFiles.push({ base64: bytesBase64, path: relativePath });
                return { relativePath };
            },
        }),
        getExistingVaultPaths: () => [
            "Screenshots/capture.png",
            "Screenshots/capture-annotated.png",
        ],
        globalObject: /** @type {any} */ ({
            Blob,
            URL,
            atob: globalThis.atob,
            btoa: globalThis.btoa,
            devicePixelRatio: 1,
        }),
        onAnnotatedCopySaved: (createdPath) => savedCallbackPaths.push(createdPath),
        onDirtyChange: (dirty) => dirtyEvents.push(dirty),
        shell: /** @type {any} */ ({
            clipboard: {
                async writeImage(pngBase64) {
                    writtenClipboardImages.push(pngBase64);
                    return true;
                },
            },
            getVaultEpoch: () => 1,
            notify(message, tone = "info") {
                notifications.push({ message, tone });
            },
            async showConfirm() {
                confirmCallCount += 1;
                return confirmResult;
            },
        }),
        transport: /** @type {any} */ ({
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        }),
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());

    // Simulate image load.
    controller.elements.image.naturalWidth = 800;
    controller.elements.image.naturalHeight = 400;
    controller.elements.image.getBoundingClientRect = () => ({
        height: 400,
        left: 0,
        top: 0,
        width: 800,
    });
    controller.elements.image.dispatchEvent({ type: "load" });

    // In view mode, Copy prefers native shell.clipboard.writeImage.
    controller.elements.copyImageButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(writtenClipboardImages.length, 1);
    assert.equal(writtenClipboardImages[0], SYNTHETIC_PNG_BASE64);

    // Enter annotate mode via shortcut A; rotation resets and is disabled.
    dispatchKey(controller.elements.shell, "r");
    assert.equal(controller.getState().rotationDegrees, 90);
    dispatchKey(controller.elements.shell, "a");
    assert.equal(controller.isAnnotating(), true);
    assert.equal(controller.getState().rotationDegrees, 0);
    assert.equal(controller.elements.rotateCwButton.disabled, true);
    assert.equal(controller.elements.annotatorToolbarHost.hidden, false);

    const annotator = controller.getAnnotatorController();
    assert.ok(annotator !== null);

    // Draw an arrow using pointer gestures.
    dispatchPointer(annotator.elements.overlayCanvas, "pointerdown", { clientX: 50, clientY: 60 });
    dispatchPointer(annotator.elements.overlayCanvas, "pointermove", { clientX: 250, clientY: 160 });
    dispatchPointer(annotator.elements.overlayCanvas, "pointerup", { clientX: 250, clientY: 160 });
    assert.equal(annotator.doc.getLayers().length, 1);
    assert.equal(annotator.isDirty(), true);
    assert.equal(dirtyEvents[dirtyEvents.length - 1], true);

    // Switch color via numeric key 4 (#30d158) and place a numbered marker via tool shortcut C.
    dispatchKey(controller.elements.shell, "4");
    dispatchKey(controller.elements.shell, "c");
    dispatchPointer(annotator.elements.overlayCanvas, "pointerdown", { clientX: 300, clientY: 120 });
    assert.equal(annotator.doc.getLayers().length, 2);
    assert.equal(annotator.doc.getLayers()[1].color, ANNOTATION_COLOR_PRESETS[3]);
    assert.equal(annotator.doc.getLayers()[1].number, 1);

    // Undo and redo via Ctrl+Z / Ctrl+Shift+Z.
    dispatchKey(controller.elements.shell, "z", { ctrlKey: true });
    assert.equal(annotator.doc.getLayers().length, 1);
    dispatchKey(controller.elements.shell, "z", { ctrlKey: true, shiftKey: true });
    assert.equal(annotator.doc.getLayers().length, 2);

    // Pressing Escape twice rapidly while dirty prompts confirm only once; cancelling keeps annotate mode open.
    confirmResult = false;
    dispatchKey(controller.elements.shell, "Escape");
    dispatchKey(controller.elements.shell, "Escape");
    await flushMicrotasks();
    assert.equal(confirmCallCount, 1);
    assert.equal(controller.isAnnotating(), true);

    // Save & copy writes collision-safe sibling copy without overwriting original, clears dirty, and copies PNG.
    annotator.elements.toolbar.saveAndCopyButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(savedBinaryFiles.length, 1);
    assert.equal(savedBinaryFiles[0].path, "Screenshots/capture-annotated-2.png");
    assert.equal(savedBinaryFiles[0].base64, SYNTHETIC_PNG_BASE64);
    assert.equal(savedCallbackPaths[0], "Screenshots/capture-annotated-2.png");
    assert.equal(writtenClipboardImages.length, 2);
    assert.equal(annotator.isDirty(), false);
    assert.equal(dirtyEvents[dirtyEvents.length - 1], false);
    assert.ok(notifications.some((entry) => entry.message.includes("capture-annotated-2.png")));

    // Exit cleanly without prompting once clean.
    annotator.elements.toolbar.doneButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(controller.isAnnotating(), false);
    assert.equal(controller.elements.annotatorToolbarHost.hidden, true);
    assert.equal(controller.elements.rotateCwButton.disabled, false);
});

test("media viewer workspace honors launchParams mode='edit', openVaultFile mode='edit', and onBeforeClose dirty guard", async (t) => {
    const { doc } = createCanvasEnabledDocument();
    /** @type {Array<boolean>} */
    const dirtyValues = [];
    /** @type {Array<() => Promise<boolean> | boolean>} */
    const beforeCloseGuards = [];
    let confirmCloseResult = false;

    const workspace = createMediaViewerWorkspaceController({
        context: /** @type {any} */ ({
            files: {
                async createBinaryVaultFile(relativePath) {
                    return { relativePath };
                },
            },
            shell: {
                clipboard: { async writeImage() { return true; } },
                getVaultEpoch: () => 1,
                notify() {},
                async showConfirm() {
                    return confirmCloseResult;
                },
            },
            transport: {
                resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
                async listVaultFiles() {
                    return [
                        {
                            fileName: "shot.png",
                            isHidden: false,
                            isNom: false,
                            mimeType: "image/png",
                            relativePath: "Screenshots/shot.png",
                            sizeBytes: 1024,
                        },
                    ];
                },
            },
            ui: STRATOMICON_UI,
        }),
        documentObject: doc,
        getPreferences: () => ({
            audioAutoAdvance: false,
            audioAutoplay: false,
            audioLoop: false,
            audioMuted: false,
            audioResumePosition: true,
            defaultBackdrop: "theme",
            defaultFitMode: "fit",
            pixelatedRendering: false,
            videoAutoAdvance: false,
            videoAutoplay: false,
            videoLoop: false,
            videoMuted: false,
            videoResumePosition: true,
        }),
        globalObject: /** @type {any} */ ({
            Blob,
            URL,
            atob: globalThis.atob,
            btoa: globalThis.btoa,
            devicePixelRatio: 1,
        }),
        onStateChanged() {},
    });
    t.after(() => workspace.dispose());

    const container = doc.createElement("div");
    const unmount = workspace.mount(
        /** @type {any} */ ({
            container,
            launchParams: {
                mode: "edit",
                relativePath: "Screenshots/shot.png",
            },
            restoredState: null,
            signal: null,
            windowId: "win-1",
            windowShell: {
                onBeforeClose(guard) {
                    beforeCloseGuards.push(guard);
                    return () => {};
                },
                onCaptureCloseState() {
                    return () => {};
                },
                setDirty(flag) {
                    dirtyValues.push(Boolean(flag));
                },
                setHeaderBadge() {},
                setSubtitle() {},
                setTitle() {},
            },
        })
    );
    t.after(() => unmount());

    await flushMicrotasks();
    const img = container.querySelector("img");
    assert.ok(img !== null);
    img.naturalWidth = 640;
    img.naturalHeight = 360;
    img.getBoundingClientRect = () => ({ height: 360, left: 0, top: 0, width: 640 });
    img.dispatchEvent({ type: "load" });

    // Annotation toolbar should automatically appear because launchParams.mode === "edit".
    const overlayCanvas = container.querySelector(".media-annotator-canvas");
    assert.ok(overlayCanvas !== null);
    const toolbarHost = container.querySelector(".media-annotator-toolbar-host");
    assert.equal(toolbarHost?.hidden, false);

    // Draw one annotation so pane becomes dirty and onBeforeClose blocks closing when cancelled.
    dispatchPointer(overlayCanvas, "pointerdown", { clientX: 20, clientY: 20 });
    dispatchPointer(overlayCanvas, "pointermove", { clientX: 120, clientY: 90 });
    dispatchPointer(overlayCanvas, "pointerup", { clientX: 120, clientY: 90 });
    assert.equal(dirtyValues[dirtyValues.length - 1], true);

    assert.equal(beforeCloseGuards.length, 1);
    confirmCloseResult = false;
    assert.equal(await beforeCloseGuards[0](), false);
    confirmCloseResult = true;
    assert.equal(await beforeCloseGuards[0](), true);

    // Exit edit mode, then re-open same file with mode="edit" via openVaultFile.
    const doneButton = container.querySelector('[data-action="annotate-done"]');
    doneButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(container.querySelector(".media-annotator-canvas") === null, true);

    workspace.openVaultFile({
        mode: "edit",
        relativePath: "Screenshots/shot.png",
        windowId: "win-1",
    });
    assert.ok(container.querySelector(".media-annotator-canvas") !== null);
});

test("media viewer preserves pending edit mode when opening a newly created screenshot after initial vault load", async (t) => {
    const { doc } = createCanvasEnabledDocument();
    /** @type {Array<any>} */
    let vaultListing = [];

    const workspace = createMediaViewerWorkspaceController({
        context: /** @type {any} */ ({
            files: {
                async createBinaryVaultFile(relativePath) {
                    return { relativePath };
                },
            },
            shell: {
                clipboard: { async writeImage() { return true; } },
                getVaultEpoch: () => 1,
                notify() {},
            },
            transport: {
                resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
                async listVaultFiles() {
                    return [...vaultListing];
                },
            },
            ui: STRATOMICON_UI,
        }),
        documentObject: doc,
        getPreferences: () => ({
            audioAutoAdvance: false,
            audioAutoplay: false,
            audioLoop: false,
            audioMuted: false,
            audioResumePosition: true,
            defaultBackdrop: "theme",
            defaultFitMode: "fit",
            pixelatedRendering: false,
            videoAutoAdvance: false,
            videoAutoplay: false,
            videoLoop: false,
            videoMuted: false,
            videoResumePosition: true,
        }),
        globalObject: /** @type {any} */ ({
            Blob,
            URL,
            atob: globalThis.atob,
            btoa: globalThis.btoa,
            devicePixelRatio: 1,
        }),
        onStateChanged() {},
    });
    t.after(() => workspace.dispose());

    // Initial vault refresh completes with zero images (sets hasLoadedVaultImages = true).
    await workspace.refreshVaultMedia();

    // New screenshot is written to vault right before Edit is clicked.
    vaultListing = [
        {
            fileName: "fresh-shot.png",
            isHidden: false,
            isNom: false,
            mimeType: "image/png",
            relativePath: "Screenshots/fresh-shot.png",
            sizeBytes: 2048,
        },
    ];

    const container = doc.createElement("div");
    const unmount = workspace.mount(
        /** @type {any} */ ({
            container,
            launchParams: {
                mode: "edit",
                relativePath: "Screenshots/fresh-shot.png",
            },
            restoredState: null,
            signal: null,
            windowId: "win-fresh",
            windowShell: {
                onBeforeClose() {
                    return () => {};
                },
                onCaptureCloseState() {
                    return () => {};
                },
                setDirty() {},
                setHeaderBadge() {},
                setSubtitle() {},
                setTitle() {},
            },
        })
    );
    t.after(() => unmount());

    // Wait for mount's refreshVaultMedia() to discover the new screenshot and render the viewport.
    await flushMicrotasks();
    const img = container.querySelector("img");
    assert.ok(img !== null);
    img.naturalWidth = 640;
    img.naturalHeight = 360;
    img.getBoundingClientRect = () => ({ height: 360, left: 0, top: 0, width: 640 });
    img.dispatchEvent({ type: "load" });

    assert.ok(container.querySelector(".media-annotator-canvas") !== null);
    assert.equal(container.querySelector(".media-annotator-toolbar-host")?.hidden, false);
});

test("annotator handles rapid consecutive saves, cancelled move rollback, inline text editor, and system-file save guard", async (t) => {
    const { doc } = createCanvasEnabledDocument();
    const container = doc.createElement("div");
    /** @type {Array<string>} */
    const savedPaths = [];

    const controller = createImageViewportController({
        container,
        documentObject: doc,
        file: {
            fileName: "diagram.png",
            mimeType: "image/png",
            relativePath: "Docs/diagram.png",
            sizeBytes: 512,
            sourceKind: "vault",
        },
        files: /** @type {any} */ ({
            async createBinaryVaultFile(relativePath) {
                savedPaths.push(relativePath);
                return { relativePath };
            },
        }),
        getExistingVaultPaths: () => ["Docs/diagram.png"],
        globalObject: /** @type {any} */ ({
            Blob,
            URL,
            atob: globalThis.atob,
            btoa: globalThis.btoa,
            devicePixelRatio: 1,
        }),
        initialEditMode: true,
        shell: /** @type {any} */ ({
            clipboard: { async writeImage() { return true; } },
            getVaultEpoch: () => 1,
            notify() {},
        }),
        transport: /** @type {any} */ ({
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        }),
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());

    controller.elements.image.naturalWidth = 800;
    controller.elements.image.naturalHeight = 400;
    controller.elements.image.getBoundingClientRect = () => ({
        height: 400,
        left: 0,
        top: 0,
        width: 800,
    });
    controller.elements.image.dispatchEvent({ type: "load" });
    const annotator = controller.getAnnotatorController();
    assert.ok(annotator !== null);

    // Inline text tool creates a <textarea> and commits on Enter.
    dispatchKey(controller.elements.shell, "t");
    dispatchPointer(annotator.elements.overlayCanvas, "pointerdown", { clientX: 100, clientY: 80 });
    const textEditor = controller.elements.canvas.querySelector(".media-annotator-text-editor");
    assert.ok(textEditor !== null);
    textEditor.value = "Callout label";
    dispatchKey(textEditor, "Enter");
    assert.equal(annotator.doc.getLayers().length, 1);
    assert.equal(annotator.doc.getLayers()[0].text, "Callout label");

    // Select and move the text layer, then cancel via pointercancel -> position rolls back.
    dispatchKey(controller.elements.shell, "v");
    dispatchPointer(annotator.elements.overlayCanvas, "pointerdown", { clientX: 110, clientY: 90 });
    dispatchPointer(annotator.elements.overlayCanvas, "pointermove", { clientX: 260, clientY: 190 });
    dispatchPointer(annotator.elements.overlayCanvas, "pointercancel", { clientX: 260, clientY: 190 });
    assert.equal(annotator.doc.getLayers()[0].x, 100);
    assert.equal(annotator.doc.getLayers()[0].y, 80);

    // Rapid consecutive saves never collide even before vault list refreshes.
    await annotator.saveAnnotatedCopy();
    await annotator.saveAnnotatedCopy();
    assert.deepEqual(savedPaths, ["Docs/diagram-annotated.png", "Docs/diagram-annotated-2.png"]);

    // System file disables vault Save buttons while keeping Copy enabled.
    const systemContainer = doc.createElement("div");
    const systemController = createImageViewportController({
        container: systemContainer,
        documentObject: doc,
        file: {
            displayPath: "/tmp/external.png",
            fileName: "external.png",
            fileUrl: "stratomicon-plugin://localhost/system-file/token-1",
            grantToken: "token-1",
            mimeType: "image/png",
            relativePath: "/tmp/external.png",
            sizeBytes: 1024,
            sourceKind: "system",
        },
        globalObject: /** @type {any} */ ({
            Blob,
            URL,
            atob: globalThis.atob,
            btoa: globalThis.btoa,
            devicePixelRatio: 1,
        }),
        initialEditMode: true,
        shell: /** @type {any} */ ({
            clipboard: { async writeImage() { return true; } },
            getVaultEpoch: () => 1,
            notify() {},
        }),
        ui: STRATOMICON_UI,
    });
    t.after(() => systemController.dispose());

    systemController.elements.image.naturalWidth = 400;
    systemController.elements.image.naturalHeight = 300;
    systemController.elements.image.dispatchEvent({ type: "load" });
    const sysAnnotator = systemController.getAnnotatorController();
    assert.ok(sysAnnotator !== null);
    assert.equal(sysAnnotator.elements.toolbar.saveCopyButton.disabled, true);
    assert.equal(sysAnnotator.elements.toolbar.saveAndCopyButton.disabled, true);
    assert.equal(sysAnnotator.elements.toolbar.copyButton.disabled, false);
});

test("image viewport and managed image loader set crossOrigin='anonymous' before assigning src", (t) => {
    const doc = createMockDocument();
    const originalCreateElement = doc.createElement.bind(doc);
    /** @type {Array<{ crossOriginAtSrcWrite: unknown, srcValue: string }>} */
    const srcAssignments = [];

    doc.createElement = (tagName) => {
        const element = originalCreateElement(tagName);
        if (String(tagName).toLowerCase() === "img") {
            let storedSrc = "";
            Object.defineProperty(element, "src", {
                configurable: true,
                get() {
                    return storedSrc;
                },
                set(nextValue) {
                    srcAssignments.push({
                        crossOriginAtSrcWrite: element.crossOrigin,
                        srcValue: String(nextValue),
                    });
                    storedSrc = String(nextValue);
                    element.setAttribute("src", storedSrc);
                },
            });
        }
        return element;
    };

    const container = doc.createElement("div");
    const controller = createImageViewportController({
        container,
        documentObject: doc,
        file: {
            fileName: "capture.png",
            mimeType: "image/png",
            relativePath: "Screenshots/capture.png",
            sizeBytes: 1024,
            sourceKind: "vault",
        },
        globalObject: /** @type {any} */ ({ document: doc }),
        transport: /** @type {any} */ ({
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        }),
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());

    assert.equal(controller.elements.image.crossOrigin, "anonymous");
    assert.equal(srcAssignments.length, 1);
    assert.equal(srcAssignments[0].crossOriginAtSrcWrite, "anonymous");
    assert.equal(srcAssignments[0].srcValue, "stratomicon-plugin://localhost/vault/Screenshots/capture.png");

    // Standalone createManagedImageLoader also sets crossOrigin before assigning src on a bare <img>.
    const standaloneImage = doc.createElement("img");
    const loader = createManagedImageLoader({
        globalObject: /** @type {any} */ ({ document: doc }),
        imageElement: standaloneImage,
        transport: /** @type {any} */ ({
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        }),
    });
    t.after(() => loader.dispose());
    loader.load("Photos/demo.png");

    assert.equal(standaloneImage.crossOrigin, "anonymous");
    assert.equal(srcAssignments.length, 2);
    assert.equal(srcAssignments[1].crossOriginAtSrcWrite, "anonymous");
    assert.equal(srcAssignments[1].srcValue, "stratomicon-plugin://localhost/vault/Photos/demo.png");
});

test("annotator copy/save and system image copy emit descriptive redacted diagnostics instead of numeric DOM codes", async (t) => {
    const { doc } = createCanvasEnabledDocument();
    /** @type {(() => void) | null} */
    let toBlobBehavior = null;
    const baseCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tagName) => {
        const element = baseCreateElement(tagName);
        if (String(tagName).toLowerCase() === "canvas") {
            const defaultToBlob = element.toBlob;
            element.toBlob = (callback, mimeType) => {
                if (typeof toBlobBehavior === "function") {
                    toBlobBehavior();
                }
                defaultToBlob(callback, mimeType);
            };
        }
        return element;
    };

    /** @type {Array<{ event: string, fields: Record<string, any>, message: string | null }>} */
    const warnings = [];
    /** @type {Array<{ message: string, tone: string }>} */
    const notifications = [];
    /** @type {(() => Promise<any>) | null} */
    let writeVaultOverride = null;
    /** @type {(() => Promise<boolean>) | null} */
    let writeClipboardOverride = null;

    const container = doc.createElement("div");
    const controller = createImageViewportController({
        container,
        documentObject: doc,
        file: {
            fileName: "capture.png",
            mimeType: "image/png",
            relativePath: "Screenshots/capture.png",
            sizeBytes: 2048,
            sourceKind: "vault",
        },
        files: /** @type {any} */ ({
            async createBinaryVaultFile(relativePath) {
                if (typeof writeVaultOverride === "function") {
                    return writeVaultOverride();
                }
                return { relativePath };
            },
        }),
        getExistingVaultPaths: () => ["Screenshots/capture.png"],
        globalObject: /** @type {any} */ ({
            Blob,
            URL,
            atob: globalThis.atob,
            btoa: globalThis.btoa,
            devicePixelRatio: 1,
        }),
        initialEditMode: true,
        log: /** @type {any} */ ({
            warn(event, fields, message = null) {
                warnings.push({ event, fields, message });
            },
        }),
        shell: /** @type {any} */ ({
            clipboard: {
                async writeImage() {
                    if (typeof writeClipboardOverride === "function") {
                        return writeClipboardOverride();
                    }
                    return true;
                },
            },
            getVaultEpoch: () => 1,
            notify(message, tone) {
                notifications.push({ message, tone });
            },
        }),
        transport: /** @type {any} */ ({
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        }),
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());

    controller.elements.image.naturalWidth = 800;
    controller.elements.image.naturalHeight = 400;
    controller.elements.image.getBoundingClientRect = () => ({
        height: 400,
        left: 0,
        top: 0,
        width: 800,
    });
    controller.elements.image.dispatchEvent({ type: "load" });
    const annotator = controller.getAnnotatorController();
    assert.ok(annotator !== null);

    // 1. Tainted-canvas DOMException (name=SecurityError, numeric code=18) produces clear reason and UI message.
    toBlobBehavior = () => {
        const error = Object.assign(
            new Error("The operation is insecure for stratomicon-plugin://localhost/vault/secret.png"),
            { code: 18, name: "SecurityError" }
        );
        throw error;
    };

    assert.equal(await annotator.copyAnnotatedPng(), false);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].event, "media.annotate_copy_failed");
    assert.equal(warnings[0].fields.reason, "canvas_tainted_cross_origin");
    assert.equal(warnings[0].fields.stage, "canvas_export");
    assert.equal(warnings[0].fields.errorName, "SecurityError");
    assert.equal(warnings[0].fields.domCode, 18);
    assert.equal(warnings[0].fields.extension, ".png");
    assert.equal(warnings[0].fields.sourceKind, "vault");
    assert.equal(warnings[0].fields.urlScheme, "stratomicon-plugin");
    assert.equal(warnings[0].fields.crossOrigin, "anonymous");
    assert.equal(String(warnings[0].fields.errorMessage).includes("secret.png"), false);
    assert.equal(String(warnings[0].fields.errorMessage).includes("[redacted-url]"), true);
    assert.equal(typeof warnings[0].message, "string");
    assert.equal(String(warnings[0].message).includes("cross-origin canvas"), true);
    assert.equal(notifications.at(-1)?.message.includes("cross-origin canvas"), true);

    assert.equal(await annotator.saveAnnotatedCopy(), null);
    assert.equal(warnings.length, 2);
    assert.equal(warnings[1].event, "media.annotate_save_failed");
    assert.equal(warnings[1].fields.reason, "canvas_tainted_cross_origin");
    assert.notEqual(warnings[1].fields.reason, "18");
    assert.equal(warnings[1].fields.stage, "canvas_export");
    assert.equal(warnings[1].fields.domCode, 18);
    assert.equal(warnings[1].fields.extension, ".png");
    assert.equal(String(warnings[1].message).includes("canvas_tainted_cross_origin"), true);
    assert.equal(notifications.at(-1)?.tone, "error");
    assert.equal(notifications.at(-1)?.message.includes("cross-origin canvas"), true);

    // 2. Vault write rejection preserves string TransportError code and redacts host OS paths.
    toBlobBehavior = null;
    writeVaultOverride = async () => {
        throw Object.assign(
            new Error("Denied write under /home/alice/private/capture.png"),
            { code: "path_excluded", name: "TransportError" }
        );
    };
    assert.equal(await annotator.saveAnnotatedCopy(), null);
    assert.equal(warnings.length, 3);
    assert.equal(warnings[2].event, "media.annotate_save_failed");
    assert.equal(warnings[2].fields.stage, "vault_write");
    assert.equal(warnings[2].fields.reason, "path_excluded");
    assert.equal(String(warnings[2].fields.errorMessage).includes("alice"), false);
    assert.equal(String(warnings[2].fields.errorMessage).includes("[redacted-path]"), true);
    assert.equal(notifications.at(-1)?.message.includes("excluded by vault settings"), true);

    // 3. Save & copy reports saved file even if post-save clipboard write throws.
    writeVaultOverride = null;
    writeClipboardOverride = async () => {
        throw Object.assign(new Error("Clipboard denied"), { name: "NotAllowedError" });
    };
    const savedPath = await annotator.saveAnnotatedCopy({ alsoCopy: true });
    assert.equal(savedPath, "Screenshots/capture-annotated.png");
    assert.equal(warnings.length, 4);
    assert.equal(warnings[3].event, "media.annotate_copy_failed");
    assert.equal(warnings[3].fields.stage, "clipboard_write");
    assert.equal(warnings[3].fields.reason, "clipboard_permission_denied");
    assert.equal(notifications.at(-1)?.tone, "warn");
    assert.equal(notifications.at(-1)?.message.includes("capture-annotated.png"), true);
    assert.equal(notifications.at(-1)?.message.includes("clipboard"), true);

    // 4. Non-annotator Copy on a system image notifies the user when PNG export fails.
    writeClipboardOverride = null;
    toBlobBehavior = () => {
        throw Object.assign(new Error("The operation is insecure."), {
            code: 18,
            name: "SecurityError",
        });
    };
    const sysWarnings = [];
    const sysNotifications = [];
    const sysContainer = doc.createElement("div");
    const sysController = createImageViewportController({
        container: sysContainer,
        documentObject: doc,
        file: {
            displayPath: "/tmp/external.png",
            fileName: "external.png",
            fileUrl: "stratomicon-plugin://localhost/system-file/token-1",
            grantToken: "token-1",
            mimeType: "image/png",
            relativePath: "/tmp/external.png",
            sizeBytes: 1024,
            sourceKind: "system",
        },
        globalObject: /** @type {any} */ ({
            Blob,
            URL,
            atob: globalThis.atob,
            btoa: globalThis.btoa,
            devicePixelRatio: 1,
        }),
        log: /** @type {any} */ ({
            warn(event, fields, message = null) {
                sysWarnings.push({ event, fields, message });
            },
        }),
        shell: /** @type {any} */ ({
            clipboard: { async writeImage() { return true; } },
            getVaultEpoch: () => 1,
            notify(message, tone) {
                sysNotifications.push({ message, tone });
            },
        }),
        ui: STRATOMICON_UI,
    });
    t.after(() => sysController.dispose());

    sysController.elements.image.naturalWidth = 400;
    sysController.elements.image.naturalHeight = 300;
    sysController.elements.image.dispatchEvent({ type: "load" });
    sysController.elements.copyImageButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    assert.equal(sysWarnings.length, 1);
    assert.equal(sysWarnings[0].event, "media.image_copy_fallback");
    assert.equal(sysWarnings[0].fields.stage, "canvas_export");
    assert.equal(sysWarnings[0].fields.reason, "canvas_tainted_cross_origin");
    assert.equal(sysWarnings[0].fields.sourceKind, "system");
    assert.equal(sysWarnings[0].fields.urlScheme, "stratomicon-plugin");
    assert.equal(sysNotifications.length, 1);
    assert.equal(sysNotifications[0].tone, "warn");
    assert.equal(sysNotifications[0].message.includes("cross-origin canvas"), true);
});

test("annotator clamps oversized PNG export canvas, reuses single bounded redact scratch canvas, and emits media.annotator.export trace", async (t) => {
    const doc = createMockDocument();
    let createdCanvasCount = 0;
    /** @type {Array<{ height: number, width: number }>} */
    const exportedCanvasSizes = [];
    const origCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tagName) => {
        const el = origCreateElement(tagName);
        if (String(tagName).toLowerCase() === "canvas") {
            createdCanvasCount += 1;
            const ctx = createRecordingCanvasContext(el);
            el.getContext = () => ctx;
            el.toBlob = (cb) => {
                exportedCanvasSizes.push({ height: el.height, width: el.width });
                cb({
                    async arrayBuffer() {
                        return SYNTHETIC_PNG_BYTES.buffer;
                    },
                });
            };
        }
        return el;
    };

    // 1. Multiple overlay renders with redact layers reuse ONE scratch canvas instead of allocating per frame.
    const overlayCanvas = doc.createElement("canvas");
    overlayCanvas.width = 400;
    overlayCanvas.height = 300;
    const overlayCtx = overlayCanvas.getContext("2d");
    const fakeImage = /** @type {any} */ ({ naturalHeight: 600, naturalWidth: 800 });
    const redactLayers = [
        {
            blockSize: 12,
            color: "#111827",
            height: 80,
            id: "r1",
            style: "pixelate",
            type: "redact",
            width: 120,
            x: 20,
            y: 20,
        },
    ];
    const canvasesBeforeRender = createdCanvasCount;
    for (let frame = 0; frame < 5; frame += 1) {
        renderAnnotationOverlay(overlayCtx, {
            activeTool: "redact",
            crop: null,
            documentObject: doc,
            draftCrop: null,
            draftLayer: null,
            layers: /** @type {any} */ (redactLayers),
            naturalHeight: 600,
            naturalWidth: 800,
            scaleX: 0.5,
            scaleY: 0.5,
            selectedLayerId: null,
            sourceImage: fakeImage,
        });
    }
    assert.equal(
        createdCanvasCount - canvasesBeforeRender,
        1,
        "drawRedactLayer must reuse a single scratch canvas across frames"
    );
    releaseAnnotatorScratchCanvas(doc);

    // 2. exportAnnotatedPngBytes clamps oversized source images to MAX_MEDIA_CANVAS_DIMENSION and MAX_MEDIA_CANVAS_PIXELS.
    const hugeImage = /** @type {any} */ ({ naturalHeight: 12000, naturalWidth: 16000 });
    const exported = await exportAnnotatedPngBytes(
        doc,
        hugeImage,
        { crop: null, layers: [] },
        { globalObject: /** @type {any} */ ({ atob: globalThis.atob }) }
    );
    assert.equal(exported !== null && exported.byteLength > 0, true);
    assert.equal(exportedCanvasSizes.length, 1);
    assert.equal(exportedCanvasSizes[0].width <= MAX_MEDIA_CANVAS_DIMENSION, true);
    assert.equal(exportedCanvasSizes[0].height <= MAX_MEDIA_CANVAS_DIMENSION, true);
    assert.equal(
        exportedCanvasSizes[0].width * exportedCanvasSizes[0].height <= MAX_MEDIA_CANVAS_PIXELS,
        true
    );

    // 3. Annotator export emits privacy-safe media.annotator.export trace log with duration_ms.
    /** @type {Array<{ event: string, fields: Record<string, unknown> }>} */
    const traceLogs = [];
    const container = doc.createElement("div");
    const controller = createImageViewportController({
        container,
        documentObject: doc,
        file: {
            fileName: "secret-diagram.png",
            relativePath: "Private/secret-diagram.png",
            sizeBytes: 2048,
        },
        globalObject: /** @type {any} */ ({
            Blob,
            URL,
            atob: globalThis.atob,
            btoa: globalThis.btoa,
            devicePixelRatio: 1,
            performance: { now: () => 42 },
        }),
        initialEditMode: true,
        log: /** @type {any} */ ({
            trace(event, fields) {
                traceLogs.push({ event, fields: fields ?? {} });
            },
            warn() {},
        }),
        shell: /** @type {any} */ ({
            clipboard: { async writeImage() { return true; } },
            getVaultEpoch: () => 1,
            notify() {},
        }),
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());

    controller.elements.image.naturalWidth = 800;
    controller.elements.image.naturalHeight = 600;
    controller.elements.image.dispatchEvent({ type: "load" });
    const annotator = controller.getAnnotatorController();
    assert.equal(annotator !== null, true);
    await annotator.copyAnnotatedPng();

    const exportTrace = traceLogs.find((entry) => entry.event === "media.annotator.export");
    assert.equal(exportTrace !== undefined, true, "must emit media.annotator.export trace");
    assert.equal(typeof exportTrace.fields.duration_ms, "number");
    assert.equal(JSON.stringify(exportTrace).includes("secret-diagram"), false);
});

test("image viewport Delete file warns about unsaved annotations, preserves dirty state on cancel, and clears dirty state on confirm", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const confirmSpecs = [];
    const deletedPaths = [];
    const dirtyStates = [];
    const onDeletedPaths = [];
    let confirmAnswer = false;

    const controller = createImageViewportController({
        container,
        documentObject: doc,
        file: {
            fileName: "markup.png",
            relativePath: "media/markup.png",
            sizeBytes: 2048,
        },
        files: {
            async deleteVaultFile(relativePath) {
                deletedPaths.push(relativePath);
                return { entityCount: 0, fileCount: 0, indexStatus: "ready" };
            },
        },
        globalObject: /** @type {any} */ ({
            Blob,
            URL,
            atob: globalThis.atob,
            btoa: globalThis.btoa,
            devicePixelRatio: 1,
        }),
        initialEditMode: true,
        onDirtyChange(dirty) {
            dirtyStates.push(Boolean(dirty));
        },
        onFileDeleted(relativePath) {
            onDeletedPaths.push(relativePath);
        },
        shell: /** @type {any} */ ({
            getVaultEpoch: () => 1,
            notify() {},
            async showConfirm(spec) {
                confirmSpecs.push(spec);
                return confirmAnswer;
            },
        }),
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());

    controller.elements.image.naturalWidth = 800;
    controller.elements.image.naturalHeight = 600;
    controller.elements.image.getBoundingClientRect = () => ({
        bottom: 600,
        height: 600,
        left: 0,
        right: 800,
        top: 0,
        width: 800,
    });
    controller.elements.image.dispatchEvent({ type: "load" });
    const annotator = controller.getAnnotatorController();
    assert.equal(annotator !== null, true);
    annotator.elements.overlayCanvas.getBoundingClientRect = () => ({
        bottom: 600,
        height: 600,
        left: 0,
        right: 800,
        top: 0,
        width: 800,
    });
    dispatchPointer(annotator.elements.overlayCanvas, "pointerdown", { clientX: 40, clientY: 50 });
    dispatchPointer(annotator.elements.overlayCanvas, "pointermove", { clientX: 200, clientY: 140 });
    dispatchPointer(annotator.elements.overlayCanvas, "pointerup", { clientX: 200, clientY: 140 });
    assert.equal(annotator.isDirty(), true);
    assert.equal(dirtyStates[dirtyStates.length - 1], true);

    // 1. Cancelling Delete file keeps annotations and dirty state intact.
    confirmAnswer = false;
    controller.openMoreMenu();
    const deleteItem = doc.body.querySelector('[data-action="delete-file"]');
    assert.equal(deleteItem !== null, true);
    deleteItem.click();
    await flushMicrotasks();
    assert.equal(confirmSpecs.length, 1);
    assert.equal(confirmSpecs[0].body.includes("Unsaved annotations"), true);
    assert.deepEqual(deletedPaths, []);
    assert.equal(controller.isAnnotating(), true);
    assert.equal(dirtyStates[dirtyStates.length - 1], true);

    // 2. Confirming Delete file deletes image, exits annotate mode, and reports dirty=false.
    confirmAnswer = true;
    controller.openMoreMenu();
    doc.body.querySelector('[data-action="delete-file"]').click();
    await flushMicrotasks();
    assert.deepEqual(deletedPaths, ["media/markup.png"]);
    assert.deepEqual(onDeletedPaths, ["media/markup.png"]);
    assert.equal(controller.isAnnotating(), false);
    assert.equal(dirtyStates[dirtyStates.length - 1], false);
});
