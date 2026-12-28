// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Self-contained in-iframe cross-window drag-and-drop transfer controller factory. Captures zero
 * module-level bindings so `createSandboxWindowTransferController.toString()` executes directly
 * inside isolated `<iframe sandbox="allow-scripts">` documents.
 */

/**
 * Builds the in-iframe transfer drag source and drop target controller bound to `plugin-bridge/1`.
 * @param {{
 *   documentObject: any,
 *   isDisposed: () => boolean,
 *   postBridgeMessage: (payload: Record<string, any>) => void,
 *   reportPluginError: (rawError: unknown, fatal: boolean) => void,
 *   sendRpcRequest: (method: string, params?: Record<string, any>) => Promise<any>,
 *   windowObject?: any,
 * }} runtimeDeps Bound sandbox DOM, bridge messenger, and lifecycle dependencies.
 */
export function createSandboxWindowTransferController(runtimeDeps) {
    const {
        documentObject,
        isDisposed,
        postBridgeMessage,
        reportPluginError,
        sendRpcRequest,
        windowObject = null,
    } = runtimeDeps;

    const CLICK_SUPPRESSION_MS = 250;
    const DEFAULT_THRESHOLD_PX = 6;
    const MAX_DROP_TARGETS = 8;
    const MAX_TRANSFER_TYPES = 8;
    const STANDARD_TYPES = new Set([
        "stratomicon/nom-blocks",
        "stratomicon/nom-entities",
        "stratomicon/system-fs-entries",
        "stratomicon/vault-files",
        "text/plain",
    ]);
    const CUSTOM_TYPE_PATTERN = /^plugin:[a-z][a-z0-9-]{0,31}\/[a-z][a-z0-9._-]{0,63}$/;

    /** @type {Array<{ accepts: ReadonlyArray<string>, onDragLeave: Function | null, onDragOver: Function, onDrop: Function }>} */
    const dropTargets = [];
    /** @type {Set<{ accepts: ReadonlyArray<string>, onDragLeave: Function | null, onDragOver: Function, onDrop: Function }>} */
    const hoveredTargets = new Set();
    /** @type {{ accepts: ReadonlyArray<string>, onDragLeave: Function | null, onDragOver: Function, onDrop: Function } | null} */
    let lastAcceptedTarget = null;
    let overSequence = 0;
    /** @type {Record<string, any> | null} */
    let activeOutgoingDrag = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let clickSuppressionTimer = null;
    let suppressClickUntil = 0;

    const isValidType = (candidate) =>
        typeof candidate === "string" &&
        (STANDARD_TYPES.has(candidate) || CUSTOM_TYPE_PATTERN.test(candidate));

    const normalizeTypes = (rawTypes) => {
        if (!Array.isArray(rawTypes)) {
            return [];
        }
        /** @type {Array<string>} */
        const result = [];
        for (const item of rawTypes) {
            if (result.length >= MAX_TRANSFER_TYPES) {
                break;
            }
            if (typeof item !== "string") {
                continue;
            }
            const trimmed = item.trim();
            if (isValidType(trimmed) && !result.includes(trimmed)) {
                result.push(trimmed);
            }
        }
        return result;
    };

    const makeRejectedResult = (cancelled) =>
        Object.freeze({
            accepted: false,
            cancelled: Boolean(cancelled),
            effect: "none",
            targetWindowId: null,
        });

    const clearClickSuppression = () => {
        suppressClickUntil = 0;
        if (clickSuppressionTimer !== null) {
            clearTimeout(clickSuppressionTimer);
            clickSuppressionTimer = null;
        }
        documentObject?.removeEventListener?.("click", handleSuppressedClick, true);
    };

    const handleSuppressedClick = (event) => {
        const shouldSuppress = Date.now() <= suppressClickUntil;
        clearClickSuppression();
        if (shouldSuppress) {
            event?.preventDefault?.();
            event?.stopPropagation?.();
        }
    };

    const armClickSuppression = () => {
        if (isDisposed()) {
            return;
        }
        clearClickSuppression();
        suppressClickUntil = Date.now() + CLICK_SUPPRESSION_MS;
        documentObject?.addEventListener?.("click", handleSuppressedClick, true);
        clickSuppressionTimer = setTimeout(() => {
            clickSuppressionTimer = null;
            clearClickSuppression();
        }, CLICK_SUPPRESSION_MS);
        /** @type {any} */ (clickSuppressionTimer)?.unref?.();
    };

    const syncDropTargetConfig = () => {
        if (isDisposed()) {
            return;
        }
        /** @type {Array<string>} */
        const aggregated = [];
        for (const entry of dropTargets) {
            for (const transferType of entry.accepts) {
                if (!aggregated.includes(transferType)) {
                    aggregated.push(transferType);
                }
            }
        }
        void sendRpcRequest("windowShell.setDropTargetConfig", {
            accepts: aggregated,
            active: aggregated.length > 0,
        }).catch(() => {});
    };

    const matchesOfferedTypes = (targetEntry, offeredTypes) => {
        if (!Array.isArray(offeredTypes) || offeredTypes.length === 0) {
            return false;
        }
        for (const offeredType of offeredTypes) {
            if (targetEntry.accepts.includes(offeredType)) {
                return true;
            }
        }
        return false;
    };

    const releaseCaptureSafely = (element, pointerId) => {
        if (
            !element ||
            typeof element.releasePointerCapture !== "function" ||
            !Number.isFinite(pointerId)
        ) {
            return;
        }
        try {
            element.releasePointerCapture(pointerId);
        } catch {
            // Ignore pointer capture release errors.
        }
    };

    const tryCaptureSafely = (element, pointerId) => {
        if (
            !element ||
            typeof element.setPointerCapture !== "function" ||
            !Number.isFinite(pointerId)
        ) {
            return null;
        }
        try {
            element.setPointerCapture(pointerId);
            return element;
        } catch {
            return null;
        }
    };

    const teardownOutgoingListeners = (drag) => {
        if (!drag || drag.listenersDetached) {
            return;
        }
        drag.listenersDetached = true;
        if (drag.rafId !== null && typeof windowObject?.cancelAnimationFrame === "function") {
            windowObject.cancelAnimationFrame(drag.rafId);
            drag.rafId = null;
        }
        releaseCaptureSafely(drag.capturedElement, drag.pointerId);
        drag.capturedElement = null;
        documentObject?.removeEventListener?.("pointermove", drag.onPointerMove);
        documentObject?.removeEventListener?.("pointerup", drag.onPointerUp);
        documentObject?.removeEventListener?.("pointercancel", drag.onPointerCancel);
        documentObject?.removeEventListener?.("keydown", drag.onKeyDown, true);
        documentObject?.removeEventListener?.("keyup", drag.onKeyUp, true);
        windowObject?.removeEventListener?.("blur", drag.onBlur);
    };

    const finishOutgoingDrag = (drag, result) => {
        if (!drag || drag.settled) {
            return;
        }
        drag.settled = true;
        teardownOutgoingListeners(drag);
        if (activeOutgoingDrag === drag) {
            activeOutgoingDrag = null;
        }
        drag.resolve(
            result && typeof result === "object"
                ? Object.freeze({
                      accepted: Boolean(result.accepted),
                      cancelled: Boolean(result.cancelled),
                      effect:
                          result.effect === "move" || result.effect === "copy"
                              ? result.effect
                              : "none",
                      targetWindowId:
                          typeof result.targetWindowId === "string" &&
                          result.targetWindowId.length > 0
                              ? result.targetWindowId
                              : null,
                  })
                : makeRejectedResult(true)
        );
    };

    const cancelActiveOutgoingDrag = (notifyHost) => {
        const drag = activeOutgoingDrag;
        if (!drag) {
            return;
        }
        if (notifyHost) {
            if (drag.sessionId !== null) {
                postBridgeMessage({
                    sessionId: drag.sessionId,
                    type: "sandbox:transfer-cancel",
                });
            } else if (drag.activated) {
                drag.pendingCancel = true;
            }
        }
        finishOutgoingDrag(drag, makeRejectedResult(true));
    };

    /**
     * Notifies previously hovered targets that the pointer has left them.
     * @param {Set<unknown> | null} [keepSet] Matching targets to retain.
     */
    const leaveHoveredTargets = (keepSet = null) => {
        for (const target of [...hoveredTargets]) {
            if (keepSet && keepSet.has(target)) {
                continue;
            }
            hoveredTargets.delete(target);
            if (lastAcceptedTarget === target) {
                lastAcceptedTarget = null;
            }
            if (typeof target.onDragLeave === "function") {
                try {
                    target.onDragLeave();
                } catch (error) {
                    reportPluginError(error, false);
                }
            }
        }
    };

    return {
        dispose() {
            overSequence += 1;
            cancelActiveOutgoingDrag(true);
            clearClickSuppression();
            leaveHoveredTargets(null);
            dropTargets.length = 0;
            lastAcceptedTarget = null;
        },

        handleTransferComplete(payload) {
            const drag = activeOutgoingDrag;
            if (!drag || !payload || typeof payload !== "object") {
                return;
            }
            if (drag.sessionId !== null && payload.sessionId !== drag.sessionId) {
                return;
            }
            finishOutgoingDrag(drag, payload.result ?? makeRejectedResult(true));
        },

        async handleTransferDrop(message) {
            const requestId = message?.requestId;
            const sessionId = message?.sessionId;
            const transfer = message?.transfer;
            const reply = (result) =>
                postBridgeMessage({
                    requestId,
                    result,
                    sessionId,
                    type: "sandbox:transfer-drop-result",
                });
            if (isDisposed() || !transfer || typeof transfer !== "object") {
                leaveHoveredTargets(null);
                reply({ accepted: false, effect: "none" });
                return;
            }
            const offeredTypes = Array.isArray(transfer.types) ? transfer.types : [];
            const acceptedTarget =
                lastAcceptedTarget !== null &&
                dropTargets.includes(lastAcceptedTarget) &&
                matchesOfferedTypes(lastAcceptedTarget, offeredTypes)
                    ? lastAcceptedTarget
                    : null;
            if (acceptedTarget === null) {
                leaveHoveredTargets(null);
                reply({ accepted: false, effect: "none" });
                return;
            }
            const frozenTransfer = Object.freeze({ ...transfer });
            try {
                const rawResult = await acceptedTarget.onDrop(frozenTransfer);
                if (isDisposed()) {
                    return;
                }
                const isAccepted =
                    rawResult === true ||
                    (rawResult !== null &&
                        typeof rawResult === "object" &&
                        rawResult.accepted === true);
                if (isAccepted) {
                    leaveHoveredTargets(null);
                    reply(
                        rawResult === true
                            ? { accepted: true, effect: transfer.effect ?? "move" }
                            : {
                                  accepted: true,
                                  effect:
                                      rawResult.effect === "copy" ||
                                      rawResult.effect === "move"
                                          ? rawResult.effect
                                          : (transfer.effect ?? "move"),
                              }
                    );
                    return;
                }
            } catch (error) {
                reportPluginError(error, false);
            }
            leaveHoveredTargets(null);
            reply({ accepted: false, effect: "none" });
        },

        handleTransferLeave() {
            overSequence += 1;
            leaveHoveredTargets(null);
        },

        async handleTransferOver(message) {
            const requestId = message?.requestId;
            const sessionId = message?.sessionId;
            const offer = message?.offer;
            const currentOverSeq = ++overSequence;
            const reply = (result) =>
                postBridgeMessage({
                    requestId,
                    result,
                    sessionId,
                    type: "sandbox:transfer-over-result",
                });
            if (isDisposed() || !offer || typeof offer !== "object") {
                reply({ accepted: false, effect: "none", label: null });
                return;
            }
            const offeredTypes = Array.isArray(offer.types) ? offer.types : [];
            const matching = dropTargets.filter((entry) =>
                matchesOfferedTypes(entry, offeredTypes)
            );
            const activeHoverSet = new Set(matching);
            leaveHoveredTargets(activeHoverSet);
            const frozenOffer = Object.freeze({ ...offer });
            for (const entry of matching) {
                hoveredTargets.add(entry);
                try {
                    const rawEvaluation = await entry.onDragOver(frozenOffer);
                    if (isDisposed()) {
                        return;
                    }
                    if (overSequence !== currentOverSeq) {
                        reply({ accepted: false, effect: "none", label: null });
                        return;
                    }
                    if (rawEvaluation === true) {
                        lastAcceptedTarget = entry;
                        reply({
                            accepted: true,
                            effect: offer.requestedEffect ?? "move",
                            label: null,
                        });
                        return;
                    }
                    if (
                        rawEvaluation !== null &&
                        typeof rawEvaluation === "object" &&
                        rawEvaluation.accepted === true
                    ) {
                        lastAcceptedTarget = entry;
                        reply({
                            accepted: true,
                            effect:
                                rawEvaluation.effect === "copy" ||
                                rawEvaluation.effect === "move"
                                    ? rawEvaluation.effect
                                    : (offer.requestedEffect ?? "move"),
                            label:
                                typeof rawEvaluation.label === "string"
                                    ? rawEvaluation.label
                                    : null,
                        });
                        return;
                    }
                } catch (error) {
                    reportPluginError(error, false);
                }
            }
            if (overSequence === currentOverSeq) {
                lastAcceptedTarget = null;
            }
            reply({ accepted: false, effect: "none", label: null });
        },

        registerDropTarget(spec) {
            if (
                isDisposed() ||
                spec === null ||
                typeof spec !== "object" ||
                typeof spec.onDragOver !== "function" ||
                typeof spec.onDrop !== "function" ||
                dropTargets.length >= MAX_DROP_TARGETS
            ) {
                return () => {};
            }
            const accepts = normalizeTypes(spec.accepts);
            if (accepts.length === 0) {
                return () => {};
            }
            const entry = {
                accepts: Object.freeze(accepts),
                onDragLeave: typeof spec.onDragLeave === "function" ? spec.onDragLeave : null,
                onDragOver: spec.onDragOver,
                onDrop: spec.onDrop,
            };
            dropTargets.push(entry);
            syncDropTargetConfig();
            let removed = false;
            return () => {
                if (removed) {
                    return;
                }
                removed = true;
                const index = dropTargets.indexOf(entry);
                if (index >= 0) {
                    dropTargets.splice(index, 1);
                }
                if (hoveredTargets.has(entry)) {
                    hoveredTargets.delete(entry);
                    if (lastAcceptedTarget === entry) {
                        lastAcceptedTarget = null;
                    }
                    if (typeof entry.onDragLeave === "function") {
                        try {
                            entry.onDragLeave();
                        } catch (error) {
                            reportPluginError(error, false);
                        }
                    }
                }
                if (!isDisposed()) {
                    syncDropTargetConfig();
                }
            };
        },

        startDrag(pointerEvent, spec) {
            if (
                isDisposed() ||
                activeOutgoingDrag !== null ||
                !pointerEvent ||
                typeof pointerEvent !== "object" ||
                (Number.isFinite(pointerEvent.button) && pointerEvent.button !== 0) ||
                !Number.isFinite(pointerEvent.clientX) ||
                !Number.isFinite(pointerEvent.clientY) ||
                !spec ||
                typeof spec !== "object"
            ) {
                return Promise.resolve(makeRejectedResult(true));
            }
            const normalizedTypes = normalizeTypes(spec.types);
            if (normalizedTypes.length === 0) {
                return Promise.resolve(makeRejectedResult(true));
            }
            const thresholdPx =
                typeof spec.thresholdPx === "number" && Number.isFinite(spec.thresholdPx)
                    ? Math.min(48, Math.max(0, Math.round(spec.thresholdPx)))
                    : DEFAULT_THRESHOLD_PX;
            const startX = pointerEvent.clientX;
            const startY = pointerEvent.clientY;
            const pointerId = Number.isFinite(pointerEvent.pointerId)
                ? pointerEvent.pointerId
                : null;
            const captureCandidate = pointerEvent.currentTarget ?? pointerEvent.target ?? null;

            return new Promise((resolve) => {
                /** @type {Record<string, any>} */
                const drag = {
                    activated: false,
                    altKey: Boolean(pointerEvent.altKey),
                    capturedElement: null,
                    ctrlKey: Boolean(pointerEvent.ctrlKey),
                    lastX: startX,
                    lastY: startY,
                    listenersDetached: false,
                    pendingCancel: false,
                    pendingEnd: null,
                    pendingMove: null,
                    pointerId,
                    rafId: null,
                    resolve,
                    sessionId: null,
                    settled: false,
                    shiftKey: Boolean(pointerEvent.shiftKey),
                };
                activeOutgoingDrag = drag;

                const matchesPointer = (event) =>
                    drag.pointerId === null ||
                    !Number.isFinite(event?.pointerId) ||
                    event.pointerId === drag.pointerId;

                const flushMove = () => {
                    drag.rafId = null;
                    if (drag.settled || !drag.activated || drag.pendingMove === null) {
                        return;
                    }
                    const move = drag.pendingMove;
                    drag.pendingMove = null;
                    if (drag.sessionId !== null) {
                        postBridgeMessage({
                            altKey: move.altKey,
                            clientX: move.clientX,
                            clientY: move.clientY,
                            ctrlKey: move.ctrlKey,
                            sessionId: drag.sessionId,
                            shiftKey: move.shiftKey,
                            type: "sandbox:transfer-move",
                        });
                    } else {
                        drag.pendingMove = move;
                    }
                };

                const scheduleMove = (clientX, clientY, ctrlKey, shiftKey, altKey) => {
                    drag.lastX = clientX;
                    drag.lastY = clientY;
                    drag.ctrlKey = ctrlKey;
                    drag.shiftKey = shiftKey;
                    drag.altKey = altKey;
                    drag.pendingMove = { altKey, clientX, clientY, ctrlKey, shiftKey };
                    if (typeof windowObject?.requestAnimationFrame === "function") {
                        if (drag.rafId === null) {
                            drag.rafId = windowObject.requestAnimationFrame(flushMove);
                        }
                        return;
                    }
                    flushMove();
                };

                const activateDrag = (clientX, clientY, ctrlKey, shiftKey, altKey) => {
                    drag.activated = true;
                    drag.lastX = clientX;
                    drag.lastY = clientY;
                    drag.ctrlKey = ctrlKey;
                    drag.shiftKey = shiftKey;
                    drag.altKey = altKey;
                    drag.capturedElement = tryCaptureSafely(captureCandidate, drag.pointerId);
                    void sendRpcRequest("windowShell.startTransferDrag", {
                        altKey,
                        clientX,
                        clientY,
                        ctrlKey,
                        shiftKey,
                        spec,
                    }).then(
                        (response) => {
                            const sessionId =
                                response &&
                                typeof response === "object" &&
                                Number.isSafeInteger(response.sessionId)
                                    ? response.sessionId
                                    : null;
                            if (sessionId === null) {
                                finishOutgoingDrag(drag, makeRejectedResult(true));
                                return;
                            }
                            drag.sessionId = sessionId;
                            if (drag.settled || drag.pendingCancel) {
                                postBridgeMessage({
                                    sessionId,
                                    type: "sandbox:transfer-cancel",
                                });
                                finishOutgoingDrag(drag, makeRejectedResult(true));
                                return;
                            }
                            if (drag.pendingEnd !== null) {
                                const endPayload = drag.pendingEnd;
                                drag.pendingEnd = null;
                                postBridgeMessage({
                                    ...endPayload,
                                    sessionId,
                                    type: "sandbox:transfer-end",
                                });
                                return;
                            }
                            if (drag.pendingMove !== null) {
                                flushMove();
                            }
                        },
                        () => {
                            finishOutgoingDrag(drag, makeRejectedResult(true));
                        }
                    );
                };

                drag.onPointerMove = (moveEvent) => {
                    if (drag.settled || !matchesPointer(moveEvent)) {
                        return;
                    }
                    const nextX = Number.isFinite(moveEvent?.clientX) ? moveEvent.clientX : null;
                    const nextY = Number.isFinite(moveEvent?.clientY) ? moveEvent.clientY : null;
                    if (nextX === null || nextY === null) {
                        return;
                    }
                    const ctrlKey = Boolean(moveEvent.ctrlKey);
                    const shiftKey = Boolean(moveEvent.shiftKey);
                    const altKey = Boolean(moveEvent.altKey);
                    if (!drag.activated) {
                        if (Math.hypot(nextX - startX, nextY - startY) < thresholdPx) {
                            return;
                        }
                        activateDrag(nextX, nextY, ctrlKey, shiftKey, altKey);
                        return;
                    }
                    scheduleMove(nextX, nextY, ctrlKey, shiftKey, altKey);
                };

                drag.onPointerUp = (upEvent) => {
                    if (drag.settled || !matchesPointer(upEvent)) {
                        return;
                    }
                    const endX = Number.isFinite(upEvent?.clientX) ? upEvent.clientX : drag.lastX;
                    const endY = Number.isFinite(upEvent?.clientY) ? upEvent.clientY : drag.lastY;
                    const ctrlKey = Boolean(upEvent?.ctrlKey);
                    const shiftKey = Boolean(upEvent?.shiftKey);
                    const altKey = Boolean(upEvent?.altKey);
                    teardownOutgoingListeners(drag);
                    if (!drag.activated) {
                        finishOutgoingDrag(drag, makeRejectedResult(true));
                        return;
                    }
                    armClickSuppression();
                    const endPayload = {
                        altKey,
                        clientX: endX,
                        clientY: endY,
                        ctrlKey,
                        shiftKey,
                    };
                    if (drag.sessionId !== null) {
                        postBridgeMessage({
                            ...endPayload,
                            sessionId: drag.sessionId,
                            type: "sandbox:transfer-end",
                        });
                    } else {
                        drag.pendingEnd = endPayload;
                    }
                };

                drag.onPointerCancel = (cancelEvent) => {
                    if (drag.settled || !matchesPointer(cancelEvent)) {
                        return;
                    }
                    if (drag.activated) {
                        armClickSuppression();
                    }
                    cancelActiveOutgoingDrag(true);
                };

                drag.onBlur = () => {
                    cancelActiveOutgoingDrag(true);
                };

                drag.onKeyDown = (keyEvent) => {
                    if (drag.settled) {
                        return;
                    }
                    if (keyEvent?.key === "Escape") {
                        keyEvent.preventDefault?.();
                        keyEvent.stopPropagation?.();
                        if (drag.activated) {
                            armClickSuppression();
                        }
                        cancelActiveOutgoingDrag(true);
                        return;
                    }
                    if (drag.activated && keyEvent?.key === "Control" && !drag.ctrlKey) {
                        scheduleMove(drag.lastX, drag.lastY, true, drag.shiftKey, drag.altKey);
                    }
                };

                drag.onKeyUp = (keyEvent) => {
                    if (drag.settled || !drag.activated) {
                        return;
                    }
                    if (keyEvent?.key === "Control" && drag.ctrlKey) {
                        scheduleMove(drag.lastX, drag.lastY, false, drag.shiftKey, drag.altKey);
                    }
                };

                documentObject?.addEventListener?.("pointermove", drag.onPointerMove, {
                    passive: true,
                });
                documentObject?.addEventListener?.("pointerup", drag.onPointerUp);
                documentObject?.addEventListener?.("pointercancel", drag.onPointerCancel);
                documentObject?.addEventListener?.("keydown", drag.onKeyDown, true);
                documentObject?.addEventListener?.("keyup", drag.onKeyUp, true);
                windowObject?.addEventListener?.("blur", drag.onBlur);

                if (thresholdPx === 0) {
                    activateDrag(startX, startY, drag.ctrlKey, drag.shiftKey, drag.altKey);
                }
            });
        },
    };
}
