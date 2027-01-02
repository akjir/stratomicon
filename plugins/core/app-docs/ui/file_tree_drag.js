// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pointer-based drag-and-drop controller and geometry hit-tester for moving files onto folders in the sidepanel.
 */

import {
    SYSTEM_FS_ENTRIES_TRANSFER_TYPE,
    VAULT_FILES_TRANSFER_TYPE,
    classifySystemDropEntriesForVault,
    extractDroppedSystemFsEntries,
    extractDroppedVaultFileEntries,
    formatDropActionLabel,
    planVaultDropBatch,
    resolveDropOfferSummary,
} from "./file_tree_drop_model.js";
import { buildCompactDragTransferMeta } from "./file_tree_selection.js";
import {
    applyEdgeAutoScroll,
    capturePointerSafely,
    releasePointerCaptureSafely,
} from "./pointer_drag_utils.js";
import { isPathInsideFolder, normalizeVaultRelativePath } from "./workspace_helpers.js";
import { parentFolderPath } from "./workspace_model.js";

const AUTO_SCROLL_EDGE_PX = 40;
const AUTO_SCROLL_STEP_PX = 12;
const CLICK_SUPPRESSION_WINDOW_MS = 250;
const DRAG_ACTIVATION_THRESHOLD_PX = 6;
const GHOST_OFFSET_X_PX = 14;
const GHOST_OFFSET_Y_PX = 12;
export { SYSTEM_FS_ENTRIES_TRANSFER_TYPE, VAULT_FILES_TRANSFER_TYPE };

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
 *   displayName?: string,
 *   entityId?: string | null,
 *   itemElement?: HTMLElement | null,
 *   kind: "file" | "folder",
 *   relativePath: string,
 * }} FileTreeDragEntry
 */

/**
 * @typedef {{
 *   active: boolean,
 *   captureTarget: HTMLElement | null,
 *   displayName: string,
 *   dragEntries: Array<FileTreeDragEntry>,
 *   dragKind: "file" | "folder",
 *   folderMetrics: Array<FolderDropRectMetric>,
 *   folderRowsByPath: Map<string, Element>,
 *   ghostElement: HTMLDivElement | null,
 *   hasPointerCapture: boolean,
 *   highlightedFolderRow: Element | null,
 *   highlightedRoot: boolean,
 *   itemElement: HTMLElement,
 *   itemElements: Array<HTMLElement>,
 *   onDropEntriesToFolder: ((entries: Array<FileTreeDragEntry>, targetFolderPath: string) => void) | null,
 *   onDropToFolder: (sourceRelativePath: string, targetFolderPath: string) => void,
 *   pointerId: number | null,
 *   rootBounds: { bottom: number, left: number, right: number, top: number } | null,
 *   scrollBounds: { bottom: number, left: number, right: number, top: number } | null,
 *   sourceRelativePath: string,
 *   startPointerX: number,
 *   startPointerY: number,
 *   startScrollTop: number,
 *   targetFolderPath: string | null,
 * }} FileDragSession
 */

/**
 * @typedef {{
 *   beginDrag: (
 *     event: PointerEvent,
 *     dragOptions: {
 *       displayName: string,
 *       dragKind?: "file" | "folder",
 *       entityId?: string | null,
 *       entries?: ReadonlyArray<FileTreeDragEntry>,
 *       itemElement: HTMLElement,
 *       onDropEntriesToFolder?: (entries: Array<FileTreeDragEntry>, targetFolderPath: string) => void,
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
 * Creates a leak-free pointer drag controller for moving or copying files and folders within or
 * across Tile Windows via `windowShell.startDrag`, falling back to standalone local dragging when
 * mounted without a `windowShell` handle.
 * @param {{
 *   documentObject: Document,
 *   globalObject?: StratomiconGlobalObject,
 *   scrollContainer?: HTMLElement | null,
 *   treeContainer?: HTMLElement | null,
 *   windowShell?: Readonly<WindowShellApi> | null,
 * }} options Controller DOM and shell bindings.
 * @returns {FileTreeDragController}
 */
