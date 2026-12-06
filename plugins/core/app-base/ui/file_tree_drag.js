// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pointer-based drag-and-drop controller and geometry hit-tester for moving files onto folders in the sidepanel.
 */

import { parentFolderPath } from "./workspace_model.js";

const AUTO_SCROLL_EDGE_PX = 40;
const AUTO_SCROLL_STEP_PX = 12;
const CLICK_SUPPRESSION_WINDOW_MS = 250;
const DRAG_ACTIVATION_THRESHOLD_PX = 6;
const GHOST_OFFSET_X_PX = 14;
const GHOST_OFFSET_Y_PX = 12;

/**
 * @typedef {{
 *   bottom: number,
 *   depth: number,
 *   folderPath: string,
 *   left: number,
 *   right: number,
 *   top: number,
 * }} FolderDropRectMetric
 */

/**
 * @typedef {{
 *   active: boolean,
 *   captureTarget: HTMLElement | null,
 *   displayName: string,
 *   ghostElement: HTMLDivElement | null,
 *   hasPointerCapture: boolean,
 *   highlightedFolderRow: Element | null,
 *   highlightedRoot: boolean,
 *   itemElement: HTMLElement,
 *   onDropToFolder: (sourceRelativePath: string, targetFolderPath: string) => void,
 *   pointerId: number | null,
 *   sourceRelativePath: string,
 *   startPointerX: number,
 *   startPointerY: number,
 *   targetFolderPath: string | null,
 * }} FileDragSession
 */

/**
 * @typedef {{
 *   beginDrag: (
 *     event: PointerEvent,
 *     dragOptions: {
 *       displayName: string,
 *       itemElement: HTMLElement,
 *       onDropToFolder: (sourceRelativePath: string, targetFolderPath: string) => void,
 *       relativePath: string,
 *     }
 *   ) => void,
 *   cancel: () => void,
 *   dispose: () => void,
 *   isDragging: () => boolean,
 *   shouldSuppressClick: () => boolean,
 * }} FileTreeDragController
 */

/**
 * Creates a leak-free pointer drag controller for moving files onto folders or vault root in the sidepanel tree.
 * @param {{
 *   documentObject: Document,
 *   globalObject?: StratomiconGlobalObject,
 *   scrollContainer?: HTMLElement | null,
 *   treeContainer?: HTMLElement | null,
 * }} options Controller DOM bindings.
 * @returns {FileTreeDragController}
 */
