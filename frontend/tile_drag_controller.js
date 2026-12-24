// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pointer-capture drag controller unifying window tiling drag-and-drop (sibling 5-zone +
 * root outer-edge splits + Top Bar workspace transfers), split gutter resizing, and
 * per-window docked drawer resizing with iframe pointer shields and Escape/blur recovery.
 */

import { clampSplitRatioForBounds, resolveDropZone } from "./layout_solver.js";
import { createShellIcon } from "./shell_icons.js";

const CLICK_SUPPRESSION_MS = 240;
const DRAG_THRESHOLD_PX = 6;

/**
 * Creates the stage drag and resize controller.
 * @param {{ documentObject: Document, getActiveLayout: () => TileStageLayout, getSplitNodeById: (splitId: string) => BspSplitNode | null, getStageElement: () => HTMLElement, getWindowShell: (windowId: string) => MountedWindowShell | null, globalObject: StratomiconGlobalObject, onCommitDrawerWidth: (windowId: string, side: "left" | "right", widthPx: number) => void, onCommitSplitRatio: (splitId: string, ratio: number) => void, onDropWindow: (sourceWindowId: string, target: TileDropTarget) => void, onLiveSplitRatio: (splitId: string, ratio: number) => void, onUpdateDropPreview: (target: TileDropTarget | null) => void, store: TileWorkspaceStore }} options Controller dependencies.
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
    let suppressClickUntil = 0;

    const ghostElement = documentObject.createElement("div");
    ghostElement.className = "tile-drag-ghost";
    ghostElement.hidden = true;
    documentObject.body?.appendChild(ghostElement);

    const handleSuppressedClick = (event) => {
        if (Date.now() <= suppressClickUntil) {
            event.preventDefault();
            event.stopPropagation();
        }
        documentObject.removeEventListener("click", handleSuppressedClick, true);
    };

    const clearWorkspaceDropHighlights = () => {
        const activePills = documentObject.querySelectorAll?.(
            "[data-workspace-drop-target].is-drop-hover"
        );
        if (!activePills) {
            return;
        }
        for (const pill of activePills) {
            pill.classList.remove("is-drop-hover");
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
        clearWorkspaceDropHighlights();
        onUpdateDropPreview(null);

        if (session.sourceElement) {
            session.sourceElement.classList.remove("is-dragging-source");
        }
        if (session.rafId !== null && typeof globalObject.cancelAnimationFrame === "function") {
            globalObject.cancelAnimationFrame(session.rafId);
        }

        globalObject.removeEventListener?.("pointermove", handlePointerMove);
        globalObject.removeEventListener?.("pointerup", handlePointerUp);
        globalObject.removeEventListener?.("pointercancel", handlePointerCancel);
        globalObject.removeEventListener?.("keydown", handleKeyDown, true);
        globalObject.removeEventListener?.("blur", handlePointerCancel);

        if (suppressClick) {
            suppressClickUntil = Date.now() + CLICK_SUPPRESSION_MS;
            documentObject.addEventListener("click", handleSuppressedClick, true);
        }
    };

    const resolveWindowDropTarget = (clientX, clientY, sourceWindowId) => {
        clearWorkspaceDropHighlights();
        const workspaceTarget = findWorkspacePillAtPoint(documentObject, clientX, clientY);
        if (workspaceTarget) {
            workspaceTarget.element.classList.add("is-drop-hover");
            return /** @type {TileDropTarget} */ ({
                kind: "workspace",
                workspaceId: workspaceTarget.workspaceId,
            });
        }
        const stageElement = getStageElement();
        if (!stageElement) {
            return null;
        }
        const stageRect = stageElement.getBoundingClientRect();
        const layout = getActiveLayout();
        return resolveDropZone(clientX, clientY, stageRect, layout.leafRects, sourceWindowId);
    };

    const renderGhost = (record, target, clientX, clientY) => {
        const badgeText = formatDropBadge(target);
        ghostElement.replaceChildren(
            createShellIcon(documentObject, record.icon, "ui-icon-xs"),
            createSpan(documentObject, "tile-drag-ghost-title", record.title),
            ...(badgeText ? [createSpan(documentObject, "tile-drag-ghost-badge", badgeText)] : [])
        );
        ghostElement.style.left = `${Math.round(clientX + 14)}px`;
        ghostElement.style.top = `${Math.round(clientY + 12)}px`;
        ghostElement.hidden = false;
    };

    const runScheduledFrame = () => {
        if (!activeSession) {
            return;
        }
        activeSession.rafId = null;
        if (activeSession.kind === "window") {
            const target = resolveWindowDropTarget(
                activeSession.lastX,
                activeSession.lastY,
                activeSession.windowId
            );
            activeSession.currentTarget = target;
            onUpdateDropPreview(target && target.kind !== "workspace" ? target : null);
            renderGhost(
                activeSession.record,
                target,
                activeSession.lastX,
                activeSession.lastY
            );
            return;
        }

        if (activeSession.kind === "gutter") {
            const ratio = computeDraggedSplitRatio(
                activeSession,
                getSplitNodeById(activeSession.splitId),
                store.getMinSizeMap()
            );
            activeSession.latestRatio = ratio;
            onLiveSplitRatio(activeSession.splitId, ratio);
            return;
        }

        if (activeSession.kind === "drawer") {
            const shell = getWindowShell(activeSession.windowId);
            if (!shell) {
                return;
            }
            const delta = activeSession.lastX - activeSession.startX;
            const nextWidth =
                activeSession.side === "left"
                    ? activeSession.initialWidth + delta
                    : activeSession.initialWidth - delta;
            activeSession.latestWidth = shell.setDrawerWidthLive(activeSession.side, nextWidth);
        }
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
            documentObject.body?.classList.add("tile-is-dragging");
            if (activeSession.kind === "gutter") {
                documentObject.body?.classList.add(
                    activeSession.axis === "row"
                        ? "tile-is-resizing-row"
                        : "tile-is-resizing-column"
                );
            } else if (activeSession.kind === "drawer") {
                documentObject.body?.classList.add("tile-is-resizing-row");
            } else if (activeSession.sourceElement) {
                activeSession.sourceElement.classList.add("is-dragging-source");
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
        cleanupSession(session.kind === "window" && wasActivated);

        if (!wasActivated) {
            return;
        }
        if (session.kind === "window" && session.currentTarget) {
            onDropWindow(session.windowId, session.currentTarget);
        } else if (session.kind === "gutter" && Number.isFinite(session.latestRatio)) {
            onCommitSplitRatio(session.splitId, session.latestRatio);
        } else if (session.kind === "drawer" && Number.isFinite(session.latestWidth)) {
            onCommitDrawerWidth(session.windowId, session.side, session.latestWidth);
        }
    };

    const handlePointerCancel = () => {
        if (!activeSession) {
            return;
        }
        const session = activeSession;
        cleanupSession(false);
        if (session.kind === "gutter" && Number.isFinite(session.initialRatio)) {
            onLiveSplitRatio(session.splitId, session.initialRatio);
        } else if (session.kind === "drawer" && Number.isFinite(session.initialWidth)) {
            getWindowShell(session.windowId)?.setDrawerWidthLive(
                session.side,
                session.initialWidth
            );
        }
    };

    const handleKeyDown = (event) => {
        if (event.key === "Escape") {
            event.preventDefault();
            handlePointerCancel();
        }
    };

    const attachSessionListeners = () => {
        globalObject.addEventListener?.("pointermove", handlePointerMove, { passive: true });
        globalObject.addEventListener?.("pointerup", handlePointerUp);
        globalObject.addEventListener?.("pointercancel", handlePointerCancel);
        globalObject.addEventListener?.("keydown", handleKeyDown, true);
        globalObject.addEventListener?.("blur", handlePointerCancel);
    };

    return {
        cancel: handlePointerCancel,

        dispose() {
            handlePointerCancel();
            ghostElement.remove();
        },

        startDrawerResize(event, windowId, side) {
            const shell = getWindowShell(windowId);
            if (!shell) {
                return;
            }
            const drawerState = shell.getDrawerState();
            const initialWidth =
                side === "left" ? drawerState.leftWidthPx : drawerState.rightWidthPx;
            activeSession = {
                activated: true,
                initialWidth,
                kind: "drawer",
                lastX: event.clientX,
                lastY: event.clientY,
                latestWidth: initialWidth,
                pointerId: event.pointerId,
                rafId: null,
                side,
                startX: event.clientX,
                startY: event.clientY,
                windowId,
            };
            documentObject.body?.classList.add("tile-is-dragging", "tile-is-resizing-row");
            attachSessionListeners();
        },

        startGutterResize(event, gutterDescriptor) {
            const stageElement = getStageElement();
            if (!stageElement) {
                return;
            }
            const stageRect = stageElement.getBoundingClientRect();
            activeSession = {
                activated: true,
                axis: gutterDescriptor.axis,
                bounds: gutterDescriptor.bounds,
                gapPx:
                    gutterDescriptor.axis === "row"
                        ? gutterDescriptor.width
                        : gutterDescriptor.height,
                initialRatio: gutterDescriptor.ratio,
                kind: "gutter",
                lastX: event.clientX,
                lastY: event.clientY,
                latestRatio: gutterDescriptor.ratio,
                pointerId: event.pointerId,
                rafId: null,
                splitId: gutterDescriptor.splitId,
                stageLeft: stageRect.left,
                stageTop: stageRect.top,
                startX: event.clientX,
                startY: event.clientY,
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
            const record = store.getWindow(windowId);
            const shell = getWindowShell(windowId);
            if (!record || !shell) {
                return;
            }
            activeSession = {
                activated: false,
                currentTarget: null,
                kind: "window",
                lastX: event.clientX,
                lastY: event.clientY,
                pointerId: event.pointerId,
                rafId: null,
                record,
                sourceElement: shell.root,
                startX: event.clientX,
                startY: event.clientY,
                windowId,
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

function createSpan(documentObject, className, text) {
    const span = documentObject.createElement("span");
    span.className = className;
    span.textContent = text;
    return span;
}

function findWorkspacePillAtPoint(documentObject, clientX, clientY) {
    const pills = documentObject.querySelectorAll?.("[data-workspace-drop-target]");
    if (!pills) {
        return null;
    }
    for (const pill of pills) {
        const rect = pill.getBoundingClientRect();
        if (
            clientX >= rect.left &&
            clientX <= rect.right &&
            clientY >= rect.top &&
            clientY <= rect.bottom
        ) {
            const workspaceId = Number.parseInt(pill.dataset.workspaceDropTarget, 10);
            if (Number.isSafeInteger(workspaceId)) {
                return { element: pill, workspaceId };
            }
        }
    }
    return null;
}

function formatDropBadge(target) {
    if (!target) {
        return "";
    }
    if (target.kind === "workspace") {
        return `Move to WS ${target.workspaceId}`;
    }
    if (target.kind === "root") {
        const labels = {
            "root-bottom": "Dock stage bottom",
            "root-left": "Dock stage left",
            "root-right": "Dock stage right",
            "root-top": "Dock stage top",
        };
        return labels[target.placement] ?? "Dock";
    }
    const labels = {
        bottom: "Split bottom",
        center: "Swap",
        left: "Split left",
        right: "Split right",
        top: "Split top",
    };
    return labels[target.placement] ?? "";
}