export function createFileTreeDragController(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const scrollContainer = options.scrollContainer ?? null;
    const treeContainer = options.treeContainer ?? null;
    const windowShell = options.windowShell ?? null;
    const requestAnimationFrameFn =
        typeof globalObject?.requestAnimationFrame === "function"
            ? globalObject.requestAnimationFrame.bind(globalObject)
            : null;
    const cancelAnimationFrameFn =
        typeof globalObject?.cancelAnimationFrame === "function"
            ? globalObject.cancelAnimationFrame.bind(globalObject)
            : null;

    /** @type {FileDragSession | null} */
    let activeSession = null;
    /** @type {{ activated: boolean, detachMove: (() => void) | null, itemElements: Array<HTMLElement> } | null} */
    let activeShellDrag = null;
    /** @type {number | null} */
    let pendingMoveRafId = null;
    /** @type {{ x: number, y: number } | null} */
    let pendingMoveCoords = null;
    let suppressClickUntil = 0;

    const cancelPendingMoveRaf = () => {
        if (pendingMoveRafId !== null) {
            cancelAnimationFrameFn?.(pendingMoveRafId);
            pendingMoveRafId = null;
        }
        pendingMoveCoords = null;
    };

    const clearActiveShellDrag = (expectedToken = null) => {
        if (activeShellDrag === null) {
            return;
        }
        if (expectedToken !== null && activeShellDrag !== expectedToken) {
            return;
        }
        activeShellDrag.detachMove?.();
        activeShellDrag.detachMove = null;
        for (const element of activeShellDrag.itemElements) {
            element?.classList?.remove("tree-file-dragging");
        }
        activeShellDrag = null;
    };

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
        cancelPendingMoveRaf();
        detachSessionListeners();
        clearActiveShellDrag();
        if (activeSession === null) {
            return;
        }
        if (activeSession.hasPointerCapture) {
            releasePointerCaptureSafely(activeSession.captureTarget, activeSession.pointerId);
        }
        clearDropHighlights(activeSession);
        for (const element of activeSession.itemElements) {
            element?.classList?.remove("tree-file-dragging");
        }
        if (activeSession.ghostElement?.parentNode) {
            activeSession.ghostElement.parentNode.removeChild(activeSession.ghostElement);
        }
        documentObject.body?.classList?.remove("is-dragging-file");
        activeSession = null;
    };

    const updateDropTarget = (pointerX, pointerY, allowAutoScroll = true) => {
        if (activeSession === null || !Number.isFinite(pointerX) || !Number.isFinite(pointerY)) {
            return;
        }
        if (allowAutoScroll) {
            applyEdgeAutoScroll(
                scrollContainer,
                pointerY,
                AUTO_SCROLL_EDGE_PX,
                AUTO_SCROLL_STEP_PX,
                activeSession.scrollBounds
            );
        }
        positionDragGhost(activeSession.ghostElement, pointerX, pointerY);

        const scrollDelta = readScrollTop(scrollContainer) - activeSession.startScrollTop;
        const resolution = resolveMultiFileDropTarget(
            activeSession.folderMetrics,
            activeSession.rootBounds,
            activeSession.dragEntries,
            pointerX,
            pointerY,
            scrollDelta,
            false
        );

        clearDropHighlights(activeSession);
        activeSession.targetFolderPath = resolution.changed ? resolution.targetFolderPath : null;

        if (!resolution.changed) {
            return;
        }
        if (resolution.targetKind === "folder" && resolution.targetFolderPath !== null) {
            const folderRow =
                activeSession.folderRowsByPath.get(resolution.targetFolderPath) ?? null;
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
            const scrollBounds = readBoundingRect(scrollContainer);
            activeSession.scrollBounds = scrollBounds;
            activeSession.rootBounds =
                scrollContainer !== null ? scrollBounds : readBoundingRect(treeContainer);
            activeSession.startScrollTop = readScrollTop(scrollContainer);
            activeSession.folderMetrics = collectFolderMetrics(treeContainer);
            activeSession.folderRowsByPath = collectFolderRowsByPath(treeContainer);
            activeSession.active = true;
            activeSession.hasPointerCapture = capturePointerSafely(
                activeSession.captureTarget,
                activeSession.pointerId
            );
            for (const element of activeSession.itemElements) {
                element?.classList?.add("tree-file-dragging");
            }
            documentObject.body?.classList?.add("is-dragging-file");
            const ghostLabel =
                activeSession.dragEntries.length > 1
                    ? `${activeSession.dragEntries.length} items`
                    : activeSession.displayName;
            activeSession.ghostElement = mountDragGhost(
                documentObject,
                ghostLabel,
                pointerX,
                pointerY
            );
        }

        if (requestAnimationFrameFn === null) {
            updateDropTarget(pointerX, pointerY);
            return;
        }
        pendingMoveCoords = { x: pointerX, y: pointerY };
        if (pendingMoveRafId === null) {
            pendingMoveRafId = requestAnimationFrameFn(() => {
                pendingMoveRafId = null;
                const coords = pendingMoveCoords;
                pendingMoveCoords = null;
                if (activeSession !== null && activeSession.active && coords !== null) {
                    updateDropTarget(coords.x, coords.y);
                }
            });
        }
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
        cancelPendingMoveRaf();
        if (activeSession.active && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
            updateDropTarget(event.clientX, event.clientY, false);
        }
        const wasActive = activeSession.active;
        const dragEntries = activeSession.dragEntries;
        const sourceRelativePath = activeSession.sourceRelativePath;
        const targetFolderPath = activeSession.targetFolderPath;
        const onDropEntriesToFolder = activeSession.onDropEntriesToFolder;
        const onDropToFolder = activeSession.onDropToFolder;
        cancel();

        if (wasActive) {
            armClickSuppression();
            if (targetFolderPath !== null) {
                if (dragEntries.length > 1 && typeof onDropEntriesToFolder === "function") {
                    onDropEntriesToFolder(dragEntries, targetFolderPath);
                } else if (typeof onDropToFolder === "function") {
                    onDropToFolder(sourceRelativePath, targetFolderPath);
                }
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

            const dragEntries = normalizeBeginDragEntries(dragOptions);
            if (dragEntries.length === 0) {
                return;
            }
            const itemElements = collectUniqueDragElements(dragOptions.itemElement, dragEntries);
            const primaryEntry = dragEntries[0];

            if (windowShell !== null && typeof windowShell.startDrag === "function") {
                clearActiveShellDrag();
                const compactMeta = buildCompactDragTransferMeta(dragEntries);
                const payloadEntries = dragEntries.map((entry) => ({
                    displayName: entry.displayName || entry.relativePath,
                    entityId:
                        typeof entry.entityId === "string" && entry.entityId.length > 0
                            ? entry.entityId
                            : null,
                    kind: entry.kind,
                    relativePath: entry.relativePath,
                }));
                const hintKinds = [];
                if (compactMeta.hasFiles) {
                    hintKinds.push("file");
                }
                if (compactMeta.hasFolders) {
                    hintKinds.push("folder");
                }
                const previewLabel =
                    dragEntries.length > 1
                        ? `${dragEntries.length} items`
                        : primaryEntry.displayName || primaryEntry.relativePath;
                const previewIcon =
                    compactMeta.hasFolders && !compactMeta.hasFiles ? "folder" : "file";
                const dragPointerId = Number.isFinite(event?.pointerId) ? event.pointerId : null;
                const shellDragToken = {
                    activated: false,
                    detachMove: /** @type {(() => void) | null} */ (null),
                    itemElements,
                };
                const handleThresholdMove = (moveEvent) => {
                    if (activeShellDrag !== shellDragToken || shellDragToken.activated) {
                        return;
                    }
                    if (
                        dragPointerId !== null &&
                        Number.isFinite(moveEvent?.pointerId) &&
                        moveEvent.pointerId !== dragPointerId
                    ) {
                        return;
                    }
                    const nextX = Number.isFinite(moveEvent?.clientX) ? moveEvent.clientX : null;
                    const nextY = Number.isFinite(moveEvent?.clientY) ? moveEvent.clientY : null;
                    if (
                        nextX !== null &&
                        nextY !== null &&
                        Math.hypot(nextX - startPointerX, nextY - startPointerY) >=
                            DRAG_ACTIVATION_THRESHOLD_PX
                    ) {
                        shellDragToken.activated = true;
                        for (const element of shellDragToken.itemElements) {
                            element?.classList?.add("tree-file-dragging");
                        }
                        shellDragToken.detachMove?.();
                        shellDragToken.detachMove = null;
                    }
                };
                documentObject.addEventListener("pointermove", handleThresholdMove, {
                    passive: true,
                });
                shellDragToken.detachMove = () => {
                    documentObject.removeEventListener("pointermove", handleThresholdMove);
                };
                activeShellDrag = shellDragToken;
                void windowShell
                    .startDrag(event, {
                        allowedEffects: ["move", "copy"],
                        hints: {
                            hasFiles: compactMeta.hasFiles,
                            hasFolders: compactMeta.hasFolders,
                            itemCount: dragEntries.length,
                            kinds: hintKinds,
                        },
                        itemCount: dragEntries.length,
                        payload: { entries: payloadEntries },
                        preview: {
                            count: dragEntries.length,
                            icon: previewIcon,
                            label: previewLabel,
                        },
                        samePluginMeta: compactMeta,
                        types: [VAULT_FILES_TRANSFER_TYPE],
                    })
                    .then(() => {
                        clearActiveShellDrag(shellDragToken);
                    })
                    .catch(() => {
                        clearActiveShellDrag(shellDragToken);
                    });
                return;
            }

            const pointerId = Number.isFinite(event?.pointerId) ? event.pointerId : null;
            const captureTarget = /** @type {HTMLElement | null} */ (
                event?.currentTarget ?? event?.target ?? null
            );

            activeSession = {
                active: false,
                captureTarget,
                displayName: primaryEntry.displayName || primaryEntry.relativePath,
                dragEntries,
                dragKind: primaryEntry.kind,
                folderMetrics: [],
                folderRowsByPath: new Map(),
                ghostElement: null,
                hasPointerCapture: false,
                highlightedFolderRow: null,
                highlightedRoot: false,
                itemElement: dragOptions.itemElement,
                itemElements,
                onDropEntriesToFolder:
                    typeof dragOptions.onDropEntriesToFolder === "function"
                        ? dragOptions.onDropEntriesToFolder
                        : null,
                onDropToFolder: dragOptions.onDropToFolder,
                pointerId,
                rootBounds: null,
                scrollBounds: null,
                sourceRelativePath: primaryEntry.relativePath,
                startPointerX,
                startPointerY,
                startScrollTop: 0,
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
            return (
                (activeSession !== null && activeSession.active) ||
                (activeShellDrag !== null && activeShellDrag.activated)
            );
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
 * Builds a `windowShell.registerDropTarget` handler for one `app-docs` window supporting:
 * - Moving or `Ctrl`-copying single or multi-selected vault files and folders onto any folder or
 *   vault root in the Left `Files` drawer (`stratomicon/vault-files`).
 * - Moving, copying, or streaming-importing single or multi-selected OS entries from external
 *   plugins (such as `Files`) or directly from the OS (`stratomicon/system-fs-entries`).
 * - Opening dragged vault files directly when dropped onto a sibling window's central viewport.
 * @param {{
 *   getScrollContainer: () => HTMLElement | null,
 *   getTreeContainer: () => HTMLElement | null,
 *   getVaultContext?: () => import("./file_tree_drop_model.js").DropVaultContext | null,
 *   getVaultGeneration?: () => number,
 *   getViewportContainer: () => HTMLElement | null,
 *   isDisposed?: () => boolean,
 *   onBatchComplete?: (summary: {
 *     copiedCount: number,
 *     failedCount: number,
 *     importedCount: number,
 *     movedCount: number,
 *     skippedCount: number,
 *     skippedOutsideEntries: ReadonlyArray<{ isDir: boolean, name: string, path: string, reason: "folder" | "nom_file" }>,
 *     targetFolderPath: string,
 *     totalRequested: number,
 *   }) => void,
 *   onCopyEntriesToFolder?: (entries: Array<FileTreeDragEntry>, targetFolderPath: string) => Promise<boolean> | boolean,
 *   onCopyFileToFolder: (sourceRelativePath: string, targetFolderPath: string, options?: { suppressNotice?: boolean }) => Promise<boolean> | boolean,
 *   onCopyFolderToFolder?: (sourceFolderPath: string, targetFolderPath: string, options?: { suppressNotice?: boolean }) => Promise<boolean> | boolean,
 *   onImportSystemFilesToFolder?: (hostPaths: ReadonlyArray<string>, targetFolderPath: string) => Promise<ReadonlyArray<string>> | ReadonlyArray<string>,
 *   onMoveEntriesToFolder?: (entries: Array<FileTreeDragEntry>, targetFolderPath: string) => Promise<boolean> | boolean,
 *   onMoveFileToFolder: (sourceRelativePath: string, targetFolderPath: string, options?: { suppressNotice?: boolean }) => Promise<boolean> | boolean,
 *   onMoveFolderToFolder: (sourceFolderPath: string, targetFolderPath: string, options?: { suppressNotice?: boolean }) => Promise<boolean> | boolean,
 *   onOpenDroppedFile: (entry: { entityId: string | null, inNewWindow?: boolean, relativePath: string }) => Promise<void> | void,
 * }} options Drop target bindings.
 * @returns {WindowDropTargetSpec}
 */
export function createFileTreeDropTarget(options) {
    const {
        getScrollContainer,
        getTreeContainer,
        getVaultContext = null,
        getVaultGeneration = null,
        getViewportContainer,
        isDisposed = null,
        onBatchComplete = null,
        onCopyEntriesToFolder = null,
        onCopyFileToFolder,
        onCopyFolderToFolder = null,
        onImportSystemFilesToFolder = null,
        onMoveEntriesToFolder = null,
        onMoveFileToFolder,
        onMoveFolderToFolder,
        onOpenDroppedFile,
    } = options;

    /** @type {number | null} */
    let cachedSessionId = null;
    /** @type {Array<FolderDropRectMetric>} */
    let cachedFolderMetrics = [];
    /** @type {Map<string, Element>} */
    let cachedFolderRowsByPath = new Map();
    /** @type {{ bottom: number, left: number, right: number, top: number } | null} */
    let cachedRootBounds = null;
    /** @type {{ bottom: number, left: number, right: number, top: number } | null} */
    let cachedScrollBounds = null;
    let cachedStartScrollTop = 0;
    /** @type {Element | null} */
    let highlightedFolderRow = null;
    /** @type {HTMLElement | null} */
    let highlightedRootTree = null;

    const clearHighlights = () => {
        if (highlightedFolderRow !== null) {
            highlightedFolderRow.classList.remove("tree-folder-drop-target");
            highlightedFolderRow = null;
        }
        if (highlightedRootTree !== null) {
            highlightedRootTree.classList.remove("file-tree-drop-root");
            highlightedRootTree = null;
        }
    };

    const resetCache = () => {
        cachedSessionId = null;
        cachedFolderMetrics = [];
        cachedFolderRowsByPath = new Map();
        cachedRootBounds = null;
        cachedScrollBounds = null;
        cachedStartScrollTop = 0;
    };

    const ensureTreeMetrics = (sessionId, scrollContainer, treeContainer) => {
        if (cachedSessionId === sessionId && cachedRootBounds !== null) {
            return;
        }
        cachedSessionId = sessionId;
        cachedScrollBounds = readBoundingRect(scrollContainer);
        cachedRootBounds =
            scrollContainer !== null ? cachedScrollBounds : readBoundingRect(treeContainer);
        cachedStartScrollTop = readScrollTop(scrollContainer);
        cachedFolderMetrics = collectFolderMetrics(treeContainer);
        cachedFolderRowsByPath = collectFolderRowsByPath(treeContainer);
    };

    const canCopyFolders =
        typeof onCopyFolderToFolder === "function" || typeof onCopyEntriesToFolder === "function";

    const isPointOverViewport = (pointerX, pointerY) => {
        const viewportContainer = getViewportContainer();
        if (viewportContainer === null || isElementHidden(viewportContainer)) {
            return false;
        }
        const viewportRect = readBoundingRect(viewportContainer);
        if (viewportRect === null) {
            return false;
        }
        if (viewportRect.right === viewportRect.left && viewportRect.bottom === viewportRect.top) {
            return true;
        }
        return isPointInsideRect(viewportRect, pointerX, pointerY);
    };

    const resolveTreeDestination = (sessionId, pointerX, pointerY, allowAutoScroll) => {
        const treeContainer = getTreeContainer();
        const scrollContainer = getScrollContainer();
        if (treeContainer === null || isElementHidden(treeContainer)) {
            return null;
        }
        ensureTreeMetrics(sessionId, scrollContainer, treeContainer);
        if (!isPointInsideRect(cachedRootBounds, pointerX, pointerY)) {
            return null;
        }
        if (allowAutoScroll) {
            applyEdgeAutoScroll(
                scrollContainer,
                pointerY,
                AUTO_SCROLL_EDGE_PX,
                AUTO_SCROLL_STEP_PX,
                cachedScrollBounds
            );
        }
        const scrollDelta = readScrollTop(scrollContainer) - cachedStartScrollTop;
        const resolution = resolveFileDropTarget(
            cachedFolderMetrics,
            cachedRootBounds,
            "__drop_target_probe__",
            pointerX,
            pointerY,
            scrollDelta,
            "file",
            true
        );
        return { resolution, treeContainer };
    };

    const resolveHoverIntent = (offer, summary) => {
        const allowedEffects = Array.isArray(offer?.allowedEffects) && offer.allowedEffects.length > 0
            ? offer.allowedEffects
            : ["move"];
        const canCopyAll = allowedEffects.includes("copy") && (!summary.hasFolders || canCopyFolders);

        if (summary.sourceOrigin === "os") {
            const effect = allowedEffects.includes("copy") ? "copy" : allowedEffects[0];
            return { effect, verb: /** @type {"Import"} */ ("Import") };
        }
        if (!summary.hasVaultFiles && summary.hasSystemFsEntries && summary.inVaultHint === false) {
            const effect = allowedEffects.includes("copy") ? "copy" : allowedEffects[0];
            return { effect, verb: /** @type {"Import"} */ ("Import") };
        }
        if (offer.requestedEffect === "copy" && canCopyAll) {
            return { effect: /** @type {"copy"} */ ("copy"), verb: /** @type {"Copy"} */ ("Copy") };
        }
        if (allowedEffects.includes("move")) {
            return { effect: /** @type {"move"} */ ("move"), verb: /** @type {"Move"} */ ("Move") };
        }
        if (canCopyAll) {
            return { effect: /** @type {"copy"} */ ("copy"), verb: /** @type {"Copy"} */ ("Copy") };
        }
        return { effect: allowedEffects[0], verb: allowedEffects[0] === "copy" ? "Copy" : "Move" };
    };

    return {
        accepts: [VAULT_FILES_TRANSFER_TYPE, SYSTEM_FS_ENTRIES_TRANSFER_TYPE],
        onDragLeave() {
            clearHighlights();
            resetCache();
        },
        onDragOver(offer) {
            const summary = resolveDropOfferSummary(offer);
            if (!summary.hasVaultFiles && !summary.hasSystemFsEntries) {
                clearHighlights();
                return { accepted: false };
            }
            const { effect, verb } = resolveHoverIntent(offer, summary);
            const treeMatch = resolveTreeDestination(
                offer.sessionId,
                offer.clientX,
                offer.clientY,
                true
            );
            if (treeMatch !== null) {
                clearHighlights();
                const targetFolderPath = treeMatch.resolution.targetFolderPath;
                if (!treeMatch.resolution.changed || targetFolderPath === null) {
                    return { accepted: false };
                }
                const allowSameParent =
                    effect === "copy" && (!summary.hasFolders || canCopyFolders);
                if (summary.compactMeta !== null) {
                    if (
                        targetFolderPath.length > 0 &&
                        summary.compactMeta.folderPaths.some((folderPath) =>
                            isPathInsideFolder(targetFolderPath, folderPath)
                        )
                    ) {
                        return { accepted: false };
                    }
                    if (
                        !allowSameParent &&
                        !summary.compactMeta.truncated &&
                        summary.compactMeta.uniqueParentFolders.length === 1 &&
                        summary.compactMeta.uniqueParentFolders[0] === targetFolderPath
                    ) {
                        return { accepted: false };
                    }
                } else if (summary.samePluginEntries.length > 0) {
                    if (
                        targetFolderPath.length > 0 &&
                        summary.samePluginEntries.some(
                            (entry) =>
                                entry.kind === "folder" &&
                                isPathInsideFolder(targetFolderPath, entry.relativePath)
                        )
                    ) {
                        return { accepted: false };
                    }
                    const batchPlan = planVaultDropBatch(
                        summary.samePluginEntries,
                        targetFolderPath,
                        effect,
                        { allowSameParent }
                    );
                    if (batchPlan.actionableEntries.length === 0) {
                        return { accepted: false };
                    }
                }
                if (treeMatch.resolution.targetKind === "folder") {
                    const folderRow = cachedFolderRowsByPath.get(targetFolderPath) ?? null;
                    if (folderRow !== null) {
                        folderRow.classList.add("tree-folder-drop-target");
                        highlightedFolderRow = folderRow;
                    }
                } else if (treeMatch.resolution.targetKind === "root") {
                    treeMatch.treeContainer.classList.add("file-tree-drop-root");
                    highlightedRootTree = treeMatch.treeContainer;
                }
                return {
                    accepted: true,
                    effect,
                    label: formatDropActionLabel({
                        count: summary.itemCount,
                        targetFolderPath,
                        verb: /** @type {"Copy" | "Import" | "Move"} */ (verb),
                    }),
                };
            }

            clearHighlights();
            if (
                summary.sourceOrigin !== "os" &&
                !offer.isSameWindow &&
                summary.hasVaultFiles &&
                summary.hasFiles &&
                !summary.hasFolders &&
                isPointOverViewport(offer.clientX, offer.clientY)
            ) {
                return {
                    accepted: true,
                    effect: offer.allowedEffects.includes("copy")
                        ? "copy"
                        : offer.allowedEffects[0],
                    label: summary.itemCount > 1 ? `Open ${summary.itemCount} files` : "Open in window",
                };
            }
            return { accepted: false };
        },
        async onDrop(transfer) {
            const vaultEntries = extractDroppedVaultFileEntries(transfer);
            const systemEntries =
                vaultEntries.length === 0 ? extractDroppedSystemFsEntries(transfer) : [];
            const treeMatch =
                vaultEntries.length > 0 || systemEntries.length > 0
                    ? resolveTreeDestination(
                          transfer.sessionId,
                          transfer.clientX,
                          transfer.clientY,
                          false
                      )
                    : null;

            clearHighlights();
            resetCache();

            if (vaultEntries.length === 0 && systemEntries.length === 0) {
                return { accepted: false };
            }

            const allowedEffects =
                Array.isArray(transfer?.allowedEffects) && transfer.allowedEffects.length > 0
                    ? transfer.allowedEffects
                    : ["move"];
            const sourceOrigin = transfer?.sourceOrigin === "os" ? "os" : "internal";
            const capturedGeneration =
                typeof getVaultGeneration === "function" ? getVaultGeneration() : null;
            const checkDropStale = () =>
                Boolean(isDisposed?.()) ||
                (capturedGeneration !== null &&
                    typeof getVaultGeneration === "function" &&
                    getVaultGeneration() !== capturedGeneration);

            if (treeMatch !== null) {
                const targetFolderPath = treeMatch.resolution.targetFolderPath;
                if (!treeMatch.resolution.changed || targetFolderPath === null) {
                    return { accepted: false };
                }

                const classified =
                    vaultEntries.length > 0
                        ? {
                              insideVaultEntries: vaultEntries,
                              outsideImportFilePaths: /** @type {Array<string>} */ ([]),
                              skippedOutsideEntries: /** @type {Array<{ isDir: boolean, name: string, path: string, reason: "folder" | "nom_file" }>} */ ([]),
                          }
                        : classifySystemDropEntriesForVault(systemEntries, getVaultContext?.());

                const hasInsideFolders = classified.insideVaultEntries.some(
                    (entry) => entry.kind === "folder"
                );
                const requestedVaultEffect =
                    sourceOrigin === "os"
                        ? "copy"
                        : transfer.effect === "copy" &&
                            allowedEffects.includes("copy") &&
                            (!hasInsideFolders || canCopyFolders)
                          ? "copy"
                          : "move";
                const allowSameParent =
                    sourceOrigin !== "os" && requestedVaultEffect === "copy";

                if (
                    targetFolderPath.length > 0 &&
                    classified.outsideImportFilePaths.length === 0 &&
                    classified.insideVaultEntries.some(
                        (entry) =>
                            entry.kind === "folder" &&
                            isPathInsideFolder(targetFolderPath, entry.relativePath)
                    )
                ) {
                    return { accepted: false };
                }

                const batchPlan = planVaultDropBatch(
                    classified.insideVaultEntries,
                    targetFolderPath,
                    requestedVaultEffect,
                    { allowSameParent }
                );
                const totalRequested =
                    vaultEntries.length > 0 ? vaultEntries.length : systemEntries.length;

                if (
                    classified.outsideImportFilePaths.length === 0 &&
                    classified.skippedOutsideEntries.length === 0 &&
                    batchPlan.actionableEntries.length > 0 &&
                    (batchPlan.actionableEntries.length > 1 || totalRequested > 1)
                ) {
                    if (
                        requestedVaultEffect === "copy" &&
                        typeof onCopyEntriesToFolder === "function"
                    ) {
                        const copied = Boolean(
                            await onCopyEntriesToFolder(
                                batchPlan.actionableEntries,
                                targetFolderPath
                            )
                        );
                        if (checkDropStale() || !copied) {
                            return { accepted: false };
                        }
                        return {
                            accepted: true,
                            effect: allowedEffects.includes("copy") ? "copy" : transfer.effect,
                        };
                    }
                    if (
                        requestedVaultEffect === "move" &&
                        typeof onMoveEntriesToFolder === "function"
                    ) {
                        const moved = Boolean(
                            await onMoveEntriesToFolder(
                                batchPlan.actionableEntries,
                                targetFolderPath
                            )
                        );
                        if (checkDropStale() || !moved) {
                            return { accepted: false };
                        }
                        return {
                            accepted: true,
                            effect: allowedEffects.includes("move") ? "move" : transfer.effect,
                        };
                    }
                }

                const suppressItemNotice =
                    totalRequested > 1 ||
                    classified.outsideImportFilePaths.length > 0 ||
                    classified.skippedOutsideEntries.length > 0;
                const itemOptions = suppressItemNotice ? { suppressNotice: true } : undefined;
                let movedCount = 0;
                let copiedCount = 0;
                let failedCount = 0;
                let importedCount = 0;

                for (const entry of batchPlan.actionableEntries) {
                    if (checkDropStale()) {
                        break;
                    }
                    let succeeded = false;
                    if (entry.kind === "folder") {
                        if (
                            requestedVaultEffect === "copy" &&
                            typeof onCopyFolderToFolder === "function"
                        ) {
                            succeeded = Boolean(
                                await onCopyFolderToFolder(
                                    entry.relativePath,
                                    targetFolderPath,
                                    itemOptions
                                )
                            );
                        } else if (requestedVaultEffect === "move") {
                            succeeded = Boolean(
                                await onMoveFolderToFolder(
                                    entry.relativePath,
                                    targetFolderPath,
                                    itemOptions
                                )
                            );
                        }
                    } else if (requestedVaultEffect === "copy") {
                        succeeded = Boolean(
                            await onCopyFileToFolder(
                                entry.relativePath,
                                targetFolderPath,
                                itemOptions
                            )
                        );
                    } else {
                        succeeded = Boolean(
                            await onMoveFileToFolder(
                                entry.relativePath,
                                targetFolderPath,
                                itemOptions
                            )
                        );
                    }
                    if (checkDropStale()) {
                        break;
                    }
                    if (succeeded) {
                        if (requestedVaultEffect === "copy") {
                            copiedCount += 1;
                        } else {
                            movedCount += 1;
                        }
                    } else {
                        failedCount += 1;
                    }
                }

                if (
                    !checkDropStale() &&
                    classified.outsideImportFilePaths.length > 0 &&
                    typeof onImportSystemFilesToFolder === "function"
                ) {
                    const imported = await onImportSystemFilesToFolder(
                        classified.outsideImportFilePaths,
                        targetFolderPath
                    );
                    if (!checkDropStale() && Array.isArray(imported)) {
                        importedCount = imported.length;
                    }
                }

                if (!checkDropStale()) {
                    onBatchComplete?.({
                        copiedCount,
                        failedCount,
                        importedCount,
                        movedCount,
                        skippedCount: batchPlan.skippedCount,
                        skippedOutsideEntries: classified.skippedOutsideEntries,
                        targetFolderPath,
                        totalRequested,
                    });
                }

                const succeededTotal = movedCount + copiedCount + importedCount;
                if (succeededTotal === 0) {
                    return { accepted: false };
                }
                const resolvedEffect =
                    importedCount > 0 || copiedCount > 0
                        ? allowedEffects.includes("copy")
                            ? "copy"
                            : transfer.effect
                        : allowedEffects.includes("move")
                          ? "move"
                          : transfer.effect;
                return { accepted: true, effect: resolvedEffect };
            }

            const fileEntries = vaultEntries.filter((entry) => entry.kind === "file");
            if (
                sourceOrigin !== "os" &&
                !transfer.isSameWindow &&
                fileEntries.length > 0 &&
                fileEntries.length === vaultEntries.length &&
                isPointOverViewport(transfer.clientX, transfer.clientY)
            ) {
                for (let index = 0; index < fileEntries.length; index += 1) {
                    if (checkDropStale()) {
                        break;
                    }
                    const entry = fileEntries[index];
                    await onOpenDroppedFile({
                        entityId: entry.entityId,
                        inNewWindow: index > 0,
                        relativePath: entry.relativePath,
                    });
                }
                return { accepted: true, effect: transfer.effect };
            }
            return { accepted: false };
        },
    };
}

/**
 * Resolves the drop folder path for dragging `sourceRelativePath` to viewport coordinates `(pointerX, pointerY)`.
 * Picks the deepest nested folder containing the pointer, or vault root `""` when over root tree space.
 * Returns `changed: false` when the pointer is outside the tree or resolves to the file's current parent folder
 * (unless `allowSameParent` is true for file copy operations).
 * @param {Array<FolderDropRectMetric>} folderMetrics Bounding rectangles of rendered folder groups.
 * @param {{ bottom: number, left: number, right: number, top: number } | null} rootBounds Bounding rect of the tree pane.
 * @param {string} sourceRelativePath Normalized relative path of the dragged file.
 * @param {number} pointerX Active pointer viewport X coordinate.
 * @param {number} pointerY Active pointer viewport Y coordinate.
 * @param {number} [folderScrollOffsetY] Optional scroll delta added to `pointerY` against cached folder rects.
 * @param {"file" | "folder"} [dragKind] Dragged item kind.
 * @param {boolean} [allowSameParent] Whether dropping onto the source's current parent folder is valid (copy mode).
 * @returns {{ changed: boolean, targetFolderPath: string | null, targetKind: "folder" | "root" | null }}
 */
export function resolveFileDropTarget(
    folderMetrics,
    rootBounds,
    sourceRelativePath,
    pointerX,
    pointerY,
    folderScrollOffsetY = 0,
    dragKind = "file",
    allowSameParent = false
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

    const folderPointerY =
        pointerY + (Number.isFinite(folderScrollOffsetY) ? folderScrollOffsetY : 0);
    const currentParent = parentFolderPath(sourceRelativePath);
    const normalizedSource = sourceRelativePath.replace(/^\/+|\/+$/g, "");
    /** @type {FolderDropRectMetric | null} */
    let bestFolder = null;
    for (const metric of folderMetrics ?? []) {
        if (!metric || typeof metric.folderPath !== "string" || metric.folderPath.length === 0) {
            continue;
        }
        if (
            dragKind === "folder" &&
            (metric.folderPath === normalizedSource ||
                metric.folderPath.startsWith(`${normalizedSource}/`))
        ) {
            continue;
        }
        if (!isPointInsideRect(metric, pointerX, folderPointerY)) {
            continue;
        }
        if (bestFolder === null || metric.depth > bestFolder.depth) {
            bestFolder = metric;
        }
    }

    const resolvedFolder = bestFolder !== null ? bestFolder.folderPath : "";
    const resolvedKind = bestFolder !== null ? "folder" : "root";
    if (!allowSameParent && resolvedFolder === currentParent) {
        return { changed: false, targetFolderPath: resolvedFolder, targetKind: null };
    }
    return {
        changed: true,
        targetFolderPath: resolvedFolder,
        targetKind: resolvedKind,
    };
}

/**
 * Resolves the drop destination for one or more dragged files/folders against `folderMetrics`
 * and `rootBounds`. Rejects drops onto any selected folder or its descendant, and rejects move
 * drops when every dragged entry already resides inside the resolved target folder.
 * @param {Array<FolderDropRectMetric>} folderMetrics Bounding rectangles of rendered folder groups.
 * @param {{ bottom: number, left: number, right: number, top: number } | null} rootBounds Bounding rect of the tree pane.
 * @param {ReadonlyArray<{ kind?: "file" | "folder", parentFolder?: string, relativePath: string }> | import("./file_tree_selection.js").CompactTreeDragMeta} draggedEntriesOrMeta Dragged entries or compact drag metadata.
 * @param {number} pointerX Active pointer viewport X coordinate.
 * @param {number} pointerY Active pointer viewport Y coordinate.
 * @param {number} [folderScrollOffsetY] Optional scroll delta added to `pointerY`.
 * @param {boolean} [allowSameParent] Whether dropping onto existing parent folder is valid (copy mode).
 * @returns {{ changed: boolean, targetFolderPath: string | null, targetKind: "folder" | "root" | null }}
 */
export function resolveMultiFileDropTarget(
    folderMetrics,
    rootBounds,
    draggedEntriesOrMeta,
    pointerX,
    pointerY,
    folderScrollOffsetY = 0,
    allowSameParent = false
) {
    if (
        !draggedEntriesOrMeta ||
        !Number.isFinite(pointerX) ||
        !Number.isFinite(pointerY) ||
        !isPointInsideRect(rootBounds, pointerX, pointerY)
    ) {
        return { changed: false, targetFolderPath: null, targetKind: null };
    }

    const isRawEntriesArray = Array.isArray(draggedEntriesOrMeta);
    /** @type {import("./file_tree_selection.js").CompactTreeDragMeta | null} */
    const meta = isRawEntriesArray
        ? null
        : /** @type {import("./file_tree_selection.js").CompactTreeDragMeta} */ (
              draggedEntriesOrMeta
          );
    const rawEntries = isRawEntriesArray
        ? draggedEntriesOrMeta.filter(
              (entry) =>
                  entry &&
                  typeof entry.relativePath === "string" &&
                  normalizeVaultRelativePath(entry.relativePath).length > 0
          )
        : null;
    if (isRawEntriesArray ? rawEntries.length === 0 : !meta || meta.count === 0) {
        return { changed: false, targetFolderPath: null, targetKind: null };
    }

    const folderPointerY =
        pointerY + (Number.isFinite(folderScrollOffsetY) ? folderScrollOffsetY : 0);
    /** @type {FolderDropRectMetric | null} */
    let bestFolder = null;
    for (const metric of folderMetrics ?? []) {
        if (!metric || typeof metric.folderPath !== "string" || metric.folderPath.length === 0) {
            continue;
        }
        if (!isPointInsideRect(metric, pointerX, folderPointerY)) {
            continue;
        }
        if (bestFolder === null || metric.depth > bestFolder.depth) {
            bestFolder = metric;
        }
    }

    const resolvedFolder = bestFolder !== null ? bestFolder.folderPath : "";
    const resolvedKind = bestFolder !== null ? "folder" : "root";

    if (isRawEntriesArray && rawEntries !== null) {
        let allSameParent = true;
        for (const entry of rawEntries) {
            const normalizedPath = normalizeVaultRelativePath(entry.relativePath);
            if (
                resolvedFolder.length > 0 &&
                entry.kind === "folder" &&
                isPathInsideFolder(resolvedFolder, normalizedPath)
            ) {
                return { changed: false, targetFolderPath: resolvedFolder, targetKind: null };
            }
            if (parentFolderPath(normalizedPath) !== resolvedFolder) {
                allSameParent = false;
            }
        }
        if (!allowSameParent && allSameParent) {
            return { changed: false, targetFolderPath: resolvedFolder, targetKind: null };
        }
        return {
            changed: true,
            targetFolderPath: resolvedFolder,
            targetKind: resolvedKind,
        };
    }

    if (resolvedFolder.length > 0 && Array.isArray(meta?.folderPaths)) {
        for (const selectedFolder of meta.folderPaths) {
            if (isPathInsideFolder(resolvedFolder, selectedFolder)) {
                return { changed: false, targetFolderPath: resolvedFolder, targetKind: null };
            }
        }
    }

    if (
        !allowSameParent &&
        !meta?.truncated &&
        Array.isArray(meta?.uniqueParentFolders) &&
        meta.uniqueParentFolders.length === 1 &&
        meta.uniqueParentFolders[0] === resolvedFolder
    ) {
        return { changed: false, targetFolderPath: resolvedFolder, targetKind: null };
    }

    return {
        changed: true,
        targetFolderPath: resolvedFolder,
        targetKind: resolvedKind,
    };
}

/**
 * Deduplicates dragged row DOM elements so all dragged rows share `.tree-file-dragging` state.
 * @param {HTMLElement | null | undefined} primaryElement Primary dragged element.
 * @param {ReadonlyArray<FileTreeDragEntry>} entries Dragged entries.
 * @returns {Array<HTMLElement>}
 */
function collectUniqueDragElements(primaryElement, entries) {
    /** @type {Array<HTMLElement>} */
    const elements = [];
    /** @type {Set<HTMLElement>} */
    const seen = new Set();
    if (primaryElement && !seen.has(primaryElement)) {
        seen.add(primaryElement);
        elements.push(primaryElement);
    }
    for (const entry of entries) {
        if (entry?.itemElement && !seen.has(entry.itemElement)) {
            seen.add(entry.itemElement);
            elements.push(entry.itemElement);
        }
    }
    return elements;
}

/**
 * Normalizes `beginDrag` single- or multi-entry options into a clean array of dragged entries.
 * @param {Record<string, any>} dragOptions Caller drag options.
 * @returns {Array<FileTreeDragEntry>}
 */
function normalizeBeginDragEntries(dragOptions) {
    if (Array.isArray(dragOptions?.entries) && dragOptions.entries.length > 0) {
        /** @type {Array<FileTreeDragEntry>} */
        const normalized = [];
        for (const entry of dragOptions.entries) {
            if (!entry || typeof entry.relativePath !== "string") {
                continue;
            }
            const cleanPath = normalizeVaultRelativePath(entry.relativePath);
            if (cleanPath.length === 0) {
                continue;
            }
            normalized.push({
                displayName: entry.displayName || cleanPath,
                entityId:
                    typeof entry.entityId === "string" && entry.entityId.length > 0
                        ? entry.entityId
                        : null,
                itemElement: entry.itemElement ?? null,
                kind: entry.kind === "folder" ? "folder" : "file",
                relativePath: cleanPath,
            });
        }
        return normalized;
    }
    const cleanPath = normalizeVaultRelativePath(dragOptions?.relativePath);
    if (cleanPath.length === 0) {
        return [];
    }
    return [
        {
            displayName: dragOptions.displayName || cleanPath,
            entityId:
                typeof dragOptions.entityId === "string" && dragOptions.entityId.length > 0
                    ? dragOptions.entityId
                    : null,
            itemElement: dragOptions.itemElement ?? null,
            kind: dragOptions.dragKind === "folder" ? "folder" : "file",
            relativePath: cleanPath,
        },
    ];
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
 * Indexes rendered `.tree-folder-row` elements by `data-folder-path` once at drag activation.
 * @param {HTMLElement | null} treeContainer File-tree root container.
 * @returns {Map<string, Element>}
 */
function collectFolderRowsByPath(treeContainer) {
    /** @type {Map<string, Element>} */
    const rowsByPath = new Map();
    if (treeContainer === null || typeof treeContainer.querySelectorAll !== "function") {
        return rowsByPath;
    }
    const rows = Array.from(treeContainer.querySelectorAll(".tree-folder-row"));
    for (const row of rows) {
        const folderPath = row.getAttribute?.("data-folder-path") ?? "";
        if (folderPath.length > 0) {
            rowsByPath.set(folderPath, row);
        }
    }
    return rowsByPath;
}

function isElementHidden(element) {
    let current = /** @type {HTMLElement | null} */ (element);
    while (current !== null && current !== undefined) {
        if (current.hidden) {
            return true;
        }
        current = /** @type {HTMLElement | null} */ (current.parentNode ?? null);
    }
    return false;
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
    if (ghost.style) {
        ghost.style.left = "0px";
        ghost.style.top = "0px";
    }
    positionDragGhost(ghost, pointerX, pointerY);
    documentObject.body.appendChild(ghost);
    return ghost;
}

/**
 * Positions the floating drag ghost slightly offset from the pointer coordinates via `translate3d`.
 * @param {HTMLDivElement | null} ghostElement Floating drag ghost element.
 * @param {number} pointerX Active pointer X coordinate.
 * @param {number} pointerY Active pointer Y coordinate.
 */
function positionDragGhost(ghostElement, pointerX, pointerY) {
    if (ghostElement === null || !ghostElement.style) {
        return;
    }
    ghostElement.style.transform = `translate3d(${Math.round(pointerX + GHOST_OFFSET_X_PX)}px, ${Math.round(pointerY + GHOST_OFFSET_Y_PX)}px, 0)`;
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
 * Reads a finite scroll offset from `scrollContainer`, defaulting to `0` when unavailable.
 * @param {HTMLElement | null} scrollContainer Scrollable container element.
 * @returns {number}
 */
function readScrollTop(scrollContainer) {
    return scrollContainer !== null && Number.isFinite(scrollContainer.scrollTop)
        ? scrollContainer.scrollTop
        : 0;
}