export function createFileTreeDragController(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const scrollContainer = options.scrollContainer ?? null;
    const treeContainer = options.treeContainer ?? null;

    /** @type {FileDragSession | null} */
    let activeSession = null;
    let suppressClickUntil = 0;

    const detachSessionListeners = () => {
        documentObject.removeEventListener("pointermove", handlePointerMove);
        documentObject.removeEventListener("pointerup", handlePointerUp);
        documentObject.removeEventListener("pointercancel", handleCancel);
        documentObject.removeEventListener("keydown", handleKeyDown, true);
        if (typeof globalObject.removeEventListener === "function") {
            globalObject.removeEventListener("blur", handleCancel);
        }
    };

    const handleSuppressedClick = (event) => {
        documentObject.removeEventListener("click", handleSuppressedClick, true);
        if (Date.now() <= suppressClickUntil) {
            event.preventDefault();
            event.stopPropagation();
        }
        suppressClickUntil = 0;
    };

    const armClickSuppression = () => {
        suppressClickUntil = Date.now() + CLICK_SUPPRESSION_WINDOW_MS;
        documentObject.removeEventListener("click", handleSuppressedClick, true);
        documentObject.addEventListener("click", handleSuppressedClick, true);
    };

    const clearDropHighlights = (session) => {
        if (session.highlightedFolderRow !== null) {
            session.highlightedFolderRow.classList.remove("tree-folder-drop-target");
            session.highlightedFolderRow = null;
        }
        if (session.highlightedRoot && treeContainer !== null) {
            treeContainer.classList.remove("file-tree-drop-root");
            session.highlightedRoot = false;
        }
    };

    const cancel = () => {
        detachSessionListeners();
        if (activeSession === null) {
            return;
        }
        if (activeSession.hasPointerCapture) {
            releasePointerCaptureSafely(activeSession.captureTarget, activeSession.pointerId);
        }
        clearDropHighlights(activeSession);
        activeSession.itemElement.classList.remove("tree-file-dragging");
        if (activeSession.ghostElement?.parentNode) {
            activeSession.ghostElement.parentNode.removeChild(activeSession.ghostElement);
        }
        documentObject.body?.classList?.remove("is-dragging-file");
        activeSession = null;
    };

    const updateDropTarget = (pointerX, pointerY) => {
        if (activeSession === null || !Number.isFinite(pointerX) || !Number.isFinite(pointerY)) {
            return;
        }
        applyEdgeAutoScroll(scrollContainer, pointerY);
        positionDragGhost(activeSession.ghostElement, pointerX, pointerY);

        const rootElement = scrollContainer ?? treeContainer;
        const rootBounds = readBoundingRect(rootElement);
        const folderMetrics = collectFolderMetrics(treeContainer);
        const resolution = resolveFileDropTarget(
            folderMetrics,
            rootBounds,
            activeSession.sourceRelativePath,
            pointerX,
            pointerY
        );

        clearDropHighlights(activeSession);
        activeSession.targetFolderPath = resolution.changed ? resolution.targetFolderPath : null;

        if (!resolution.changed) {
            return;
        }
        if (resolution.targetKind === "folder" && resolution.targetFolderPath !== null) {
            const folderRow = findFolderRowElement(treeContainer, resolution.targetFolderPath);
            if (folderRow !== null) {
                folderRow.classList.add("tree-folder-drop-target");
                activeSession.highlightedFolderRow = folderRow;
            }
        } else if (resolution.targetKind === "root" && treeContainer !== null) {
            treeContainer.classList.add("file-tree-drop-root");
            activeSession.highlightedRoot = true;
        }
    };

    const handlePointerMove = (event) => {
        if (activeSession === null) {
            return;
        }
        if (
            activeSession.pointerId !== null &&
            Number.isFinite(event.pointerId) &&
            event.pointerId !== activeSession.pointerId
        ) {
            return;
        }
        const pointerX = Number.isFinite(event.clientX) ? event.clientX : null;
        const pointerY = Number.isFinite(event.clientY) ? event.clientY : null;
        if (pointerX === null || pointerY === null) {
            return;
        }

        if (!activeSession.active) {
            const distance = Math.hypot(
                pointerX - activeSession.startPointerX,
                pointerY - activeSession.startPointerY
            );
            if (distance < DRAG_ACTIVATION_THRESHOLD_PX) {
                return;
            }
            activeSession.active = true;
            activeSession.hasPointerCapture = capturePointerSafely(
                activeSession.captureTarget,
                activeSession.pointerId
            );
            activeSession.itemElement.classList.add("tree-file-dragging");
            documentObject.body?.classList?.add("is-dragging-file");
            activeSession.ghostElement = mountDragGhost(
                documentObject,
                activeSession.displayName,
                pointerX,
                pointerY
            );
        }

        updateDropTarget(pointerX, pointerY);
    };

    const handlePointerUp = (event) => {
        if (activeSession === null) {
            return;
        }
        if (
            activeSession.pointerId !== null &&
            Number.isFinite(event.pointerId) &&
            event.pointerId !== activeSession.pointerId
        ) {
            return;
        }
        if (activeSession.active && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
            updateDropTarget(event.clientX, event.clientY);
        }
        const wasActive = activeSession.active;
        const sourceRelativePath = activeSession.sourceRelativePath;
        const targetFolderPath = activeSession.targetFolderPath;
        const onDropToFolder = activeSession.onDropToFolder;
        cancel();

        if (wasActive) {
            armClickSuppression();
            if (targetFolderPath !== null && typeof onDropToFolder === "function") {
                onDropToFolder(sourceRelativePath, targetFolderPath);
            }
        }
    };

    const handleCancel = () => {
        const wasActive = activeSession !== null && activeSession.active;
        cancel();
        if (wasActive) {
            armClickSuppression();
        }
    };

    const handleKeyDown = (event) => {
        if (activeSession === null || event.key !== "Escape") {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        cancel();
    };

    return {
        beginDrag(event, dragOptions) {
            cancel();
            if (Number.isFinite(event?.button) && event.button !== 0) {
                return;
            }
            const startPointerX = Number.isFinite(event?.clientX) ? event.clientX : null;
            const startPointerY = Number.isFinite(event?.clientY) ? event.clientY : null;
            if (startPointerX === null || startPointerY === null || !dragOptions?.relativePath) {
                return;
            }

            const pointerId = Number.isFinite(event?.pointerId) ? event.pointerId : null;
            const captureTarget = /** @type {HTMLElement | null} */ (
                event?.currentTarget ?? event?.target ?? null
            );

            activeSession = {
                active: false,
                captureTarget,
                displayName: dragOptions.displayName || dragOptions.relativePath,
                ghostElement: null,
                hasPointerCapture: false,
                highlightedFolderRow: null,
                highlightedRoot: false,
                itemElement: dragOptions.itemElement,
                onDropToFolder: dragOptions.onDropToFolder,
                pointerId,
                sourceRelativePath: dragOptions.relativePath,
                startPointerX,
                startPointerY,
                targetFolderPath: null,
            };

            documentObject.addEventListener("pointermove", handlePointerMove);
            documentObject.addEventListener("pointerup", handlePointerUp);
            documentObject.addEventListener("pointercancel", handleCancel);
            documentObject.addEventListener("keydown", handleKeyDown, true);
            if (typeof globalObject.addEventListener === "function") {
                globalObject.addEventListener("blur", handleCancel);
            }
        },
        cancel,
        dispose() {
            cancel();
            suppressClickUntil = 0;
            documentObject.removeEventListener("click", handleSuppressedClick, true);
        },
        isDragging() {
            return activeSession !== null && activeSession.active;
        },
        shouldSuppressClick() {
            if (suppressClickUntil === 0) {
                return false;
            }
            if (Date.now() <= suppressClickUntil) {
                suppressClickUntil = 0;
                documentObject.removeEventListener("click", handleSuppressedClick, true);
                return true;
            }
            suppressClickUntil = 0;
            return false;
        },
    };
}

/**
 * Resolves the drop folder path for dragging `sourceRelativePath` to viewport coordinates `(pointerX, pointerY)`.
 * Picks the deepest nested folder containing the pointer, or vault root `""` when over root tree space.
 * Returns `changed: false` when the pointer is outside the tree or resolves to the file's current parent folder.
 * @param {Array<FolderDropRectMetric>} folderMetrics Bounding rectangles of rendered folder groups.
 * @param {{ bottom: number, left: number, right: number, top: number } | null} rootBounds Bounding rect of the tree pane.
 * @param {string} sourceRelativePath Normalized relative path of the dragged file.
 * @param {number} pointerX Active pointer viewport X coordinate.
 * @param {number} pointerY Active pointer viewport Y coordinate.
 * @returns {{ changed: boolean, targetFolderPath: string | null, targetKind: "folder" | "root" | null }}
 */
export function resolveFileDropTarget(
    folderMetrics,
    rootBounds,
    sourceRelativePath,
    pointerX,
    pointerY
) {
    if (
        typeof sourceRelativePath !== "string" ||
        sourceRelativePath.trim().length === 0 ||
        !Number.isFinite(pointerX) ||
        !Number.isFinite(pointerY) ||
        !isPointInsideRect(rootBounds, pointerX, pointerY)
    ) {
        return { changed: false, targetFolderPath: null, targetKind: null };
    }

    const currentParent = parentFolderPath(sourceRelativePath);
    /** @type {FolderDropRectMetric | null} */
    let bestFolder = null;
    for (const metric of folderMetrics ?? []) {
        if (!metric || typeof metric.folderPath !== "string" || metric.folderPath.length === 0) {
            continue;
        }
        if (!isPointInsideRect(metric, pointerX, pointerY)) {
            continue;
        }
        if (bestFolder === null || metric.depth > bestFolder.depth) {
            bestFolder = metric;
        }
    }

    const resolvedFolder = bestFolder !== null ? bestFolder.folderPath : "";
    const resolvedKind = bestFolder !== null ? "folder" : "root";
    if (resolvedFolder === currentParent) {
        return { changed: false, targetFolderPath: resolvedFolder, targetKind: null };
    }
    return {
        changed: true,
        targetFolderPath: resolvedFolder,
        targetKind: resolvedKind,
    };
}

/**
 * Scrolls `scrollContainer` slightly when dragging near its top or bottom viewport edge.
 * @param {HTMLElement | null} scrollContainer Scrollable file-tree container.
 * @param {number} pointerY Active pointer viewport Y coordinate.
 */
function applyEdgeAutoScroll(scrollContainer, pointerY) {
    if (
        scrollContainer === null ||
        typeof scrollContainer.getBoundingClientRect !== "function" ||
        !Number.isFinite(scrollContainer.scrollTop)
    ) {
        return;
    }
    const bounds = scrollContainer.getBoundingClientRect();
    if (!Number.isFinite(bounds?.top) || !Number.isFinite(bounds?.bottom)) {
        return;
    }
    if (pointerY < bounds.top + AUTO_SCROLL_EDGE_PX) {
        scrollContainer.scrollTop = Math.max(0, scrollContainer.scrollTop - AUTO_SCROLL_STEP_PX);
    } else if (pointerY > bounds.bottom - AUTO_SCROLL_EDGE_PX) {
        const maxScrollTop =
            Number.isFinite(scrollContainer.scrollHeight) &&
            Number.isFinite(scrollContainer.clientHeight)
                ? Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight)
                : Number.POSITIVE_INFINITY;
        scrollContainer.scrollTop = Math.min(
            maxScrollTop,
            scrollContainer.scrollTop + AUTO_SCROLL_STEP_PX
        );
    }
}

