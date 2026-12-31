// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pointer-capture drag controller unifying window tiling drag-and-drop (sibling 5-zone +
 * root outer-edge splits + Top Bar workspace transfers), split gutter resizing, and
 * per-window docked drawer resizing with iframe pointer shields and Escape/blur recovery.
 */

import { createShellIcon } from "../shared/icons.js";
import {
    attachCapturePointerDragListeners,
    collectWorkspacePillTargets,
    createClickSuppressor,
    findWorkspacePillAtPoint,
    releaseCapturedPointer,
    resolvePointerCaptureElement,
    tryCapturePointer,
} from "../shared/pointer_drag_utils.js";
import { clampSplitRatioForBounds, resolveDropZone } from "./layout_solver.js";

const CLICK_SUPPRESSION_MS = 240;
const DRAG_THRESHOLD_PX = 6;
const LEAF_DROP_LABELS = Object.freeze({
    bottom: "Split bottom",
    center: "Swap",
    left: "Split left",
    right: "Split right",
    top: "Split top",
});
const ROOT_DROP_LABELS = Object.freeze({
    "root-bottom": "Dock stage bottom",
    "root-left": "Dock stage left",
    "root-right": "Dock stage right",
    "root-top": "Dock stage top",
});

/**
 * Creates the stage drag and resize controller.
 * @param {{ documentObject: Document, getActiveLayout: () => TileStageLayout, getSplitNodeById: (splitId: string, workspaceId?: number) => BspSplitNode | null, getStageElement: () => HTMLElement, getWindowShell: (windowId: string) => MountedWindowShell | null, globalObject: StratomiconGlobalObject, onCommitDrawerWidth: (windowId: string, side: "left" | "right", widthPx: number) => void, onCommitSplitRatio: (splitId: string, ratio: number, workspaceId?: number) => void, onDropWindow: (sourceWindowId: string, target: TileDropTarget) => void, onLiveSplitRatio: (splitId: string, ratio: number, workspaceId?: number) => void, onUpdateDropPreview: (target: TileDropTarget | null) => void, store: TileWorkspaceStore }} options Controller dependencies.
 */
