// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pointer-based drag-and-drop controller and geometry hit-tester for moving files onto folders in the sidepanel.
 */

import {
    applyEdgeAutoScroll,
    capturePointerSafely,
    releasePointerCaptureSafely,
} from "./pointer_drag_utils.js";
import { parentFolderPath } from "./workspace_model.js";

const AUTO_SCROLL_EDGE_PX = 40;
const AUTO_SCROLL_STEP_PX = 12;
const CLICK_SUPPRESSION_WINDOW_MS = 250;
const DRAG_ACTIVATION_THRESHOLD_PX = 6;
const GHOST_OFFSET_X_PX = 14;
const GHOST_OFFSET_Y_PX = 12;
export const VAULT_FILES_TRANSFER_TYPE = "stratomicon/vault-files";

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
 *   dragKind: "file" | "folder",
 *   folderMetrics: Array<FolderDropRectMetric>,
 *   folderRowsByPath: Map<string, Element>,
 *   ghostElement: HTMLDivElement | null,
 *   hasPointerCapture: boolean,
 *   highlightedFolderRow: Element | null,
 *   highlightedRoot: boolean,
 *   itemElement: HTMLElement,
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
    /** @type {{ activated: boolean, detachMove: (() => void) | null, itemElement: HTMLElement | null } | null} */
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
        activeShellDrag.itemElement?.classList?.remove("tree-file-dragging");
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
        activeSession.itemElement.classList.remove("tree-file-dragging");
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
        const resolution = resolveFileDropTarget(
            activeSession.folderMetrics,
            activeSession.rootBounds,
            activeSession.sourceRelativePath,
            pointerX,
            pointerY,
            scrollDelta,
            activeSession.dragKind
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
            activeSession.itemElement.classList.add("tree-file-dragging");
            documentObject.body?.classList?.add("is-dragging-file");
            activeSession.ghostElement = mountDragGhost(
                documentObject,
                activeSession.displayName,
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

            if (windowShell !== null && typeof windowShell.startDrag === "function") {
                clearActiveShellDrag();
                const dragKind = dragOptions.dragKind === "folder" ? "folder" : "file";
                const displayName = dragOptions.displayName || dragOptions.relativePath;
                const entry = {
                    displayName,
                    entityId:
                        typeof dragOptions.entityId === "string" && dragOptions.entityId.length > 0
                            ? dragOptions.entityId
                            : null,
                    kind: dragKind,
                    relativePath: dragOptions.relativePath,
                };
                const dragPointerId = Number.isFinite(event?.pointerId) ? event.pointerId : null;
                const shellDragToken = {
                    activated: false,
                    detachMove: /** @type {(() => void) | null} */ (null),
                    itemElement: dragOptions.itemElement ?? null,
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
                        shellDragToken.itemElement?.classList?.add("tree-file-dragging");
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
                        allowedEffects: dragKind === "folder" ? ["move"] : ["move", "copy"],
                        hints: { kinds: [dragKind] },
                        itemCount: 1,
                        payload: { entries: [entry] },
                        preview: {
                            count: 1,
                            icon: dragKind === "folder" ? "folder" : "file",
                            label: displayName,
                        },
                        samePluginMeta: {
                            entries: [
                                {
                                    kind: dragKind,
                                    parentFolder: parentFolderPath(dragOptions.relativePath),
                                    relativePath: dragOptions.relativePath,
                                },
                            ],
                        },
                        types: [VAULT_FILES_TRANSFER_TYPE],
                    })
                    .then((result) => {
                        clearActiveShellDrag(shellDragToken);
                        if (result && (result.accepted || !result.cancelled)) {
                            armClickSuppression();
                        }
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
                displayName: dragOptions.displayName || dragOptions.relativePath,
                dragKind: dragOptions.dragKind === "folder" ? "folder" : "file",
                folderMetrics: [],
                folderRowsByPath: new Map(),
                ghostElement: null,
                hasPointerCapture: false,
                highlightedFolderRow: null,
                highlightedRoot: false,
                itemElement: dragOptions.itemElement,
                onDropToFolder: dragOptions.onDropToFolder,
                pointerId,
                rootBounds: null,
                scrollBounds: null,
                sourceRelativePath: dragOptions.relativePath,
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
 * - Moving or `Ctrl`-copying files and folders onto any folder or vault root in the Left Files drawer.
 * - Opening a dragged file directly when dropped onto a sibling window's central viewport.
 * @param {{
 *   getScrollContainer: () => HTMLElement | null,
 *   getTreeContainer: () => HTMLElement | null,
 *   getViewportContainer: () => HTMLElement | null,
 *   onCopyFileToFolder: (sourceRelativePath: string, targetFolderPath: string) => Promise<boolean> | boolean,
 *   onMoveFileToFolder: (sourceRelativePath: string, targetFolderPath: string) => Promise<boolean> | boolean,
 *   onMoveFolderToFolder: (sourceFolderPath: string, targetFolderPath: string) => Promise<boolean> | boolean,
 *   onOpenDroppedFile: (entry: { entityId: string | null, relativePath: string }) => Promise<void> | void,
 * }} options Drop target bindings.
 * @returns {WindowDropTargetSpec}
 */
export function createFileTreeDropTarget(options) {
    const {
        getScrollContainer,
        getTreeContainer,
        getViewportContainer,
        onCopyFileToFolder,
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

    const resolveOfferEntryMeta = (offer) => {
        const metaEntries = Array.isArray(offer?.samePluginMeta?.entries)
            ? offer.samePluginMeta.entries
            : null;
        const firstMeta = metaEntries?.[0] ?? null;
        if (firstMeta && typeof firstMeta === "object" && typeof firstMeta.relativePath === "string") {
            return {
                dragKind: firstMeta.kind === "folder" ? "folder" : "file",
                sourceRelativePath: firstMeta.relativePath,
            };
        }
        const hintKinds = Array.isArray(offer?.hints?.kinds) ? offer.hints.kinds : [];
        return {
            dragKind: hintKinds[0] === "folder" ? "folder" : "file",
            sourceRelativePath: "__external_vault_entry__",
        };
    };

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

    const resolveTreeDestination = (sessionId, pointerX, pointerY, dragKind, sourceRelativePath, allowSameParent, allowAutoScroll) => {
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
            sourceRelativePath,
            pointerX,
            pointerY,
            scrollDelta,
            dragKind,
            allowSameParent
        );
        return { resolution, treeContainer };
    };

    return {
        accepts: [VAULT_FILES_TRANSFER_TYPE],
        onDragLeave() {
            clearHighlights();
            resetCache();
        },
        onDragOver(offer) {
            const { dragKind, sourceRelativePath } = resolveOfferEntryMeta(offer);
            const effect =
                offer.requestedEffect === "copy" &&
                dragKind === "file" &&
                offer.allowedEffects.includes("copy")
                    ? "copy"
                    : "move";
            const allowSameParent = effect === "copy" && dragKind === "file";
            const treeMatch = resolveTreeDestination(
                offer.sessionId,
                offer.clientX,
                offer.clientY,
                dragKind,
                sourceRelativePath,
                allowSameParent,
                true
            );
            if (treeMatch !== null) {
                clearHighlights();
                if (!treeMatch.resolution.changed || treeMatch.resolution.targetFolderPath === null) {
                    return { accepted: false };
                }
                if (treeMatch.resolution.targetKind === "folder") {
                    const folderRow =
                        cachedFolderRowsByPath.get(treeMatch.resolution.targetFolderPath) ?? null;
                    if (folderRow !== null) {
                        folderRow.classList.add("tree-folder-drop-target");
                        highlightedFolderRow = folderRow;
                    }
                } else if (treeMatch.resolution.targetKind === "root") {
                    treeMatch.treeContainer.classList.add("file-tree-drop-root");
                    highlightedRootTree = treeMatch.treeContainer;
                }
                const targetName =
                    treeMatch.resolution.targetFolderPath.length > 0
                        ? treeMatch.resolution.targetFolderPath.split("/").pop() ||
                          treeMatch.resolution.targetFolderPath
                        : "Vault root";
                const verb = effect === "copy" ? "Copy" : "Move";
                return { accepted: true, effect, label: `${verb} to ${targetName}` };
            }

            clearHighlights();
            if (
                !offer.isSameWindow &&
                dragKind === "file" &&
                isPointOverViewport(offer.clientX, offer.clientY)
            ) {
                return {
                    accepted: true,
                    effect: offer.allowedEffects.includes("copy")
                        ? "copy"
                        : offer.allowedEffects[0],
                    label: "Open in window",
                };
            }
            return { accepted: false };
        },
        async onDrop(transfer) {
            const payloadRecord =
                transfer?.payload && typeof transfer.payload === "object"
                    ? /** @type {{ entries?: unknown }} */ (transfer.payload)
                    : null;
            const rawEntries = Array.isArray(payloadRecord?.entries)
                ? payloadRecord.entries
                : [];
            const firstEntry = rawEntries[0] ?? null;
            const sourceRelativePath =
                firstEntry && typeof firstEntry.relativePath === "string"
                    ? firstEntry.relativePath.trim()
                    : "";
            const dragKind = firstEntry?.kind === "folder" ? "folder" : "file";
            const entityId =
                typeof firstEntry?.entityId === "string" && firstEntry.entityId.length > 0
                    ? firstEntry.entityId
                    : null;

            const effect =
                transfer.effect === "copy" &&
                dragKind === "file" &&
                transfer.allowedEffects.includes("copy")
                    ? "copy"
                    : "move";
            const allowSameParent = effect === "copy" && dragKind === "file";
            const treeMatch =
                sourceRelativePath.length > 0
                    ? resolveTreeDestination(
                          transfer.sessionId,
                          transfer.clientX,
                          transfer.clientY,
                          dragKind,
                          sourceRelativePath,
                          allowSameParent,
                          false
                      )
                    : null;

            clearHighlights();
            resetCache();

            if (sourceRelativePath.length === 0) {
                return { accepted: false };
            }
            if (treeMatch !== null) {
                if (!treeMatch.resolution.changed || treeMatch.resolution.targetFolderPath === null) {
                    return { accepted: false };
                }
                const targetFolderPath = treeMatch.resolution.targetFolderPath;
                const succeeded =
                    dragKind === "folder"
                        ? await onMoveFolderToFolder(sourceRelativePath, targetFolderPath)
                        : effect === "copy"
                          ? await onCopyFileToFolder(sourceRelativePath, targetFolderPath)
                          : await onMoveFileToFolder(sourceRelativePath, targetFolderPath);
                return succeeded ? { accepted: true, effect } : { accepted: false };
            }

            if (
                !transfer.isSameWindow &&
                dragKind === "file" &&
                isPointOverViewport(transfer.clientX, transfer.clientY)
            ) {
                await onOpenDroppedFile({ entityId, relativePath: sourceRelativePath });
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