/**
 * Captures the active pointer on `targetElement` when supported by the runtime.
 * @param {HTMLElement | null} targetElement Element receiving `pointerdown`.
 * @param {number | null} pointerId Active pointer identifier.
 * @returns {boolean}
 */
function capturePointerSafely(targetElement, pointerId) {
    if (
        targetElement === null ||
        pointerId === null ||
        typeof targetElement.setPointerCapture !== "function"
    ) {
        return false;
    }
    try {
        targetElement.setPointerCapture(pointerId);
        return true;
    } catch {
        // Synthetic or detached elements may reject pointer capture; document listeners remain active.
        return false;
    }
}

/**
 * Collects bounding-rect metrics for every rendered folder group inside `treeContainer`.
 * @param {HTMLElement | null} treeContainer File-tree root container.
 * @returns {Array<FolderDropRectMetric>}
 */
function collectFolderMetrics(treeContainer) {
    if (treeContainer === null || typeof treeContainer.querySelectorAll !== "function") {
        return [];
    }
    const groups = Array.from(treeContainer.querySelectorAll(".tree-folder-group"));
    const metrics = [];
    for (const group of groups) {
        const folderPath = group.getAttribute?.("data-folder-group-path") ?? "";
        const rect = readBoundingRect(group);
        if (folderPath.length === 0 || rect === null) {
            continue;
        }
        metrics.push({
            bottom: rect.bottom,
            depth: folderPath.split("/").length,
            folderPath,
            left: rect.left,
            right: rect.right,
            top: rect.top,
        });
    }
    return metrics;
}