export function createTileDragController(options) {
    const {
        documentObject,
        getActiveLayout,
        getSplitNodeById,
        getStageElement,
        getWindowShell,
        globalObject,
        onCommitDrawerWidth,
        onCommitSplitRatio,
        onDropWindow,
        onLiveSplitRatio,
        onUpdateDropPreview,
        store,
    } = options;

    /** @type {Record<string, any> | null} */
    let activeSession = null;
    /** @type {(() => void) | null} */
    let detachSessionListeners = null;
    /** @type {HTMLElement | null} */
    let hoveredPill = null;
    const clickSuppressor = createClickSuppressor(documentObject, CLICK_SUPPRESSION_MS);

    const ghostElement = documentObject.createElement("div");
    ghostElement.className = "tile-drag-ghost";
    ghostElement.style.left = "0px";
    ghostElement.style.top = "0px";
    ghostElement.hidden = true;

    const ghostTitleElement = documentObject.createElement("span");
    ghostTitleElement.className = "tile-drag-ghost-title";
    const ghostBadgeElement = documentObject.createElement("span");
    ghostBadgeElement.className = "tile-drag-ghost-badge";
    ghostBadgeElement.hidden = true;
    /** @type {SVGElement | null} */
    let ghostIconElement = null;
    let lastGhostIcon = "";
    let lastGhostTitle = "";
    let lastGhostBadgeText = "";
    ghostElement.append(ghostTitleElement, ghostBadgeElement);
    documentObject.body?.appendChild(ghostElement);

    const setHoveredPill = (nextPill) => {
        if (hoveredPill === nextPill) {
            return;
        }
        if (hoveredPill) {
            hoveredPill.classList.remove("is-drop-hover");
        }
        hoveredPill = nextPill;
        if (hoveredPill) {
            hoveredPill.classList.add("is-drop-hover");
        }
    };

    const prepareGhostForRecord = (record) => {
        const nextIcon = String(record.icon ?? "");
        if (nextIcon !== lastGhostIcon || !ghostIconElement) {
            ghostIconElement = createShellIcon(documentObject, nextIcon, "ui-icon-xs");
            ghostElement.replaceChildren(ghostIconElement, ghostTitleElement, ghostBadgeElement);
            lastGhostIcon = nextIcon;
        }
        const nextTitle = String(record.title ?? "");
        if (nextTitle !== lastGhostTitle) {
            ghostTitleElement.textContent = nextTitle;
            lastGhostTitle = nextTitle;
        }
    };

    const updateGhostPositionAndBadge = (target, clientX, clientY) => {
        const badgeText = formatDropBadge(target);
        if (badgeText !== lastGhostBadgeText) {
            ghostBadgeElement.textContent = badgeText;
            ghostBadgeElement.hidden = badgeText.length === 0;
            lastGhostBadgeText = badgeText;
        }
        ghostElement.style.transform = `translate3d(${Math.round(clientX + 14)}px, ${Math.round(clientY + 12)}px, 0)`;
        if (ghostElement.hidden) {
            ghostElement.hidden = false;
        }
    };

    const cleanupSession = (suppressClick) => {
        if (!activeSession) {
            return;
        }
        const session = activeSession;
        activeSession = null;

        documentObject.body?.classList.remove(
            "tile-is-dragging",
            "tile-is-resizing-row",
            "tile-is-resizing-column"
        );
        ghostElement.hidden = true;
        setHoveredPill(null);
        onUpdateDropPreview(null);

        if (session.sourceElement) {
            session.sourceElement.classList.remove("is-dragging-source");
        }
        if (session.rafId !== null && typeof globalObject.cancelAnimationFrame === "function") {
            globalObject.cancelAnimationFrame(session.rafId);
        }
        releaseCapturedPointer(session.captureElement, session.pointerId);

        if (detachSessionListeners !== null) {
            const detach = detachSessionListeners;
            detachSessionListeners = null;
            detach();
        }

        if (suppressClick) {
            clickSuppressor.arm();
        }
    };

    const resolveWindowDropTarget = (session, clientX, clientY) => {
        const workspaceTarget = findWorkspacePillAtPoint(
            session.workspacePillTargets,
            clientX,
            clientY
        );
        if (workspaceTarget) {
            setHoveredPill(workspaceTarget.element);
            return /** @type {TileDropTarget} */ ({
                kind: "workspace",
                workspaceId: workspaceTarget.workspaceId,
            });
        }
        setHoveredPill(null);
        if (!session.stageRect) {
            return null;
        }
        const layout = getActiveLayout();
        return resolveDropZone(
            clientX,
            clientY,
            session.stageRect,
            layout.leafRects,
            session.windowId
        );
    };

    const flushSessionFrame = (session, updateVisuals) => {
        if (session.kind === "window") {
            const target = resolveWindowDropTarget(session, session.lastX, session.lastY);
            session.currentTarget = target;
            if (updateVisuals) {
                onUpdateDropPreview(target && target.kind !== "workspace" ? target : null);
                updateGhostPositionAndBadge(target, session.lastX, session.lastY);
            }
            return;
        }

        if (session.kind === "gutter") {
            const ratio = computeDraggedSplitRatio(
                session,
                getSplitNodeById(session.splitId, session.workspaceId),
                session.minSizeMap
            );
            session.latestRatio = ratio;
            if (updateVisuals && store.getActiveWorkspaceId() === session.workspaceId) {
                onLiveSplitRatio(session.splitId, ratio, session.workspaceId);
            }
            return;
        }

        if (session.kind === "drawer") {
            const shell = getWindowShell(session.windowId);
            if (!shell) {
                return;
            }
            if (session.side === "bottom") {
                const deltaY = session.startY - session.lastY;
                const nextHeight = session.initialSize + deltaY;
                session.latestSize = shell.setDrawerHeightLive(nextHeight);
                return;
            }
            const deltaX = session.lastX - session.startX;
            const nextWidth =
                session.side === "left"
                    ? session.initialSize + deltaX
                    : session.initialSize - deltaX;
            session.latestSize = shell.setDrawerWidthLive(session.side, nextWidth);
        }
    };

    const runScheduledFrame = () => {
        if (!activeSession) {
            return;
        }
        activeSession.rafId = null;
        flushSessionFrame(activeSession, true);
    };

    const handlePointerMove = (event) => {
        if (!activeSession || event.pointerId !== activeSession.pointerId) {
            return;
        }
        const deltaX = event.clientX - activeSession.startX;
        const deltaY = event.clientY - activeSession.startY;

        if (!activeSession.activated) {
            if (Math.hypot(deltaX, deltaY) < DRAG_THRESHOLD_PX) {
                return;
            }
            activeSession.activated = true;
            if (activeSession.kind === "window") {
                const stageElement = getStageElement();
                activeSession.stageRect = stageElement ? stageElement.getBoundingClientRect() : null;
                activeSession.workspacePillTargets = collectWorkspacePillTargets(documentObject);
                documentObject.body?.classList.add("tile-is-dragging");
                prepareGhostForRecord(activeSession.record);
                if (activeSession.sourceElement) {
                    activeSession.sourceElement.classList.add("is-dragging-source");
                }
            } else if (activeSession.kind === "gutter") {
                documentObject.body?.classList.add(
                    "tile-is-dragging",
                    activeSession.axis === "row"
                        ? "tile-is-resizing-row"
                        : "tile-is-resizing-column"
                );
            } else if (activeSession.kind === "drawer") {
                documentObject.body?.classList.add(
                    "tile-is-dragging",
                    activeSession.side === "bottom"
                        ? "tile-is-resizing-column"
                        : "tile-is-resizing-row"
                );
            }
        }

        activeSession.lastX = event.clientX;
        activeSession.lastY = event.clientY;

        if (activeSession.rafId !== null) {
            return;
        }
        if (typeof globalObject.requestAnimationFrame === "function") {
            activeSession.rafId = globalObject.requestAnimationFrame(runScheduledFrame);
        } else {
            runScheduledFrame();
        }
    };

    const handlePointerUp = (event) => {
        if (!activeSession || event.pointerId !== activeSession.pointerId) {
            return;
        }
        const session = activeSession;
        const wasActivated = session.activated;
        if (wasActivated) {
            if (Number.isFinite(event.clientX)) {
                session.lastX = event.clientX;
            }
            if (Number.isFinite(event.clientY)) {
                session.lastY = event.clientY;
            }
            flushSessionFrame(session, false);
        }
        cleanupSession(session.kind === "window" && wasActivated);

        if (!wasActivated) {
            return;
        }
        if (session.kind === "window" && session.currentTarget) {
            onDropWindow(session.windowId, session.currentTarget);
        } else if (session.kind === "gutter" && Number.isFinite(session.latestRatio)) {
            onCommitSplitRatio(session.splitId, session.latestRatio, session.workspaceId);
        } else if (session.kind === "drawer" && Number.isFinite(session.latestSize)) {
            onCommitDrawerWidth(session.windowId, session.side, session.latestSize);
        }
    };

    const cancelActiveSession = () => {
        if (!activeSession) {
            return;
        }
        const session = activeSession;
        cleanupSession(false);
        if (
            session.kind === "gutter" &&
            Number.isFinite(session.initialRatio) &&
            store.getActiveWorkspaceId() === session.workspaceId
        ) {
            onLiveSplitRatio(session.splitId, session.initialRatio, session.workspaceId);
        } else if (session.kind === "drawer" && Number.isFinite(session.initialSize)) {
            const shell = getWindowShell(session.windowId);
            if (session.side === "bottom") {
                shell?.setDrawerHeightLive(session.initialSize);
            } else {
                shell?.setDrawerWidthLive(session.side, session.initialSize);
            }
        }
    };

    const handlePointerCancel = (event) => {
        if (
            !activeSession ||
            (event &&
                event.pointerId !== undefined &&
                event.pointerId !== activeSession.pointerId)
        ) {
            return;
        }
        cancelActiveSession();
    };

    const handleWindowBlur = () => {
        cancelActiveSession();
    };

    const handleKeyDown = (event) => {
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation?.();
            event.stopImmediatePropagation?.();
            cancelActiveSession();
        }
    };

    const attachSessionListeners = () => {
        detachSessionListeners?.();
        detachSessionListeners = attachCapturePointerDragListeners(
            {
                blurTarget: globalObject,
                keyTarget: globalObject,
                pointerTarget: globalObject,
                secondaryPointerEndTarget: documentObject,
            },
            {
                onBlur: handleWindowBlur,
                onKeyDown: handleKeyDown,
                onPointerCancel: handlePointerCancel,
                onPointerMove: handlePointerMove,
                onPointerUp: handlePointerUp,
            }
        );
    };

    return {
        cancel: cancelActiveSession,

        dispose() {
            cancelActiveSession();
            clickSuppressor.clear();
            ghostElement.remove();
        },

        isDragging: () => activeSession !== null,

        startDrawerResize(event, windowId, side) {
            if (activeSession) {
                return;
            }
            const shell = getWindowShell(windowId);
            if (!shell) {
                return;
            }
            clickSuppressor.clear();
            const drawerState = shell.getDrawerState();
            const initialSize =
                side === "left"
                    ? drawerState.leftWidthPx
                    : side === "right"
                      ? drawerState.rightWidthPx
                      : drawerState.bottomHeightPx;
            const captureElement = tryCapturePointer(
                resolvePointerCaptureElement(event),
                event.pointerId
            );
            activeSession = {
                activated: true,
                captureElement,
                initialSize,
                kind: "drawer",
                lastX: event.clientX,
                lastY: event.clientY,
                latestSize: initialSize,
                pointerId: event.pointerId,
                rafId: null,
                side,
                startX: event.clientX,
                startY: event.clientY,
                windowId,
            };
            documentObject.body?.classList.add(
                "tile-is-dragging",
                side === "bottom" ? "tile-is-resizing-column" : "tile-is-resizing-row"
            );
            attachSessionListeners();
        },

        startGutterResize(event, gutterDescriptor) {
            if (activeSession) {
                return;
            }
            const stageElement = getStageElement();
            if (!stageElement) {
                return;
            }
            clickSuppressor.clear();
            const stageRect = stageElement.getBoundingClientRect();
            const captureElement = tryCapturePointer(
                resolvePointerCaptureElement(event),
                event.pointerId
            );
            activeSession = {
                activated: true,
                axis: gutterDescriptor.axis,
                bounds: gutterDescriptor.bounds,
                captureElement,
                gapPx:
                    gutterDescriptor.axis === "row"
                        ? gutterDescriptor.width
                        : gutterDescriptor.height,
                initialRatio: gutterDescriptor.ratio,
                kind: "gutter",
                lastX: event.clientX,
                lastY: event.clientY,
                latestRatio: gutterDescriptor.ratio,
                minSizeMap: store.getMinSizeMap(),
                pointerId: event.pointerId,
                rafId: null,
                splitId: gutterDescriptor.splitId,
                stageLeft: stageRect.left,
                stageTop: stageRect.top,
                startX: event.clientX,
                startY: event.clientY,
                workspaceId: store.getActiveWorkspaceId(),
            };
            documentObject.body?.classList.add(
                "tile-is-dragging",
                gutterDescriptor.axis === "row"
                    ? "tile-is-resizing-row"
                    : "tile-is-resizing-column"
            );
            attachSessionListeners();
        },

        startWindowDrag(event, windowId) {
            if (activeSession) {
                return;
            }
            const record = store.getWindow(windowId);
            const shell = getWindowShell(windowId);
            if (!record || !shell) {
                return;
            }
            clickSuppressor.clear();
            const captureElement = tryCapturePointer(
                resolvePointerCaptureElement(event),
                event.pointerId
            );
            activeSession = {
                activated: false,
                captureElement,
                currentTarget: null,
                kind: "window",
                lastX: event.clientX,
                lastY: event.clientY,
                pointerId: event.pointerId,
                rafId: null,
                record,
                sourceElement: shell.root,
                stageRect: null,
                startX: event.clientX,
                startY: event.clientY,
                windowId,
                workspacePillTargets: [],
            };
            attachSessionListeners();
        },
    };
}

function computeDraggedSplitRatio(session, splitNode, minSizeMap) {
    if (!splitNode) {
        return session.initialRatio;
    }
    const { bounds, gapPx } = session;
    const desiredRatio =
        session.axis === "row"
            ? (session.lastX - session.stageLeft - bounds.x) / Math.max(1, bounds.width - gapPx)
            : (session.lastY - session.stageTop - bounds.y) / Math.max(1, bounds.height - gapPx);
    return clampSplitRatioForBounds(splitNode, bounds, desiredRatio, {
        gapPx,
        minSizeByWindowId: minSizeMap,
    });
}

function formatDropBadge(target) {
    if (!target) {
        return "";
    }
    if (target.kind === "workspace") {
        return `Move to WS ${target.workspaceId}`;
    }
    if (target.kind === "root") {
        return ROOT_DROP_LABELS[target.placement] ?? "Dock";
    }
    return LEAF_DROP_LABELS[target.placement] ?? "";
}
