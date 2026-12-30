// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Self-contained sandbox interaction engine factory providing `context.ui.selection`,
 * `context.ui.shortcuts`, and `context.ui.pointerDrag`. Captures zero module-level bindings so
 * `createSandboxInteractions.toString()` executes directly inside isolated
 * `<iframe sandbox="allow-scripts">` documents.
 */

/**
 * Builds the frozen `pointerDrag`, `selection`, and `shortcuts` UI kit namespaces.
 * @param {{
 *   defaultShell?: Pick<ShellPluginApi, "isContextMenuOpen" | "isModalOpen"> | null,
 *   documentObject: any,
 *   domHelpers: {
 *     attachListener: (target: any, eventType: string, handler: any, signal?: any) => void,
 *     createSafeElement: (doc: any, tagName: string, opts?: any) => any,
 *     isEditableTarget: (target: any) => boolean,
 *     readBoundingRect?: (element: any) => { bottom: number, height: number, left: number, right: number, top: number, width: number } | null,
 *   },
 *   windowObject: any,
 * }} runtimeDeps Bound sandbox document, window, and safe-DOM helpers.
 */
export function createSandboxInteractions(runtimeDeps) {
    const { defaultShell = null, documentObject, domHelpers, windowObject } = runtimeDeps;
    const { attachListener, createSafeElement, isEditableTarget, readBoundingRect } = domHelpers;

    const AUTO_SCROLL_BASE_FRAME_MS = 1000 / 60;
    const AUTO_SCROLL_EDGE_PX = 40;
    const AUTO_SCROLL_MAX_DELTA_MS = 100;
    const AUTO_SCROLL_STEP_PX = 14;
    const CLICK_SUPPRESSION_WINDOW_MS = 250;
    const DRAG_ACTIVATION_THRESHOLD_PX = 6;
    const GHOST_OFFSET_X_PX = 14;
    const GHOST_OFFSET_Y_PX = 12;

    const KEY_DISPLAY_LABELS = Object.freeze({
        arrowdown: "↓",
        arrowleft: "←",
        arrowright: "→",
        arrowup: "↑",
        backspace: "Backspace",
        delete: "Delete",
        enter: "↵",
        escape: "Escape",
        pagedown: "Page Down",
        pageup: "Page Up",
        plus: "+",
        space: "Space",
        tab: "Tab",
    });

    const resolveCursorIndex = (selectionState, visibleIds) => {
        if (selectionState.cursorId !== null) {
            const cursorIndex = visibleIds.indexOf(selectionState.cursorId);
            if (cursorIndex >= 0) {
                return cursorIndex;
            }
        }
        if (selectionState.selectedIds.size > 0) {
            return visibleIds.findIndex((id) => selectionState.selectedIds.has(id));
        }
        return -1;
    };

    const rectsIntersect = (first, second) => {
        if (!first || !second) {
            return false;
        }
        const hasPositiveArea =
            first.right > first.left &&
            first.bottom > first.top &&
            second.right > second.left &&
            second.bottom > second.top;
        if (!hasPositiveArea) {
            return false;
        }
        return (
            first.left < second.right &&
            first.right > second.left &&
            first.top < second.bottom &&
            first.bottom > second.top
        );
    };

    const clearSelection = (selectionState, clearOptions = {}) => {
        const safeOptions = clearOptions ?? {};
        selectionState.selectedIds.clear();
        selectionState.anchorId = null;
        if (!safeOptions.keepCursor) {
            selectionState.cursorId = null;
        }
    };

    const selectSingle = (selectionState, id) => {
        selectionState.selectedIds.clear();
        selectionState.selectedIds.add(id);
        selectionState.anchorId = id;
        selectionState.cursorId = id;
    };

    const selectRange = (selectionState, visibleIds, targetId, additive) => {
        const targetIndex = visibleIds.indexOf(targetId);
        if (targetIndex < 0) {
            return;
        }
        const anchorIndex =
            selectionState.anchorId !== null ? visibleIds.indexOf(selectionState.anchorId) : -1;
        const startAnchor = anchorIndex >= 0 ? anchorIndex : targetIndex;
        const from = Math.min(startAnchor, targetIndex);
        const to = Math.max(startAnchor, targetIndex);
        if (!additive) {
            selectionState.selectedIds.clear();
        }
        for (let index = from; index <= to; index += 1) {
            selectionState.selectedIds.add(visibleIds[index]);
        }
        selectionState.anchorId = visibleIds[startAnchor];
        selectionState.cursorId = targetId;
    };

    const selection = Object.freeze({
        clearSelection,
        computeNormalizedRect(startX, startY, currentX, currentY) {
            const safeStartX = Number.isFinite(startX) ? startX : 0;
            const safeStartY = Number.isFinite(startY) ? startY : 0;
            const safeCurrentX = Number.isFinite(currentX) ? currentX : 0;
            const safeCurrentY = Number.isFinite(currentY) ? currentY : 0;
            const left = Math.min(safeStartX, safeCurrentX);
            const right = Math.max(safeStartX, safeCurrentX);
            const top = Math.min(safeStartY, safeCurrentY);
            const bottom = Math.max(safeStartY, safeCurrentY);
            return { bottom, height: bottom - top, left, right, top, width: right - left };
        },
        createSelectionState: () => ({ anchorId: null, cursorId: null, selectedIds: new Set() }),
        /**
         * @param {{ anchorId: string | null, cursorId: string | null, selectedIds: Set<string> }} selectionState
         * @param {Array<string> | null} [visibleIds]
         * @returns {Array<string>}
         */
        getSelectedIds(selectionState, visibleIds = null) {
            if (selectionState.selectedIds.size === 0) {
                return [];
            }
            if (!Array.isArray(visibleIds)) {
                return Array.from(selectionState.selectedIds);
            }
            const ordered = [];
            for (const id of visibleIds) {
                if (selectionState.selectedIds.has(id)) {
                    ordered.push(id);
                }
            }
            return ordered;
        },
        moveCursor(selectionState, visibleIds, delta, moveOptions = {}) {
            if (typeof delta !== "number" || !Number.isFinite(delta)) {
                return selectionState.cursorId;
            }
            if (visibleIds.length === 0) {
                clearSelection(selectionState);
                return null;
            }
            const safeOptions = moveOptions ?? {};
            const step = Math.trunc(delta);
            const currentIndex = resolveCursorIndex(selectionState, visibleIds);
            const rawTarget =
                currentIndex < 0 ? (step >= 0 ? 0 : visibleIds.length - 1) : currentIndex + step;
            const targetIndex = Math.max(0, Math.min(visibleIds.length - 1, rawTarget));
            const targetId = visibleIds[targetIndex];
            if (safeOptions.extend) {
                if (selectionState.anchorId === null && currentIndex >= 0) {
                    selectionState.anchorId = visibleIds[currentIndex];
                }
                selectRange(selectionState, visibleIds, targetId, false);
                return targetId;
            }
            if (safeOptions.preserveSelection) {
                selectionState.cursorId = targetId;
                if (selectionState.anchorId === null) {
                    selectionState.anchorId = targetId;
                }
                return targetId;
            }
            selectSingle(selectionState, targetId);
            return targetId;
        },
        reconcileSelection(selectionState, visibleIds) {
            if (
                selectionState.selectedIds.size === 0 &&
                selectionState.cursorId === null &&
                selectionState.anchorId === null
            ) {
                return;
            }
            const present = new Set(visibleIds);
            for (const id of selectionState.selectedIds) {
                if (!present.has(id)) {
                    selectionState.selectedIds.delete(id);
                }
            }
            if (selectionState.cursorId !== null && !present.has(selectionState.cursorId)) {
                const remainingSelected = visibleIds.find((id) =>
                    selectionState.selectedIds.has(id)
                );
                selectionState.cursorId = remainingSelected ?? visibleIds[0] ?? null;
            }
            if (selectionState.anchorId !== null && !present.has(selectionState.anchorId)) {
                selectionState.anchorId = selectionState.cursorId;
            }
        },
        selectAll(selectionState, visibleIds) {
            selectionState.selectedIds.clear();
            for (const id of visibleIds) {
                selectionState.selectedIds.add(id);
            }
            if (visibleIds.length === 0) {
                selectionState.anchorId = null;
                selectionState.cursorId = null;
                return;
            }
            if (
                selectionState.anchorId === null ||
                !selectionState.selectedIds.has(selectionState.anchorId)
            ) {
                selectionState.anchorId = visibleIds[0];
            }
            if (
                selectionState.cursorId === null ||
                !selectionState.selectedIds.has(selectionState.cursorId)
            ) {
                selectionState.cursorId = visibleIds[visibleIds.length - 1];
            }
        },
        selectByMarqueeRect(selectionState, itemRects, marqueeRect, marqueeOptions = {}) {
            const isBooleanOption = typeof marqueeOptions === "boolean";
            const additive = isBooleanOption ? marqueeOptions : Boolean(marqueeOptions?.additive);
            const baseSelectedIds =
                !isBooleanOption && marqueeOptions?.baseSelectedIds
                    ? marqueeOptions.baseSelectedIds
                    : null;
            if (!additive) {
                selectionState.selectedIds.clear();
            } else if (baseSelectedIds !== null && baseSelectedIds !== selectionState.selectedIds) {
                selectionState.selectedIds.clear();
                for (const id of baseSelectedIds) {
                    selectionState.selectedIds.add(id);
                }
            }
            let firstHit = null;
            let lastHit = null;
            for (const item of itemRects) {
                if (!rectsIntersect(item.rect, marqueeRect)) {
                    continue;
                }
                selectionState.selectedIds.add(item.id);
                if (firstHit === null) {
                    firstHit = item.id;
                }
                lastHit = item.id;
            }
            if (!additive) {
                selectionState.anchorId = firstHit;
                selectionState.cursorId = lastHit;
                return;
            }
            if (lastHit !== null) {
                selectionState.cursorId = lastHit;
                if (selectionState.anchorId === null) {
                    selectionState.anchorId = firstHit;
                }
            }
        },
        selectRange,
        selectSingle,
        toggleItem(selectionState, id) {
            if (selectionState.selectedIds.has(id)) {
                selectionState.selectedIds.delete(id);
            } else {
                selectionState.selectedIds.add(id);
            }
            selectionState.cursorId = id;
            selectionState.anchorId = id;
        },
    });

    const formatShortcutKey = (keyName) => {
        if (typeof keyName !== "string") {
            return "";
        }
        const lower = keyName.toLowerCase();
        if (Object.hasOwn(KEY_DISPLAY_LABELS, lower)) {
            return KEY_DISPLAY_LABELS[lower];
        }
        if (keyName.length === 1 || /^f\d{1,2}$/i.test(keyName)) {
            return keyName.toUpperCase();
        }
        return keyName;
    };

    const parseCombo = (combo) => {
        const raw = String(combo ?? "");
        if (raw === " ") {
            return { alt: false, ctrl: false, displayKey: "Space", key: "space", shift: false };
        }
        const trimmed = raw.trim();
        if (trimmed.length === 0) {
            return { alt: false, ctrl: false, displayKey: "", key: "", shift: false };
        }
        if (trimmed === "+") {
            return { alt: false, ctrl: false, displayKey: "+", key: "+", shift: false };
        }
        const parts = raw.split("+");
        let key = "";
        let displayKey = "";
        let prefixParts = parts;
        if (
            parts.length >= 2 &&
            parts[parts.length - 1].trim() === "" &&
            parts[parts.length - 2].trim() === ""
        ) {
            key = "+";
            displayKey = "+";
            prefixParts = parts.slice(0, -2);
        } else if (parts[parts.length - 1] === " ") {
            key = "space";
            displayKey = "Space";
            prefixParts = parts.slice(0, -1);
        }
        let alt = false;
        let ctrl = false;
        let shift = false;
        for (const part of prefixParts) {
            const clean = part.trim();
            const lower = clean.toLowerCase();
            if (lower.length === 0) {
                continue;
            }
            if (lower === "ctrl" || lower === "cmd" || lower === "mod") {
                ctrl = true;
            } else if (lower === "alt") {
                alt = true;
            } else if (lower === "shift") {
                shift = true;
            } else if (lower === "plus") {
                key = "+";
                displayKey = "+";
            } else {
                key = lower;
                displayKey = clean;
            }
        }
        return { alt, ctrl, displayKey, key, shift };
    };

    const formatComboTokens = (spec) => {
        const tokens = [];
        if (spec.ctrl) {
            tokens.push("Ctrl");
        }
        if (spec.alt) {
            tokens.push("Alt");
        }
        if (spec.shift) {
            tokens.push("Shift");
        }
        tokens.push(formatShortcutKey(spec.displayKey));
        const interleaved = [];
        for (let index = 0; index < tokens.length; index += 1) {
            if (index > 0) {
                interleaved.push("+");
            }
            interleaved.push(tokens[index]);
        }
        return interleaved;
    };

    const normalizeEventKey = (rawKey) => {
        if (typeof rawKey !== "string" || rawKey.length === 0) {
            return "";
        }
        if (rawKey === " ") {
            return "space";
        }
        const lower = rawKey.toLowerCase();
        return lower === "spacebar" ? "space" : lower;
    };

    const matchesShortcutSpec = (event, spec) => {
        if (spec.key.length === 0) {
            return false;
        }
        const ctrlPressed = Boolean(event.ctrlKey || event.metaKey);
        const rawKey = typeof event.key === "string" ? event.key : "";
        const ignoreLayoutShift =
            !spec.shift &&
            spec.key.length === 1 &&
            spec.key.toLowerCase() === spec.key.toUpperCase() &&
            rawKey === spec.key;
        if (
            ctrlPressed !== spec.ctrl ||
            Boolean(event.altKey) !== spec.alt ||
            (!ignoreLayoutShift && Boolean(event.shiftKey) !== spec.shift)
        ) {
            return false;
        }
        if (spec.key === "space") {
            return rawKey === " " || rawKey.toLowerCase() === "spacebar";
        }
        return rawKey.toLowerCase() === spec.key;
    };

    const buildShortcutSections = (bindings) => {
        const safeBindings = Array.isArray(bindings) ? bindings : [];
        const grouped = new Map();
        for (const binding of safeBindings) {
            if (
                !binding ||
                typeof binding.section !== "string" ||
                typeof binding.description !== "string"
            ) {
                continue;
            }
            const sectionTitle = binding.section.trim();
            const description = binding.description.trim();
            if (sectionTitle.length === 0 || description.length === 0) {
                continue;
            }
            const spec = parseCombo(binding.combo);
            if (spec.key.length === 0) {
                continue;
            }
            let items = grouped.get(sectionTitle);
            if (!items) {
                items = [];
                grouped.set(sectionTitle, items);
            }
            const item = { description, keys: formatComboTokens(spec) };
            if (typeof binding.note === "string" && binding.note.trim().length > 0) {
                item.note = binding.note.trim();
            }
            items.push(item);
        }
        const sections = [];
        for (const [title, items] of grouped.entries()) {
            sections.push({ items, title });
        }
        return sections;
    };

    const shortcuts = Object.freeze({
        buildShortcutSections,
        createShortcutManager(managerOptions) {
            const safeOptions = managerOptions ?? { bindings: [] };
            const sourceBindings = Array.isArray(safeOptions.bindings)
                ? [...safeOptions.bindings]
                : [];
            const isActive =
                typeof safeOptions.isActive === "function" ? safeOptions.isActive : () => true;
            const isSuspended =
                typeof safeOptions.isSuspended === "function"
                    ? safeOptions.isSuspended
                    : () => false;
            const resolvedShell =
                safeOptions.shell && typeof safeOptions.shell === "object"
                    ? safeOptions.shell
                    : defaultShell;
            const guardOverlays =
                safeOptions.guardOverlays !== undefined
                    ? Boolean(safeOptions.guardOverlays)
                    : resolvedShell !== null;
            const ignoreWhenHidden =
                safeOptions.ignoreWhenHidden !== undefined
                    ? Boolean(safeOptions.ignoreWhenHidden)
                    : true;
            let attachedDocument = null;
            const bindingsByKey = new Map();
            for (const binding of sourceBindings) {
                if (!binding || typeof binding.action !== "function") {
                    continue;
                }
                const spec = parseCombo(binding.combo);
                if (spec.key.length === 0) {
                    continue;
                }
                let bucket = bindingsByKey.get(spec.key);
                if (!bucket) {
                    bucket = [];
                    bindingsByKey.set(spec.key, bucket);
                }
                bucket.push({ allowInInput: Boolean(binding.allowInInput), binding, spec });
            }
            const handleKeyDown = (event) => {
                if (
                    !event ||
                    event.isComposing ||
                    event.key === "Process" ||
                    event.defaultPrevented ||
                    !isActive() ||
                    isSuspended()
                ) {
                    return false;
                }
                if (ignoreWhenHidden) {
                    const targetDocument =
                        attachedDocument ?? event.target?.ownerDocument ?? documentObject ?? null;
                    if (targetDocument?.visibilityState === "hidden") {
                        return false;
                    }
                }
                if (
                    guardOverlays &&
                    resolvedShell !== null &&
                    ((typeof resolvedShell.isModalOpen === "function" &&
                        resolvedShell.isModalOpen()) ||
                        (typeof resolvedShell.isContextMenuOpen === "function" &&
                            resolvedShell.isContextMenuOpen()))
                ) {
                    return false;
                }
                const bucket = bindingsByKey.get(normalizeEventKey(event.key));
                if (!bucket) {
                    return false;
                }
                const eventPath =
                    typeof event.composedPath === "function" ? event.composedPath() : null;
                const resolvedTarget =
                    Array.isArray(eventPath) &&
                    eventPath.length > 0 &&
                    eventPath[0] !== null &&
                    eventPath[0] !== undefined
                        ? eventPath[0]
                        : event.target;
                const inEditable = isEditableTarget(resolvedTarget);
                for (const entry of bucket) {
                    if (inEditable && !entry.allowInInput) {
                        continue;
                    }
                    if (!matchesShortcutSpec(event, entry.spec)) {
                        continue;
                    }
                    if (typeof entry.binding.when === "function" && !entry.binding.when(event)) {
                        continue;
                    }
                    event.preventDefault?.();
                    event.stopPropagation?.();
                    entry.binding.action(event);
                    return true;
                }
                return false;
            };
            return {
                attach(targetDoc, signal) {
                    attachedDocument = targetDoc ?? null;
                    attachListener(targetDoc, "keydown", handleKeyDown, signal);
                },
                getSections: () => buildShortcutSections(sourceBindings),
                handleKeyDown,
            };
        },
        formatShortcutKey,
    });

    const readElementBoundingRect = (element) => {
        if (typeof readBoundingRect === "function") {
            return readBoundingRect(element);
        }
        if (!element || typeof element.getBoundingClientRect !== "function") {
            return null;
        }
        const rect = element.getBoundingClientRect();
        if (
            !rect ||
            !Number.isFinite(rect.left) ||
            !Number.isFinite(rect.top) ||
            !Number.isFinite(rect.right) ||
            !Number.isFinite(rect.bottom)
        ) {
            return null;
        }
        return {
            bottom: rect.bottom,
            height: Number.isFinite(rect.height) ? rect.height : rect.bottom - rect.top,
            left: rect.left,
            right: rect.right,
            top: rect.top,
            width: Number.isFinite(rect.width) ? rect.width : rect.right - rect.left,
        };
    };

    const computeAxisAutoScroll = (
        pointerCoord,
        minEdge,
        maxEdge,
        currentScroll,
        scrollSize,
        clientSize,
        stepPx
    ) => {
        if (!Number.isFinite(currentScroll) || !Number.isFinite(scrollSize) || !Number.isFinite(clientSize)) {
            return null;
        }
        const maxScroll = Math.max(0, scrollSize - clientSize);
        if (maxScroll === 0) {
            return null;
        }
        if (pointerCoord - minEdge < AUTO_SCROLL_EDGE_PX) {
            const nextOffset = Math.max(0, currentScroll - stepPx);
            return nextOffset !== currentScroll ? nextOffset : null;
        }
        if (maxEdge - pointerCoord < AUTO_SCROLL_EDGE_PX) {
            const nextOffset = Math.min(maxScroll, currentScroll + stepPx);
            return nextOffset !== currentScroll ? nextOffset : null;
        }
        return null;
    };

    const computeEdgeAutoScroll = (scrollContainer, pointerX, pointerY, deltaMs) => {
        if (!Number.isFinite(deltaMs) || deltaMs <= 0) {
            return null;
        }
        const clampedDeltaMs = Math.min(AUTO_SCROLL_MAX_DELTA_MS, deltaMs);
        const stepPx = AUTO_SCROLL_STEP_PX * (clampedDeltaMs / AUTO_SCROLL_BASE_FRAME_MS);
        if (stepPx <= 0) {
            return null;
        }
        const rect = readElementBoundingRect(scrollContainer);
        if (rect === null) {
            return null;
        }
        const nextScrollTop = computeAxisAutoScroll(
            pointerY,
            rect.top,
            rect.bottom,
            scrollContainer.scrollTop,
            scrollContainer.scrollHeight,
            scrollContainer.clientHeight,
            stepPx
        );
        const nextScrollLeft = computeAxisAutoScroll(
            pointerX,
            rect.left,
            rect.right,
            scrollContainer.scrollLeft,
            scrollContainer.scrollWidth,
            scrollContainer.clientWidth,
            stepPx
        );
        if (nextScrollTop === null && nextScrollLeft === null) {
            return null;
        }
        return { nextScrollLeft, nextScrollTop };
    };

    const createPointerDragController = (dragConfig) => {
        const doc = dragConfig?.documentObject ?? documentObject;
        const win = dragConfig?.globalObject ?? windowObject;
        const enableCopyMode = Boolean(dragConfig?.enableCopyMode);
        const showModeBadge =
            typeof dragConfig?.showModeBadge === "boolean"
                ? dragConfig.showModeBadge
                : enableCopyMode;
        const copyModeLabel =
            typeof dragConfig?.modeLabels?.copy === "string" && dragConfig.modeLabels.copy.length > 0
                ? dragConfig.modeLabels.copy
                : "Copy";
        const moveModeLabel =
            typeof dragConfig?.modeLabels?.move === "string" && dragConfig.modeLabels.move.length > 0
                ? dragConfig.modeLabels.move
                : "Move";
        const explicitNow = typeof dragConfig?.now === "function" ? dragConfig.now : null;
        const hasExplicitNow = explicitNow !== null;
        const nowFn = explicitNow ?? (() => Date.now());
        const resolveDropTarget =
            typeof dragConfig?.resolveDropTarget === "function"
                ? dragConfig.resolveDropTarget
                : () => null;
        const onDrop = typeof dragConfig?.onDrop === "function" ? dragConfig.onDrop : () => {};
        const onDragStateChange =
            typeof dragConfig?.onDragStateChange === "function"
                ? dragConfig.onDragStateChange
                : null;
        const setTimeoutFn =
            typeof win?.setTimeout === "function" ? win.setTimeout.bind(win) : setTimeout;
        const clearTimeoutFn =
            typeof win?.clearTimeout === "function" ? win.clearTimeout.bind(win) : clearTimeout;
        const requestAnimationFrameFn =
            typeof win?.requestAnimationFrame === "function"
                ? win.requestAnimationFrame.bind(win)
                : null;
        const cancelAnimationFrameFn =
            typeof win?.cancelAnimationFrame === "function"
                ? win.cancelAnimationFrame.bind(win)
                : null;

        /**
         * @type {{
         *   active: boolean,
         *   captureTarget: any,
         *   ghostCopyMode: boolean,
         *   ghostElement: any,
         *   ghostModeBadge: any,
         *   ghostModeText: string,
         *   highlightedElement: any,
         *   items: Array<any>,
         *   label: string,
         *   lastAutoScrollMs: number | null,
         *   lastPointerX: number,
         *   lastPointerY: number,
         *   mode: string,
         *   pendingPointerX: number,
         *   pendingPointerY: number,
         *   pointerId: number | null,
         *   rafId: number | null,
         *   resolvedTarget: { element?: any, label?: string, scrollContainer?: any, target: any } | null,
         *   sourceElement: any,
         *   sourceZone: string | null,
         *   startPointerX: number,
         *   startPointerY: number,
         * } | null}
         */
        let session = null;
        /** @type {unknown} */
        let clickSuppressionTimer = null;
        let controllerDisposed = false;
        let suppressClickUntil = 0;

        const clearSuppressedClick = () => {
            suppressClickUntil = 0;
            if (clickSuppressionTimer !== null) {
                clearTimeoutFn(/** @type {any} */ (clickSuppressionTimer));
                clickSuppressionTimer = null;
            }
            doc?.removeEventListener?.("click", handleSuppressedClick, true);
        };
        const handleSuppressedClick = (event) => {
            const suppress = nowFn() <= suppressClickUntil;
            clearSuppressedClick();
            if (suppress) {
                event.preventDefault?.();
                event.stopPropagation?.();
            }
        };
        const armClickSuppression = () => {
            if (controllerDisposed) {
                return;
            }
            clearSuppressedClick();
            suppressClickUntil = nowFn() + CLICK_SUPPRESSION_WINDOW_MS;
            doc?.addEventListener?.("click", handleSuppressedClick, true);
            if (typeof setTimeoutFn === "function") {
                clickSuppressionTimer = setTimeoutFn(() => {
                    clickSuppressionTimer = null;
                    clearSuppressedClick();
                }, CLICK_SUPPRESSION_WINDOW_MS);
                if (
                    clickSuppressionTimer !== null &&
                    typeof clickSuppressionTimer === "object" &&
                    typeof (/** @type {{ unref?: () => void }} */ (clickSuppressionTimer)).unref ===
                        "function"
                ) {
                    /** @type {{ unref: () => void }} */ (clickSuppressionTimer).unref();
                }
            }
        };
        const cancelScheduledFrame = (targetSession) => {
            if (targetSession !== null && targetSession.rafId !== null) {
                cancelAnimationFrameFn?.(targetSession.rafId);
                targetSession.rafId = null;
            }
        };
        const positionGhost = (ghost, pointerX, pointerY) => {
            if (ghost?.style) {
                ghost.style.transform = `translate3d(${Math.round(pointerX + GHOST_OFFSET_X_PX)}px, ${Math.round(pointerY + GHOST_OFFSET_Y_PX)}px, 0)`;
            }
        };
        const syncGhostContent = (targetSession) => {
            if (!targetSession.ghostElement || !targetSession.ghostModeBadge) {
                return;
            }
            const targetLabel =
                typeof targetSession.resolvedTarget?.label === "string"
                    ? targetSession.resolvedTarget.label
                    : "";
            const modeText =
                targetLabel.length > 0
                    ? targetLabel
                    : showModeBadge
                      ? targetSession.mode === "copy"
                          ? copyModeLabel
                          : moveModeLabel
                      : "";
            const shouldShowBadge = modeText.length > 0;
            if (targetSession.ghostModeBadge.hidden !== !shouldShowBadge) {
                targetSession.ghostModeBadge.hidden = !shouldShowBadge;
            }
            if (targetSession.ghostModeText !== modeText) {
                targetSession.ghostModeBadge.textContent = modeText;
                targetSession.ghostModeText = modeText;
            }
            const isCopyMode = enableCopyMode && targetSession.mode === "copy";
            if (targetSession.ghostCopyMode !== isCopyMode) {
                targetSession.ghostElement.classList?.toggle?.("skit-drag-ghost-copy", isCopyMode);
                targetSession.ghostCopyMode = isCopyMode;
            }
        };
        const teardownSession = () => {
            doc?.removeEventListener?.("pointermove", handlePointerMove);
            doc?.removeEventListener?.("pointerup", handlePointerUp);
            doc?.removeEventListener?.("pointercancel", handlePointerCancel);
            doc?.removeEventListener?.("keydown", handleKeyDown, true);
            doc?.removeEventListener?.("keyup", handleKeyUp, true);
            win?.removeEventListener?.("blur", handleCancel);
            if (!session) {
                return false;
            }
            cancelScheduledFrame(session);
            const wasActive = session.active;
            session.highlightedElement?.classList?.remove?.("skit-drop-target");
            if (session.ghostElement?.parentNode) {
                session.ghostElement.parentNode.removeChild(session.ghostElement);
            } else {
                session.ghostElement?.remove?.();
            }
            session.sourceElement?.classList?.remove?.("skit-dragging-source");
            doc?.body?.classList?.remove?.("skit-is-dragging");
            if (wasActive) {
                try {
                    if (
                        session.pointerId !== null &&
                        typeof session.captureTarget?.releasePointerCapture === "function"
                    ) {
                        session.captureTarget.releasePointerCapture(session.pointerId);
                    }
                } catch {
                    // Ignore pointer capture release errors in synthetic environments.
                }
            }
            session = null;
            if (wasActive && onDragStateChange) {
                onDragStateChange(false);
            }
            return wasActive;
        };
        const updateDropTarget = (pointerX, pointerY, updateOptions = {}) => {
            if (!session || !Number.isFinite(pointerX) || !Number.isFinite(pointerY)) {
                return false;
            }
            const allowAutoScroll = updateOptions.allowAutoScroll !== false;
            const frameMs = Number.isFinite(updateOptions.frameMs) ? updateOptions.frameMs : nowFn();
            // Batch all DOM/layout reads before applying transform, scroll, class, or text writes.
            const resolved = resolveDropTarget(pointerX, pointerY, {
                items: [...session.items],
                mode: session.mode,
                sourceZone: session.sourceZone,
            });
            if (!session) {
                return false;
            }
            const scrollContainer = allowAutoScroll ? (resolved?.scrollContainer ?? null) : null;
            /** @type {{ nextScrollLeft: number | null, nextScrollTop: number | null } | null} */
            let scrollDelta = null;
            if (scrollContainer !== null) {
                const elapsedMs =
                    session.lastAutoScrollMs === null
                        ? AUTO_SCROLL_BASE_FRAME_MS
                        : Math.max(0, frameMs - session.lastAutoScrollMs);
                scrollDelta = computeEdgeAutoScroll(scrollContainer, pointerX, pointerY, elapsedMs);
                if (scrollDelta !== null) {
                    session.lastAutoScrollMs = frameMs;
                } else if (elapsedMs > 0) {
                    session.lastAutoScrollMs = null;
                }
            } else if (allowAutoScroll) {
                session.lastAutoScrollMs = null;
            }

            session.lastPointerX = pointerX;
            session.lastPointerY = pointerY;
            positionGhost(session.ghostElement, pointerX, pointerY);
            if (scrollContainer !== null && scrollDelta !== null) {
                if (scrollDelta.nextScrollTop !== null) {
                    scrollContainer.scrollTop = scrollDelta.nextScrollTop;
                }
                if (scrollDelta.nextScrollLeft !== null) {
                    scrollContainer.scrollLeft = scrollDelta.nextScrollLeft;
                }
            }
            const nextElement = resolved?.element ?? null;
            if (session.highlightedElement !== nextElement) {
                session.highlightedElement?.classList?.remove?.("skit-drop-target");
                nextElement?.classList?.add?.("skit-drop-target");
                session.highlightedElement = nextElement;
            }
            session.resolvedTarget = resolved ?? null;
            syncGhostContent(session);
            return scrollDelta !== null;
        };
        const runScheduledFrame = (rafTimestamp) => {
            if (session === null) {
                return;
            }
            session.rafId = null;
            const frameMs =
                hasExplicitNow || !Number.isFinite(rafTimestamp) ? nowFn() : rafTimestamp;
            const didAutoScroll = updateDropTarget(
                session.pendingPointerX,
                session.pendingPointerY,
                { allowAutoScroll: true, frameMs }
            );
            if (
                didAutoScroll &&
                session !== null &&
                session.active &&
                session.rafId === null &&
                requestAnimationFrameFn !== null
            ) {
                session.rafId = requestAnimationFrameFn(runScheduledFrame);
            }
        };
        const matchesPointer = (event) =>
            session !== null &&
            (session.pointerId === null ||
                !Number.isFinite(event?.pointerId) ||
                event.pointerId === session.pointerId);

        const handlePointerMove = (event) => {
            if (!matchesPointer(event) || session === null) {
                return;
            }
            const pointerX = Number.isFinite(event?.clientX) ? event.clientX : null;
            const pointerY = Number.isFinite(event?.clientY) ? event.clientY : null;
            if (pointerX === null || pointerY === null) {
                return;
            }
            session.mode = enableCopyMode && event.ctrlKey ? "copy" : "move";
            session.pendingPointerX = pointerX;
            session.pendingPointerY = pointerY;
            if (!session.active) {
                if (
                    Math.hypot(pointerX - session.startPointerX, pointerY - session.startPointerY) <
                    DRAG_ACTIVATION_THRESHOLD_PX
                ) {
                    return;
                }
                session.active = true;
                try {
                    if (
                        session.pointerId !== null &&
                        typeof session.captureTarget?.setPointerCapture === "function"
                    ) {
                        session.captureTarget.setPointerCapture(session.pointerId);
                    }
                } catch {
                    // Ignore pointer capture restrictions.
                }
                session.sourceElement?.classList?.add?.("skit-dragging-source");
                doc?.body?.classList?.add?.("skit-is-dragging");
                const ghost = createSafeElement(doc, "div", { className: "skit-drag-ghost" });
                ghost.style.left = "0px";
                ghost.style.top = "0px";
                ghost.appendChild(
                    createSafeElement(doc, "span", {
                        className: "skit-drag-ghost-label",
                        textContent: session.label,
                    })
                );
                const initialModeText = showModeBadge
                    ? session.mode === "copy"
                        ? copyModeLabel
                        : moveModeLabel
                    : "";
                const badge = createSafeElement(doc, "span", {
                    className: "skit-drag-ghost-mode",
                    textContent: initialModeText,
                });
                badge.hidden = initialModeText.length === 0;
                const isCopyMode = enableCopyMode && session.mode === "copy";
                ghost.classList?.toggle?.("skit-drag-ghost-copy", isCopyMode);
                ghost.appendChild(badge);
                doc?.body?.appendChild?.(ghost);
                session.ghostCopyMode = isCopyMode;
                session.ghostElement = ghost;
                session.ghostModeBadge = badge;
                session.ghostModeText = initialModeText;
                positionGhost(ghost, pointerX, pointerY);
                onDragStateChange?.(true);
                if (!session) {
                    return;
                }
            }
            if (requestAnimationFrameFn !== null) {
                if (session.rafId === null) {
                    session.rafId = requestAnimationFrameFn(runScheduledFrame);
                }
                return;
            }
            updateDropTarget(pointerX, pointerY, { allowAutoScroll: true, frameMs: nowFn() });
        };
        const handlePointerUp = (event) => {
            if (!matchesPointer(event) || session === null) {
                return;
            }
            let wasActive = false;
            /** @type {{ items: Array<any>, mode: string, sourceZone: string | null, target: any } | null} */
            let payload = null;
            try {
                cancelScheduledFrame(session);
                session.mode = enableCopyMode && event.ctrlKey ? "copy" : "move";
                if (
                    session.active &&
                    Number.isFinite(event?.clientX) &&
                    Number.isFinite(event?.clientY)
                ) {
                    updateDropTarget(event.clientX, event.clientY, { allowAutoScroll: false });
                }
                if (session !== null) {
                    wasActive = session.active;
                    payload = {
                        items: [...session.items],
                        mode: session.mode,
                        sourceZone: session.sourceZone,
                        target: session.resolvedTarget ? session.resolvedTarget.target : null,
                    };
                }
            } finally {
                teardownSession();
            }
            if (wasActive) {
                armClickSuppression();
                if (payload !== null && payload.target !== null) {
                    onDrop(payload);
                }
            }
        };
        const handleCancel = () => {
            if (teardownSession()) {
                armClickSuppression();
            }
        };
        const handlePointerCancel = (event) => {
            if (matchesPointer(event)) {
                handleCancel();
            }
        };
        const handleKeyDown = (event) => {
            if (session === null) {
                return;
            }
            if (event?.key === "Escape") {
                event.preventDefault?.();
                event.stopPropagation?.();
                handleCancel();
                return;
            }
            if (!enableCopyMode || event?.key !== "Control" || !session.active) {
                return;
            }
            if (event.repeat || session.mode === "copy") {
                return;
            }
            session.mode = "copy";
            updateDropTarget(session.pendingPointerX, session.pendingPointerY, {
                allowAutoScroll: false,
            });
        };
        const handleKeyUp = (event) => {
            if (
                !enableCopyMode ||
                session === null ||
                !session.active ||
                event?.key !== "Control"
            ) {
                return;
            }
            if (event.ctrlKey || session.mode === "move") {
                return;
            }
            session.mode = "move";
            updateDropTarget(session.pendingPointerX, session.pendingPointerY, {
                allowAutoScroll: false,
            });
        };

        return {
            beginDrag(event, startOptions) {
                if (controllerDisposed || event?.button !== 0) {
                    return;
                }
                const startX = Number.isFinite(event?.clientX) ? event.clientX : null;
                const startY = Number.isFinite(event?.clientY) ? event.clientY : null;
                if (
                    startX === null ||
                    startY === null ||
                    !Array.isArray(startOptions?.items) ||
                    startOptions.items.length === 0
                ) {
                    return;
                }
                teardownSession();
                session = {
                    active: false,
                    captureTarget: event?.currentTarget ?? event?.target ?? null,
                    ghostCopyMode: false,
                    ghostElement: null,
                    ghostModeBadge: null,
                    ghostModeText: "",
                    highlightedElement: null,
                    items: [...startOptions.items],
                    label:
                        typeof startOptions.label === "string" && startOptions.label.length > 0
                            ? startOptions.label
                            : startOptions.items.length === 1
                              ? "1 item"
                              : `${startOptions.items.length} items`,
                    lastAutoScrollMs: null,
                    lastPointerX: startX,
                    lastPointerY: startY,
                    mode: enableCopyMode && event.ctrlKey ? "copy" : "move",
                    pendingPointerX: startX,
                    pendingPointerY: startY,
                    pointerId: Number.isFinite(event?.pointerId) ? event.pointerId : null,
                    rafId: null,
                    resolvedTarget: null,
                    sourceElement: startOptions.sourceElement ?? null,
                    sourceZone:
                        typeof startOptions.sourceZone === "string" ? startOptions.sourceZone : null,
                    startPointerX: startX,
                    startPointerY: startY,
                };
                doc?.addEventListener?.("pointermove", handlePointerMove, { passive: true });
                doc?.addEventListener?.("pointerup", handlePointerUp);
                doc?.addEventListener?.("pointercancel", handlePointerCancel);
                doc?.addEventListener?.("keydown", handleKeyDown, true);
                doc?.addEventListener?.("keyup", handleKeyUp, true);
                win?.addEventListener?.("blur", handleCancel);
            },
            cancel: () => {
                teardownSession();
            },
            dispose: () => {
                controllerDisposed = true;
                teardownSession();
                clearSuppressedClick();
            },
            isDragging: () => Boolean(session && session.active),
            shouldSuppressClick: () => nowFn() <= suppressClickUntil,
        };
    };

    return {
        pointerDrag: Object.freeze({ createPointerDragController }),
        selection,
        shortcuts,
    };
}