/**
 * Finds the `.tree-folder-row` element matching `folderPath` inside `treeContainer`.
 * @param {HTMLElement | null} treeContainer File-tree root container.
 * @param {string} folderPath Normalized relative folder path.
 * @returns {Element | null}
 */
function findFolderRowElement(treeContainer, folderPath) {
    if (treeContainer === null || typeof treeContainer.querySelectorAll !== "function") {
        return null;
    }
    const rows = Array.from(treeContainer.querySelectorAll(".tree-folder-row"));
    for (const row of rows) {
        if (row.getAttribute?.("data-folder-path") === folderPath) {
            return row;
        }
    }
    return null;
}

/**
 * Returns true when `(pointerX, pointerY)` falls inside a valid non-empty bounding rectangle.
 * @param {{ bottom: number, left: number, right: number, top: number } | null | undefined} rect Candidate bounds.
 * @param {number} pointerX Pointer X coordinate.
 * @param {number} pointerY Pointer Y coordinate.
 * @returns {boolean}
 */
function isPointInsideRect(rect, pointerX, pointerY) {
    if (
        rect === null ||
        rect === undefined ||
        !Number.isFinite(rect.left) ||
        !Number.isFinite(rect.right) ||
        !Number.isFinite(rect.top) ||
        !Number.isFinite(rect.bottom) ||
        rect.right <= rect.left ||
        rect.bottom <= rect.top
    ) {
        return false;
    }
    return (
        pointerX >= rect.left &&
        pointerX <= rect.right &&
        pointerY >= rect.top &&
        pointerY <= rect.bottom
    );
}

