// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM SVG and HTML Kando-style radial pie context menu controller owned by the App Shell.
 * Supports Point-and-Click mode, Marking Mode drag/zig-zag strokes, nested submenu rings with
 * parent breadcrumb connectors, keyboard navigation, and deterministic leak-free teardown.
 */

import { restoreFocusSafely } from "./dom.js";
import { createShellIcon } from "./icons.js";
import { createRadialGestureState } from "./radial_gesture.js";
import { DEFAULT_RADIAL_DEADZONE_PX, buildWedgeArcPath } from "./radial_layout.js";

const DWELL_POLL_MS = 60;
const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * Creates a reusable, leak-free radial pie context menu controller attached to `documentObject.body`.
 * @param {{
 *   documentObject: Document,
 *   globalObject?: StratomiconGlobalObject,
 *   isMarkingModeEnabled?: () => boolean,
 *   onOpenStateChange?: (isOpen: boolean) => void,
 * }} options Controller dependencies.
 * @returns {ContextMenuController}
 */
export function createRadialContextMenu(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const isMarkingModeEnabled =
        typeof options.isMarkingModeEnabled === "function"
            ? options.isMarkingModeEnabled
            : () => true;
    const onOpenStateChange =
        typeof options.onOpenStateChange === "function" ? options.onOpenStateChange : null;

    const gesture = createRadialGestureState({
        markingMode: Boolean(isMarkingModeEnabled()),
    });

    const overlay = documentObject.createElement("div");
    overlay.className = "radial-menu-overlay";
    overlay.setAttribute("role", "menu");
    overlay.setAttribute("aria-label", "Radial context menu");
    overlay.hidden = true;

    const svgElement = createSvgElement(documentObject, "svg", "radial-menu-svg");
    svgElement.setAttribute("aria-hidden", "true");
    const nodesLayer = documentObject.createElement("div");
    nodesLayer.className = "radial-menu-nodes";

    overlay.append(svgElement, nodesLayer);
    if (documentObject.body) {
        documentObject.body.appendChild(overlay);
    }

    /** @type {string | null} */
    let ownerPluginId = null;
    /** @type {HTMLElement | null} */
    let previousFocusElement = null;
    /** @type {ReturnType<typeof setInterval> | null} */
    let dwellIntervalId = null;
    let disposed = false;
    let listenersAttached = false;

    /** @type {Readonly<RadialRingLayout> | null} */
    let renderedLayout = null;
    let renderedRingDepth = 0;
    let renderedViewportWidth = 0;
    let renderedViewportHeight = 0;
    /** @type {Array<HTMLButtonElement>} */
    let renderedNodeButtons = [];
    /** @type {HTMLButtonElement | null} */
    let renderedCenterButton = null;
    /** @type {SVGElement | null} */
    let renderedWedgePath = null;
    /** @type {SVGElement | null} */
    let renderedTrailPolyline = null;
    let lastActiveHitKey = "";
    let lastTrailPointsAttr = "";

    const resetRenderCache = () => {
        renderedLayout = null;
        renderedRingDepth = 0;
        renderedViewportWidth = 0;
        renderedViewportHeight = 0;
        renderedNodeButtons = [];
        renderedCenterButton = null;
        renderedWedgePath = null;
        renderedTrailPolyline = null;
        lastActiveHitKey = "";
        lastTrailPointsAttr = "";
    };

    const stopDwellTimer = () => {
        if (dwellIntervalId !== null) {
            globalObject.clearInterval?.(dwellIntervalId);
            dwellIntervalId = null;
        }
    };

    const readViewport = () => {
        const rawWidth = globalObject.innerWidth;
        const rawHeight = globalObject.innerHeight;
        return {
            viewportHeight:
                typeof rawHeight === "number" && Number.isFinite(rawHeight) && rawHeight > 0
                    ? rawHeight
                    : 768,
            viewportWidth:
                typeof rawWidth === "number" && Number.isFinite(rawWidth) && rawWidth > 0
                    ? rawWidth
                    : 1024,
        };
    };

    const executeSelectedItem = (item) => {
        if (!item || typeof item.onSelect !== "function") {
            return;
        }
        try {
            item.onSelect();
        } catch {
            // Isolate context menu item selection failures from the App Shell.
        }
    };

    const close = () => {
        const wasOpen = !overlay.hidden;
        stopDwellTimer();
        detachOpenListeners();
        ownerPluginId = null;
        resetRenderCache();
        gesture.close();
        overlay.hidden = true;
        svgElement.replaceChildren();
        nodesLayer.replaceChildren();
        const restoreTarget = previousFocusElement;
        previousFocusElement = null;
        if (wasOpen && !disposed && restoreTarget !== null) {
            restoreFocusSafely(restoreTarget);
        }
        if (wasOpen) {
            onOpenStateChange?.(false);
        }
    };

    const closeForOwner = (targetPluginId) => {
        if (
            !overlay.hidden &&
            typeof targetPluginId === "string" &&
            targetPluginId.length > 0 &&
            ownerPluginId === targetPluginId
        ) {
            close();
        }
    };

    const syncCenterButtonVisual = (snapshot) => {
        if (renderedCenterButton === null) {
            return;
        }
        const isNested = snapshot.rings.length > 1;
        const hoveredSlot =
            snapshot.activeHit?.kind === "item" ? snapshot.activeHit.slot : null;
        renderedCenterButton.setAttribute(
            "aria-label",
            hoveredSlot
                ? hoveredSlot.item.label
                : isNested
                  ? "Back to parent menu"
                  : "Close radial menu"
        );
        if (hoveredSlot !== null) {
            const previewLabel = documentObject.createElement("span");
            previewLabel.className = "radial-menu-center-label";
            previewLabel.textContent = hoveredSlot.item.shortLabel || hoveredSlot.item.label;
            renderedCenterButton.replaceChildren(previewLabel);
        } else {
            renderedCenterButton.replaceChildren(
                createShellIcon(
                    documentObject,
                    isNested ? "arrow-left" : "close",
                    "ui-icon-xs radial-menu-center-icon"
                )
            );
        }
    };

    const syncWedgeVisual = (snapshot, activeLayout) => {
        if (renderedWedgePath === null) {
            return;
        }
        if (snapshot.activeHit?.kind === "item" && snapshot.activeHit.slot !== null) {
            const activeSlot = snapshot.activeHit.slot;
            renderedWedgePath.setAttribute(
                "class",
                activeSlot.item.danger
                    ? "radial-menu-wedge radial-menu-wedge-danger"
                    : "radial-menu-wedge"
            );
            renderedWedgePath.setAttribute(
                "d",
                buildWedgeArcPath(
                    activeLayout.centerX,
                    activeLayout.centerY,
                    DEFAULT_RADIAL_DEADZONE_PX,
                    activeLayout.radiusPx + 24,
                    activeSlot.sectorStartDeg,
                    activeSlot.sectorEndDeg
                )
            );
        } else if (snapshot.activeHit?.kind === "back" && activeLayout.backSector !== null) {
            renderedWedgePath.setAttribute(
                "class",
                "radial-menu-wedge radial-menu-wedge-back"
            );
            renderedWedgePath.setAttribute(
                "d",
                buildWedgeArcPath(
                    activeLayout.centerX,
                    activeLayout.centerY,
                    DEFAULT_RADIAL_DEADZONE_PX,
                    activeLayout.radiusPx + 14,
                    activeLayout.backSector.startDeg,
                    activeLayout.backSector.endDeg
                )
            );
        } else {
            renderedWedgePath.setAttribute("d", "");
        }
    };

    const syncTrailVisual = (snapshot) => {
        if (renderedTrailPolyline === null) {
            return;
        }
        const nextPoints =
            snapshot.mode === "marking" && snapshot.trailPoints.length >= 2
                ? snapshot.trailPoints.map((pt) => `${pt.x},${pt.y}`).join(" ")
                : "";
        if (nextPoints !== lastTrailPointsAttr) {
            lastTrailPointsAttr = nextPoints;
            renderedTrailPolyline.setAttribute("points", nextPoints);
        }
    };

    const syncActiveVisuals = (snapshot, activeLayout) => {
        const nextHitKey = buildActiveHitKey(snapshot.activeHit);
        if (nextHitKey !== lastActiveHitKey) {
            lastActiveHitKey = nextHitKey;
            const activeIndex =
                snapshot.activeHit?.kind === "item" ? snapshot.activeHit.index : -1;
            for (let index = 0; index < renderedNodeButtons.length; index += 1) {
                renderedNodeButtons[index].classList.toggle("is-active", index === activeIndex);
            }
            syncWedgeVisual(snapshot, activeLayout);
            syncCenterButtonVisual(snapshot);
        }
        syncTrailVisual(snapshot);
    };

    const rebuildRingDom = (snapshot, activeLayout, viewportWidth, viewportHeight) => {
        svgElement.setAttribute("viewBox", `0 0 ${viewportWidth} ${viewportHeight}`);
        svgElement.setAttribute("width", String(viewportWidth));
        svgElement.setAttribute("height", String(viewportHeight));

        const svgFragment = documentObject.createDocumentFragment();
        const nodesFragment = documentObject.createDocumentFragment();

        // 1. Render parent-to-child breadcrumb connectors and dimmed parent hubs.
        for (let ringIndex = 0; ringIndex < snapshot.rings.length - 1; ringIndex += 1) {
            const currentRing = snapshot.rings[ringIndex].layout;
            const nextRing = snapshot.rings[ringIndex + 1].layout;
            const connector = createSvgElement(documentObject, "line", "radial-menu-connector");
            connector.setAttribute("x1", String(currentRing.centerX));
            connector.setAttribute("y1", String(currentRing.centerY));
            connector.setAttribute("x2", String(nextRing.centerX));
            connector.setAttribute("y2", String(nextRing.centerY));
            svgFragment.appendChild(connector);

            const parentDot = createSvgElement(documentObject, "circle", "radial-menu-parent-hub");
            parentDot.setAttribute("cx", String(currentRing.centerX));
            parentDot.setAttribute("cy", String(currentRing.centerY));
            parentDot.setAttribute("r", "12");
            svgFragment.appendChild(parentDot);
        }

        // 2. Render active ring halo and persistent wedge + marking-trail SVG nodes.
        const ringHalo = createSvgElement(documentObject, "circle", "radial-menu-ring-halo");
        ringHalo.setAttribute("cx", String(activeLayout.centerX));
        ringHalo.setAttribute("cy", String(activeLayout.centerY));
        ringHalo.setAttribute("r", String(activeLayout.radiusPx));
        svgFragment.appendChild(ringHalo);

        const wedgePath = createSvgElement(documentObject, "path", "radial-menu-wedge");
        wedgePath.setAttribute("d", "");
        svgFragment.appendChild(wedgePath);

        const trailPolyline = createSvgElement(documentObject, "polyline", "radial-menu-trail");
        trailPolyline.setAttribute("points", "");
        svgFragment.appendChild(trailPolyline);

        // 3. Render center hub button (keeps stable DOM node across hover changes).
        const centerButton = documentObject.createElement("button");
        centerButton.type = "button";
        centerButton.className = "radial-menu-center";
        centerButton.style.left = `${activeLayout.centerX}px`;
        centerButton.style.top = `${activeLayout.centerY}px`;
        centerButton.addEventListener("click", (event) => {
            event.stopPropagation();
            const outcome = gesture.handleClickCenter();
            if (outcome.action === "close") {
                close();
            } else {
                renderSnapshot(outcome.snapshot);
            }
        });
        nodesFragment.appendChild(centerButton);

        // 4. Render positioned radial wedge nodes around the active ring once per ring change.
        /** @type {Array<HTMLButtonElement>} */
        const nextButtons = [];
        for (const slot of activeLayout.slots) {
            const item = slot.item;
            const hasSubmenu = item.children !== null && item.children.length > 0;
            const nodeButton = documentObject.createElement("button");
            nodeButton.type = "button";
            nodeButton.className = buildRadialNodeClassName(item, hasSubmenu, false);
            nodeButton.setAttribute("role", "menuitem");
            nodeButton.style.left = `${slot.x}px`;
            nodeButton.style.top = `${slot.y}px`;
            nodeButton.disabled = Boolean(item.disabled);
            nodeButton.title = item.shortcut ? `${item.label} (${item.shortcut})` : item.label;
            if (typeof item.actionId === "string" && item.actionId.length > 0) {
                nodeButton.dataset.actionId = item.actionId;
            }
            if (hasSubmenu) {
                nodeButton.setAttribute("aria-haspopup", "menu");
                nodeButton.setAttribute("aria-expanded", "false");
            }
            if (item.icon) {
                nodeButton.appendChild(
                    createShellIcon(documentObject, item.icon, "ui-icon-xs radial-menu-node-icon")
                );
            }
            const labelSpan = documentObject.createElement("span");
            labelSpan.className = "radial-menu-node-label";
            labelSpan.textContent = item.shortLabel || item.label;
            nodeButton.appendChild(labelSpan);
            if (hasSubmenu) {
                nodeButton.appendChild(
                    createShellIcon(
                        documentObject,
                        "chevron-right",
                        "ui-icon-xs radial-menu-node-chevron"
                    )
                );
            } else if (item.checked) {
                nodeButton.appendChild(
                    createShellIcon(documentObject, "check", "ui-icon-xs radial-menu-node-check")
                );
            }
            nodeButton.addEventListener("click", (event) => {
                event.stopPropagation();
                const viewport = readViewport();
                const outcome = gesture.handleClickItem(slot.index, {
                    clientX: Number.isFinite(event.clientX) ? event.clientX : slot.x,
                    clientY: Number.isFinite(event.clientY) ? event.clientY : slot.y,
                    viewportHeight: viewport.viewportHeight,
                    viewportWidth: viewport.viewportWidth,
                });
                if (outcome.action === "execute") {
                    close();
                    executeSelectedItem(outcome.item);
                } else if (outcome.action === "enter_submenu" || outcome.action === "update") {
                    renderSnapshot(outcome.snapshot);
                }
            });
            nextButtons.push(nodeButton);
            nodesFragment.appendChild(nodeButton);
        }

        svgElement.replaceChildren(svgFragment);
        nodesLayer.replaceChildren(nodesFragment);

        renderedLayout = activeLayout;
        renderedRingDepth = snapshot.rings.length;
        renderedViewportWidth = viewportWidth;
        renderedViewportHeight = viewportHeight;
        renderedNodeButtons = nextButtons;
        renderedCenterButton = centerButton;
        renderedWedgePath = wedgePath;
        renderedTrailPolyline = trailPolyline;
        lastActiveHitKey = "__initial__";
        lastTrailPointsAttr = "";
    };

    const renderSnapshot = (snapshot) => {
        if (!snapshot.isOpen || snapshot.rings.length === 0) {
            close();
            return;
        }
        overlay.hidden = false;
        const { viewportHeight, viewportWidth } = readViewport();
        const activeRingEntry = snapshot.rings[snapshot.rings.length - 1];
        const activeLayout = activeRingEntry.layout;

        const needsStructureRebuild =
            renderedLayout !== activeLayout ||
            renderedRingDepth !== snapshot.rings.length ||
            renderedViewportWidth !== viewportWidth ||
            renderedViewportHeight !== viewportHeight;
        if (needsStructureRebuild) {
            rebuildRingDom(snapshot, activeLayout, viewportWidth, viewportHeight);
        }
        syncActiveVisuals(snapshot, activeLayout);
    };

    const startDwellTimer = () => {
        stopDwellTimer();
        if (typeof globalObject.setInterval !== "function") {
            return;
        }
        dwellIntervalId = globalObject.setInterval(() => {
            if (disposed || overlay.hidden) {
                stopDwellTimer();
                return;
            }
            const viewport = readViewport();
            const result = gesture.handleDwellTick({
                nowMs: Date.now(),
                viewportHeight: viewport.viewportHeight,
                viewportWidth: viewport.viewportWidth,
            });
            if (result.action === "enter_submenu") {
                renderSnapshot(result.snapshot);
            }
        }, DWELL_POLL_MS);
        /** @type {{ unref?: () => void } | null} */ (dwellIntervalId)?.unref?.();
    };

    /**
     * Opens the radial pie context menu at `(clientX, clientY)`.
     * @param {number} clientX Pointer viewport X coordinate.
     * @param {number} clientY Pointer viewport Y coordinate.
     * @param {Array<ContextMenuItem>} rawItems Menu items.
     * @param {string | null} [nextOwnerPluginId] Owning plugin ID for unload cleanup.
     * @param {Readonly<ContextMenuTriggerInfo> | null} [trigger] Trigger metadata.
     */
    const open = (clientX, clientY, rawItems, nextOwnerPluginId = null, trigger = null) => {
        if (disposed) {
            return;
        }
        const markingEnabled = Boolean(isMarkingModeEnabled());
        gesture.setMarkingMode(markingEnabled);
        const viewport = readViewport();
        const buttonAlreadyReleased =
            trigger !== null && trigger !== undefined && trigger.buttons === 0;
        const markingActive =
            markingEnabled &&
            !buttonAlreadyReleased &&
            (trigger === null || trigger === undefined || trigger.source !== "keyboard");
        const snapshot = gesture.open({
            clientX,
            clientY,
            items: rawItems,
            markingActive,
            nowMs: Date.now(),
            viewportHeight: viewport.viewportHeight,
            viewportWidth: viewport.viewportWidth,
        });
        if (!snapshot.isOpen) {
            close();
            return;
        }
        const wasHidden = overlay.hidden;
        if (wasHidden) {
            const activeElement = /** @type {HTMLElement | null} */ (
                documentObject.activeElement ?? null
            );
            previousFocusElement =
                activeElement !== null && !containsNode(activeElement) ? activeElement : null;
        }
        ownerPluginId =
            typeof nextOwnerPluginId === "string" && nextOwnerPluginId.length > 0
                ? nextOwnerPluginId
                : null;
        renderSnapshot(snapshot);
        if (!overlay.hidden) {
            attachOpenListeners();
        }
        if (wasHidden && !overlay.hidden) {
            onOpenStateChange?.(true);
        }
        if (snapshot.mode === "marking") {
            startDwellTimer();
        } else {
            stopDwellTimer();
        }
    };

    const containsNode = (node) => Boolean(node && overlay.contains(node));

    const handlePointerMove = (event) => {
        if (overlay.hidden) {
            return;
        }
        const viewport = readViewport();
        const result = gesture.handlePointerMove({
            clientX: event.clientX,
            clientY: event.clientY,
            nowMs: Date.now(),
            viewportHeight: viewport.viewportHeight,
            viewportWidth: viewport.viewportWidth,
        });
        if (result.action === "close") {
            close();
        } else if (result.action !== "none") {
            renderSnapshot(result.snapshot);
        }
    };

    const handlePointerUp = (event) => {
        if (overlay.hidden) {
            return;
        }
        const snapshotBefore = gesture.getSnapshot();
        if (snapshotBefore.mode !== "marking") {
            return;
        }
        const viewport = readViewport();
        const result = gesture.handlePointerUp({
            clientX: event.clientX,
            clientY: event.clientY,
            nowMs: Date.now(),
            viewportHeight: viewport.viewportHeight,
            viewportWidth: viewport.viewportWidth,
        });
        if (result.action === "execute") {
            close();
            executeSelectedItem(result.item);
            return;
        }
        if (result.action === "close") {
            close();
            return;
        }
        if (result.snapshot.mode !== "marking") {
            stopDwellTimer();
        }
        renderSnapshot(result.snapshot);
    };

    const handleOutsideMouseDown = (event) => {
        if (overlay.hidden) {
            return;
        }
        const snapshot = gesture.getSnapshot();
        if (snapshot.mode === "marking") {
            return;
        }
        const target = /** @type {Node | null} */ (event.target);
        if (target === overlay || !containsNode(target)) {
            close();
        }
    };

    const handleKeyDown = (event) => {
        if (event.defaultPrevented || overlay.hidden) {
            return;
        }
        if (event.ctrlKey || event.altKey || event.metaKey) {
            return;
        }
        if (event.key === "Tab") {
            event.preventDefault?.();
            event.stopPropagation?.();
            event.stopImmediatePropagation?.();
            const viewport = readViewport();
            const result = gesture.handleKeyDown(event.shiftKey ? "ArrowLeft" : "ArrowRight", {
                viewportHeight: viewport.viewportHeight,
                viewportWidth: viewport.viewportWidth,
            });
            if (result.action !== "none") {
                stopDwellTimer();
                renderSnapshot(result.snapshot);
                if (result.snapshot.activeHit?.kind === "item") {
                    renderedNodeButtons[result.snapshot.activeHit.index]?.focus?.();
                }
            }
            return;
        }
        const viewport = readViewport();
        const result = gesture.handleKeyDown(String(event.key ?? ""), {
            viewportHeight: viewport.viewportHeight,
            viewportWidth: viewport.viewportWidth,
        });
        if (result.action === "none") {
            return;
        }
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
        if (result.action === "execute") {
            close();
            executeSelectedItem(result.item);
        } else if (result.action === "close") {
            close();
        } else {
            stopDwellTimer();
            renderSnapshot(result.snapshot);
        }
    };

    const handleDismiss = () => {
        if (!overlay.hidden) {
            close();
        }
    };

    const attachOpenListeners = () => {
        if (listenersAttached || disposed) {
            return;
        }
        listenersAttached = true;
        documentObject.addEventListener("pointermove", handlePointerMove, {
            capture: true,
            passive: true,
        });
        documentObject.addEventListener("pointerup", handlePointerUp, true);
        documentObject.addEventListener("pointercancel", handleDismiss, true);
        documentObject.addEventListener("mousedown", handleOutsideMouseDown, true);
        documentObject.addEventListener("keydown", handleKeyDown, true);
        if (typeof globalObject.addEventListener === "function") {
            globalObject.addEventListener("resize", handleDismiss);
            globalObject.addEventListener("blur", handleDismiss);
        }
    };

    const detachOpenListeners = () => {
        if (!listenersAttached) {
            return;
        }
        listenersAttached = false;
        documentObject.removeEventListener("pointermove", handlePointerMove, true);
        documentObject.removeEventListener("pointerup", handlePointerUp, true);
        documentObject.removeEventListener("pointercancel", handleDismiss, true);
        documentObject.removeEventListener("mousedown", handleOutsideMouseDown, true);
        documentObject.removeEventListener("keydown", handleKeyDown, true);
        if (typeof globalObject.removeEventListener === "function") {
            globalObject.removeEventListener("resize", handleDismiss);
            globalObject.removeEventListener("blur", handleDismiss);
        }
    };

    return {
        close,
        closeForOwner,
        containsNode,
        dispose() {
            disposed = true;
            close();
            detachOpenListeners();
            if (overlay.parentNode) {
                overlay.parentNode.removeChild(overlay);
            }
        },
        isOpen() {
            return !overlay.hidden;
        },
        open,
    };
}

function buildActiveHitKey(hit) {
    if (!hit) {
        return "none";
    }
    return hit.kind === "item" ? `item:${hit.index}` : hit.kind;
}

function buildRadialNodeClassName(item, hasSubmenu, isActive) {
    const classes = ["radial-menu-node"];
    if (isActive) {
        classes.push("is-active");
    }
    if (item.disabled) {
        classes.push("is-disabled");
    }
    if (item.danger) {
        classes.push("is-danger");
    }
    if (hasSubmenu) {
        classes.push("is-submenu");
    }
    return classes.join(" ");
}

function createSvgElement(documentObject, tagName, className) {
    const element =
        typeof documentObject.createElementNS === "function"
            ? documentObject.createElementNS(SVG_NS, tagName)
            : documentObject.createElement(tagName);
    element.setAttribute("class", className);
    return element;
}