/**
 * Creates and mounts the floating drag ghost chip onto `documentObject.body`.
 * @param {Document} documentObject DOM document factory.
 * @param {string} displayName Extension-free display name of the dragged file.
 * @param {number} pointerX Active pointer X coordinate.
 * @param {number} pointerY Active pointer Y coordinate.
 * @returns {HTMLDivElement | null}
 */
function mountDragGhost(documentObject, displayName, pointerX, pointerY) {
    if (!documentObject.body) {
        return null;
    }
    const ghost = documentObject.createElement("div");
    ghost.className = "tree-drag-ghost";
    ghost.setAttribute("aria-hidden", "true");
    ghost.textContent = displayName;
    positionDragGhost(ghost, pointerX, pointerY);
    documentObject.body.appendChild(ghost);
    return ghost;
}

/**
 * Positions the floating drag ghost slightly offset from the pointer coordinates.
 * @param {HTMLDivElement | null} ghostElement Floating drag ghost element.
 * @param {number} pointerX Active pointer X coordinate.
 * @param {number} pointerY Active pointer Y coordinate.
 */
function positionDragGhost(ghostElement, pointerX, pointerY) {
    if (ghostElement === null || !ghostElement.style) {
        return;
    }
    ghostElement.style.left = `${Math.round(pointerX + GHOST_OFFSET_X_PX)}px`;
    ghostElement.style.top = `${Math.round(pointerY + GHOST_OFFSET_Y_PX)}px`;
}

/**
 * Reads a finite bounding rectangle from `element`, or returns `null` when unavailable.
 * @param {Element | null | undefined} element Candidate DOM element.
 * @returns {{ bottom: number, left: number, right: number, top: number } | null}
 */
function readBoundingRect(element) {
    if (element === null || element === undefined || typeof element.getBoundingClientRect !== "function") {
        return null;
    }
    const rect = element.getBoundingClientRect();
    if (
        rect === null ||
        rect === undefined ||
        !Number.isFinite(rect.left) ||
        !Number.isFinite(rect.right) ||
        !Number.isFinite(rect.top) ||
        !Number.isFinite(rect.bottom)
    ) {
        return null;
    }
    return {
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        top: rect.top,
    };
}

/**
 * Releases a previously captured pointer safely on drag completion or cancellation.
 * @param {HTMLElement | null} targetElement Element holding pointer capture.
 * @param {number | null} pointerId Active pointer identifier.
 */
function releasePointerCaptureSafely(targetElement, pointerId) {
    if (
        targetElement === null ||
        pointerId === null ||
        typeof targetElement.releasePointerCapture !== "function"
    ) {
        return;
    }
    try {
        targetElement.releasePointerCapture(pointerId);
    } catch {
        // Ignore if pointer capture was already released by the browser.
    }
}
