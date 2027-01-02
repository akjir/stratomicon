// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Tile App Shell host broker for cross-window typed drag-and-drop data transfers.
 *
 * Unifies Core plugin windows and sandboxed external `<iframe>` windows under one default-deny
 * negotiation protocol with two-stage metadata/payload privacy, `Ctrl` copy toggling, a single
 * host-rendered ghost pill, Top Bar workspace hover-switching (`1..9`), and deterministic teardown.
 */

import {
    MAX_TRANSFER_ENTRIES,
    SYSTEM_FS_ENTRIES_TRANSFER_TYPE,
    createRejectedTransferResult,
    extractTransferSystemFsEntries,
    hasMatchingTransferType,
    normalizeDropCommitResult,
    normalizeDropEvaluation,
    normalizeTransferDragSpec,
    normalizeTransferTypes,
    resolveRequestedTransferEffect,
} from "../shared/data_transfer.js";
import { createShellIcon } from "../shared/icons.js";
import {
    attachCapturePointerDragListeners,
    collectWorkspacePillTargets,
    createClickSuppressor,
    findWorkspacePillAtPoint,
    readValidElementRect,
    releaseCapturedPointer,
    tryCapturePointer,
} from "../shared/pointer_drag_utils.js";

const CLICK_SUPPRESSION_MS = 250;
const DEFAULT_DROP_COMMIT_TIMEOUT_MS = 15_000;
const DEFAULT_HOVER_PROBE_TIMEOUT_MS = 250;
const DEFAULT_WORKSPACE_HOVER_SWITCH_DELAY_MS = 450;
const GHOST_OFFSET_X_PX = 14;
const GHOST_OFFSET_Y_PX = 12;
const HARD_CANCEL_STORE_REASONS = new Set(["hydrate", "mode", "plugin-unloaded", "reset"]);
const OS_DRAG_ALLOWED_EFFECTS = /** @type {ReadonlyArray<"copy" | "move">} */ (
    Object.freeze(["copy", "move"])
);
const OS_DRAG_OFFER_TYPES = Object.freeze([SYSTEM_FS_ENTRIES_TRANSFER_TYPE]);
const OS_DRAG_SESSION_SPEC = Object.freeze({
    allowedEffects: OS_DRAG_ALLOWED_EFFECTS,
    types: OS_DRAG_OFFER_TYPES,
});

/**
 * Creates the Shell-wide cross-window data transfer broker.
 * @param {{
 *   documentObject: Document,
 *   dropCommitTimeoutMs?: number,
 *   getDragController?: () => { cancel?: () => void } | null,
 *   getExternalFileDrop?: () => { clearHighlight?: () => void } | null,
 *   getStageElement: () => HTMLElement | null,
 *   getTilingStage: () => any,
 *   getVaultEpoch: () => number,
 *   globalObject: StratomiconGlobalObject,
 *   hoverProbeTimeoutMs?: number,
 *   isModalOpen: () => boolean,
 *   onError?: ((topic: string, error: unknown) => void) | null,
 *   workspaceHoverSwitchDelayMs?: number,
 *   workspaceStore: TileWorkspaceStore,
 * }} options Broker dependencies.
 */
export function createShellDataTransferController(options) {
    const {
        documentObject,
        getDragController,
        getExternalFileDrop,
        getStageElement,
        getTilingStage,
        getVaultEpoch,
        globalObject,
        isModalOpen,
        onError = null,
        workspaceStore,
    } = options;

    const reportError = (topic, error) => {
        if (typeof onError !== "function") {
            return;
        }
        try {
            onError(topic, error);
        } catch {
            // Isolate diagnostic reporter failures from transfer stability.
        }
    };

    const hoverProbeTimeoutMs = resolvePositiveNumber(
        options.hoverProbeTimeoutMs,
        DEFAULT_HOVER_PROBE_TIMEOUT_MS
    );
    const dropCommitTimeoutMs = resolvePositiveNumber(
        options.dropCommitTimeoutMs,
        DEFAULT_DROP_COMMIT_TIMEOUT_MS
    );
    const workspaceHoverSwitchDelayMs = resolvePositiveNumber(
        options.workspaceHoverSwitchDelayMs,
        DEFAULT_WORKSPACE_HOVER_SWITCH_DELAY_MS
    );

    /** @type {Map<string, ExternalTransferWindowBridge>} */
    const externalBridgesByWindowId = new Map();
    /** @type {Map<string, ReadonlyArray<string>>} */
    const externalAcceptedTypesByWindowId = new Map();
    /** @type {Record<string, any> | null} */
    let activeSession = null;
    /** @type {Record<string, any> | null} */
    let activeOsSession = null;
    let disposed = false;
    let isSwitchingWorkspace = false;
    let nextSessionId = 1;
    const clickSuppressor = createClickSuppressor(documentObject, CLICK_SUPPRESSION_MS);

    const ghostElement = documentObject.createElement("div");
    ghostElement.className = "tile-drag-ghost tile-transfer-ghost";
    ghostElement.style.left = "0px";
    ghostElement.style.top = "0px";
    ghostElement.hidden = true;

    const ghostTitleElement = documentObject.createElement("span");
    ghostTitleElement.className = "tile-drag-ghost-title";
    const ghostCountElement = documentObject.createElement("span");
    ghostCountElement.className = "tile-drag-ghost-count";
    ghostCountElement.hidden = true;
    const ghostBadgeElement = documentObject.createElement("span");
    ghostBadgeElement.className = "tile-drag-ghost-badge";
    ghostBadgeElement.hidden = true;
    /** @type {SVGElement | null} */
    let ghostIconElement = null;
    let lastGhostIcon = "";
    let lastGhostTitle = "";
    let lastGhostCount = "";
    let lastGhostBadge = "";
    let lastGhostState = "";
    ghostElement.append(ghostTitleElement, ghostCountElement, ghostBadgeElement);
    documentObject.body?.appendChild(ghostElement);

    const armClickSuppression = () => {
        if (!disposed) {
            clickSuppressor.arm();
        }
    };

    const prepareGhost = (preview) => {
        const nextIcon = preview.icon ?? "";
        if (nextIcon !== lastGhostIcon) {
            if (nextIcon.length > 0) {
                ghostIconElement = createShellIcon(documentObject, nextIcon, "ui-icon-xs");
                ghostElement.replaceChildren(
                    ghostIconElement,
                    ghostTitleElement,
                    ghostCountElement,
                    ghostBadgeElement
                );
            } else {
                ghostIconElement = null;
                ghostElement.replaceChildren(
                    ghostTitleElement,
                    ghostCountElement,
                    ghostBadgeElement
                );
            }
            lastGhostIcon = nextIcon;
        }
        if (preview.label !== lastGhostTitle) {
            ghostTitleElement.textContent = preview.label;
            lastGhostTitle = preview.label;
        }
        const countLabel =
            typeof preview.count === "number" && preview.count > 1 ? String(preview.count) : "";
        if (countLabel !== lastGhostCount) {
            ghostCountElement.textContent = countLabel;
            ghostCountElement.hidden = countLabel.length === 0;
            lastGhostCount = countLabel;
        }
    };

    const updateGhostVisuals = (hostX, hostY, badgeText, transferState) => {
        if (badgeText !== lastGhostBadge) {
            ghostBadgeElement.textContent = badgeText;
            ghostBadgeElement.hidden = badgeText.length === 0;
            lastGhostBadge = badgeText;
        }
        if (transferState !== lastGhostState) {
            if (transferState.length > 0) {
                ghostElement.dataset.transferState = transferState;
            } else {
                delete ghostElement.dataset.transferState;
            }
            lastGhostState = transferState;
        }
        ghostElement.style.transform = `translate3d(${Math.round(hostX + GHOST_OFFSET_X_PX)}px, ${Math.round(hostY + GHOST_OFFSET_Y_PX)}px, 0)`;
        if (ghostElement.hidden) {
            ghostElement.hidden = false;
        }
    };

    const readCachedStageRect = (session) => {
        if (session.cachedStageRect === null) {
            const stageElement = getStageElement();
            session.cachedStageRect =
                stageElement && typeof stageElement.getBoundingClientRect === "function"
                    ? stageElement.getBoundingClientRect()
                    : null;
        }
        return session.cachedStageRect;
    };

    const clearWorkspacePillHover = (session) => {
        if (session.workspaceSwitchTimer !== null) {
            clearTimeout(session.workspaceSwitchTimer);
            session.workspaceSwitchTimer = null;
        }
        session.pendingWorkspaceId = null;
        if (session.hoveredWorkspacePill !== null) {
            session.hoveredWorkspacePill.classList.remove("is-drop-hover");
            session.hoveredWorkspacePill = null;
        }
    };

    const leaveCurrentTarget = (session) => {
        const previousWindowId = session.hoveredWindowId;
        if (previousWindowId === null) {
            return;
        }
        session.hoveredWindowId = null;
        session.lastEvaluation = null;
        session.lastAcceptedCoreTarget = null;
        session.pendingExternalOver = null;

        const targetShell = getTilingStage()?.getWindowShell?.(previousWindowId) ?? null;
        targetShell?.setTransferDropState?.(null);
        targetShell?.root?.classList?.remove("is-external-drag-over");

        const externalBridge = externalBridgesByWindowId.get(previousWindowId) ?? null;
        if (externalBridge !== null) {
            externalBridge.notifyLeave(session.sessionId);
            return;
        }
        for (const target of [...session.hoveredCoreTargets]) {
            if (typeof target.onDragLeave === "function") {
                try {
                    target.onDragLeave();
                } catch (error) {
                    reportError(`data_transfer.drag_leave:${previousWindowId}`, error);
                }
            }
        }
        session.hoveredCoreTargets.clear();
    };

    const releaseSourceChromeAndListeners = (session) => {
        if (session.chromeReleased) {
            return;
        }
        session.chromeReleased = true;
        clearWorkspacePillHover(session);
        if (session.rafId !== null && typeof globalObject.cancelAnimationFrame === "function") {
            globalObject.cancelAnimationFrame(session.rafId);
            session.rafId = null;
        }
        session.pendingMove = null;
        ghostElement.hidden = true;
        documentObject.body?.classList?.remove("tile-is-transfer-dragging");
        if (session.sourceIframeElement) {
            session.sourceIframeElement.removeAttribute?.("data-transfer-drag-source");
            session.sourceIframeElement = null;
        }
        const sourceShell = getTilingStage()?.getWindowShell?.(session.sourceWindowId) ?? null;
        sourceShell?.setDragSourceKeepAlive?.(false);
        releaseCapturedPointer(session.captureElement, session.pointerId);
        session.captureElement = null;

        if (typeof session.detachListeners === "function") {
            const detach = session.detachListeners;
            session.detachListeners = null;
            detach();
        }
    };

    const settleSession = (session, result) => {
        if (session.settled) {
            return;
        }
        session.settled = true;
        releaseSourceChromeAndListeners(session);
        leaveCurrentTarget(session);
        if (activeSession === session) {
            activeSession = null;
        }
        const frozenResult = Object.freeze({
            accepted: Boolean(result?.accepted),
            cancelled: Boolean(result?.cancelled),
            effect:
                result?.effect === "move" || result?.effect === "copy" ? result.effect : "none",
            targetWindowId:
                typeof result?.targetWindowId === "string" && result.targetWindowId.length > 0
                    ? result.targetWindowId
                    : null,
        });
        if (session.sourceKind === "external") {
            const bridge = externalBridgesByWindowId.get(session.sourceWindowId) ?? null;
            bridge?.notifyComplete(session.sessionId, frozenResult);
        } else if (typeof session.resolve === "function") {
            session.resolve(frozenResult);
        }
    };

    const clearExternalOsDrag = () => {
        if (activeOsSession === null) {
            return;
        }
        const osSession = activeOsSession;
        activeOsSession = null;
        osSession.settled = true;
        osSession.probeSequence += 1;
        osSession.pendingExternalOver = null;
        leaveCurrentTarget(osSession);
    };

    const createOsSessionRecord = (itemCount) => ({
        cachedStageRect: null,
        cachedWindowRects: /** @type {Map<string, DOMRect | null>} */ (new Map()),
        committing: false,
        externalOverInFlight: false,
        hoveredCoreTargets: new Set(),
        hoveredWindowId: null,
        itemCount: Math.max(1, Math.min(MAX_TRANSFER_ENTRIES, itemCount)),
        lastAcceptedCoreTarget: null,
        lastEvaluation: null,
        lastHostX: 0,
        lastHostY: 0,
        pendingExternalOver: null,
        probeSequence: 0,
        sessionId: nextSessionId++,
        settled: false,
        sourceOrigin: /** @type {"os"} */ ("os"),
        sourcePluginId: "os",
        sourceWindowId: "os",
        spec: OS_DRAG_SESSION_SPEC,
        vaultEpoch: getVaultEpoch(),
    });

    const buildOsHoverOffer = (osSession, targetWindowId, targetShell, hostX, hostY) => {
        const externalBridge = externalBridgesByWindowId.get(targetWindowId) ?? null;
        let clientX = hostX;
        let clientY = hostY;
        let localX = hostX;
        let localY = hostY;
        const targetRect = readCachedTargetWindowRect(
            osSession,
            targetWindowId,
            targetShell,
            externalBridge
        );
        if (externalBridge !== null) {
            if (targetRect !== null) {
                localX = hostX - targetRect.left;
                localY = hostY - targetRect.top;
            }
            clientX = localX;
            clientY = localY;
        } else if (targetRect !== null) {
            localX = hostX - targetRect.left;
            localY = hostY - targetRect.top;
        }
        return Object.freeze({
            allowedEffects: OS_DRAG_ALLOWED_EFFECTS,
            clientX,
            clientY,
            hints: Object.freeze({
                itemCount: osSession.itemCount,
                sourceOrigin: "os",
            }),
            isSamePlugin: false,
            isSameWindow: false,
            itemCount: osSession.itemCount,
            localX,
            localY,
            requestedEffect: /** @type {"copy"} */ ("copy"),
            sessionId: osSession.sessionId,
            sourceOrigin: /** @type {"os"} */ ("os"),
            sourcePluginId: "os",
            sourceWindowId: "os",
            types: OS_DRAG_OFFER_TYPES,
        });
    };

    const applyOsEvaluationVisuals = (osSession, targetShell, evaluation) => {
        osSession.lastEvaluation = evaluation;
        if (evaluation.accepted) {
            targetShell?.root?.classList?.remove("is-external-drag-over");
            targetShell?.setTransferDropState?.("valid");
            return;
        }
        if (targetShell?.hasExternalFileDropHandlers?.()) {
            targetShell?.setTransferDropState?.(null);
            targetShell?.root?.classList?.add("is-external-drag-over");
            return;
        }
        targetShell?.root?.classList?.remove("is-external-drag-over");
        targetShell?.setTransferDropState?.("rejected");
    };

    const evaluateOsTargetWindow = (osSession, targetWindowId, hostX, hostY) => {
        const targetShell = getTilingStage()?.getWindowShell?.(targetWindowId) ?? null;
        if (!targetShell) {
            return {
                evaluation: Object.freeze({
                    accepted: false,
                    effect: /** @type {"none"} */ ("none"),
                    label: null,
                }),
                matchedTarget: null,
                offer: null,
            };
        }
        const acceptedTypes = resolveTargetAcceptedTypes(targetWindowId, targetShell);
        if (!hasMatchingTransferType(acceptedTypes, OS_DRAG_OFFER_TYPES)) {
            return {
                evaluation: Object.freeze({
                    accepted: false,
                    effect: /** @type {"none"} */ ("none"),
                    label: null,
                }),
                matchedTarget: null,
                offer: null,
            };
        }
        const offer = buildOsHoverOffer(osSession, targetWindowId, targetShell, hostX, hostY);
        const externalBridge = externalBridgesByWindowId.get(targetWindowId) ?? null;
        if (externalBridge !== null) {
            return externalBridge
                .requestOver(osSession.sessionId, offer, hoverProbeTimeoutMs)
                .then((rawResult) => ({
                    evaluation: normalizeDropEvaluation(rawResult, OS_DRAG_ALLOWED_EFFECTS, "copy"),
                    matchedTarget: null,
                    offer,
                }));
        }
        const coreResult = probeCoreTarget(osSession, targetShell, offer);
        if (isThenable(coreResult)) {
            return Promise.resolve(coreResult).then((resolved) => ({ ...resolved, offer }));
        }
        return { ...coreResult, offer };
    };

    const scheduleOsExternalHoverProbe = (osSession, targetWindowId, targetShell, hostX, hostY) => {
        if (osSession.externalOverInFlight) {
            osSession.pendingExternalOver = { hostX, hostY, targetWindowId };
            return;
        }
        const seq = osSession.probeSequence + 1;
        osSession.probeSequence = seq;
        osSession.externalOverInFlight = true;
        void evaluateOsTargetWindow(osSession, targetWindowId, hostX, hostY)
            .then(({ evaluation }) => {
                osSession.externalOverInFlight = false;
                if (
                    activeOsSession === osSession &&
                    !osSession.committing &&
                    !osSession.settled &&
                    osSession.hoveredWindowId === targetWindowId &&
                    osSession.probeSequence === seq
                ) {
                    applyOsEvaluationVisuals(osSession, targetShell, evaluation);
                }
                const nextPending = osSession.pendingExternalOver;
                osSession.pendingExternalOver = null;
                if (
                    nextPending !== null &&
                    activeOsSession === osSession &&
                    !osSession.committing &&
                    !osSession.settled &&
                    osSession.hoveredWindowId === nextPending.targetWindowId
                ) {
                    const nextShell =
                        getTilingStage()?.getWindowShell?.(nextPending.targetWindowId) ?? null;
                    if (nextShell) {
                        scheduleOsExternalHoverProbe(
                            osSession,
                            nextPending.targetWindowId,
                            nextShell,
                            nextPending.hostX,
                            nextPending.hostY
                        );
                    }
                }
            })
            .catch((error) => {
                osSession.externalOverInFlight = false;
                reportError(`data_transfer.os_external_over:${targetWindowId}`, error);
            });
    };

    const commitExternalOsDrop = async (
        osSession,
        targetWindowId,
        hostX,
        hostY,
        paths,
        callbacks
    ) => {
        if (osSession.committing || osSession.settled) {
            return;
        }
        osSession.committing = true;
        osSession.probeSequence += 1;
        osSession.pendingExternalOver = null;
        let handled = false;
        try {
            if (
                disposed ||
                isModalOpen() ||
                getVaultEpoch() !== osSession.vaultEpoch ||
                (activeSession !== null && activeSession.activated)
            ) {
                return;
            }
            const evaluated = evaluateOsTargetWindow(osSession, targetWindowId, hostX, hostY);
            const { evaluation, matchedTarget, offer } = isThenable(evaluated)
                ? await evaluated
                : evaluated;
            if (
                disposed ||
                osSession.settled ||
                isModalOpen() ||
                getVaultEpoch() !== osSession.vaultEpoch ||
                !evaluation.accepted ||
                offer === null
            ) {
                return;
            }
            const normalizedEntries = extractTransferSystemFsEntries({
                paths: paths.slice(0, MAX_TRANSFER_ENTRIES),
            });
            if (normalizedEntries.length === 0) {
                return;
            }
            const systemFsPayload = Object.freeze({ entries: normalizedEntries });
            const transfer = Object.freeze({
                ...offer,
                dataByType: Object.freeze({
                    [SYSTEM_FS_ENTRIES_TRANSFER_TYPE]: systemFsPayload,
                }),
                effect: evaluation.effect,
                itemCount: normalizedEntries.length,
                payload: systemFsPayload,
            });
            const targetShell = getTilingStage()?.getWindowShell?.(targetWindowId) ?? null;
            targetShell?.setTransferDropState?.(null);
            targetShell?.root?.classList?.remove("is-external-drag-over");

            /** @type {unknown} */
            let rawCommitResult = null;
            const externalBridge = externalBridgesByWindowId.get(targetWindowId) ?? null;
            if (externalBridge !== null) {
                rawCommitResult = await externalBridge.requestDrop(
                    osSession.sessionId,
                    transfer,
                    dropCommitTimeoutMs
                );
            } else if (matchedTarget !== null && typeof matchedTarget.onDrop === "function") {
                try {
                    const pendingDrop = matchedTarget.onDrop(transfer);
                    rawCommitResult = isThenable(pendingDrop)
                        ? await raceWithTimeout(pendingDrop, dropCommitTimeoutMs, {
                              accepted: false,
                              effect: "none",
                          })
                        : pendingDrop;
                } catch (error) {
                    reportError(`data_transfer.os_drop:${targetWindowId}`, error);
                    rawCommitResult = { accepted: false, effect: "none" };
                }
            }
            if (disposed || osSession.settled) {
                return;
            }
            const normalizedCommit = normalizeDropCommitResult(
                rawCommitResult,
                OS_DRAG_ALLOWED_EFFECTS,
                evaluation.effect
            );
            handled = normalizedCommit.accepted;
        } catch (error) {
            reportError(`data_transfer.os_commit:${targetWindowId}`, error);
        } finally {
            const canDeliverFallback =
                !handled &&
                !disposed &&
                !isModalOpen() &&
                getVaultEpoch() === osSession.vaultEpoch &&
                !(activeSession !== null && activeSession.activated);
            if (activeOsSession === osSession) {
                clearExternalOsDrag();
            } else if (!osSession.settled) {
                osSession.settled = true;
                leaveCurrentTarget(osSession);
            }
            if (handled) {
                callbacks?.onHandled?.();
            } else if (canDeliverFallback) {
                callbacks?.onFallback?.();
            }
        }
    };

    const cancelActiveSession = () => {
        clearExternalOsDrag();
        if (activeSession === null) {
            return;
        }
        const session = activeSession;
        const wasActivated = session.activated;
        settleSession(session, createRejectedTransferResult({ cancelled: true }));
        if (wasActivated && session.sourceKind === "core") {
            armClickSuppression();
        }
    };

    const resolveTargetAcceptedTypes = (windowId, targetShell) => {
        if (externalBridgesByWindowId.has(windowId)) {
            return externalAcceptedTypesByWindowId.get(windowId) ?? Object.freeze([]);
        }
        return targetShell?.getAcceptedDropTypes?.() ?? Object.freeze([]);
    };

    const readCachedTargetWindowRect = (session, targetWindowId, targetShell, externalBridge) => {
        if (session.cachedWindowRects.has(targetWindowId)) {
            return session.cachedWindowRects.get(targetWindowId) ?? null;
        }
        const rawRect =
            externalBridge !== null
                ? readValidElementRect(externalBridge.getIframeElement())
                : (targetShell?.getBodyClientRect?.() ?? null);
        const validRect =
            rawRect !== null && Number.isFinite(rawRect.left) && Number.isFinite(rawRect.top)
                ? rawRect
                : null;
        session.cachedWindowRects.set(targetWindowId, validRect);
        return validRect;
    };

    const ensureFreshSourceIframeOffset = (session) => {
        if (
            !session.sourceIframeOffsetDirty ||
            session.sourceKind !== "external" ||
            !session.sourceIframeElement
        ) {
            return;
        }
        session.sourceIframeOffsetDirty = false;
        const iframeRect = readValidElementRect(session.sourceIframeElement);
        if (iframeRect !== null) {
            session.sourceIframeOffsetLeft = iframeRect.left;
            session.sourceIframeOffsetTop = iframeRect.top;
        }
    };

    const buildHoverOffer = (session, targetWindowId, targetShell, hostX, hostY, requestedEffect) => {
        const targetRecord = workspaceStore.getWindow(targetWindowId);
        const targetPluginId = targetRecord?.pluginId ?? "";
        const isSameWindow = targetWindowId === session.sourceWindowId;
        const isSamePlugin = targetPluginId.length > 0 && targetPluginId === session.sourcePluginId;
        const externalBridge = externalBridgesByWindowId.get(targetWindowId) ?? null;

        let clientX = hostX;
        let clientY = hostY;
        let localX = hostX;
        let localY = hostY;
        const targetRect = readCachedTargetWindowRect(
            session,
            targetWindowId,
            targetShell,
            externalBridge
        );
        if (externalBridge !== null) {
            if (targetRect !== null) {
                localX = hostX - targetRect.left;
                localY = hostY - targetRect.top;
            }
            clientX = localX;
            clientY = localY;
        } else if (targetRect !== null) {
            localX = hostX - targetRect.left;
            localY = hostY - targetRect.top;
        }

        const offerRecord = {
            allowedEffects: session.spec.allowedEffects,
            clientX,
            clientY,
            hints: session.spec.hints,
            isSamePlugin,
            isSameWindow,
            itemCount: session.spec.itemCount,
            localX,
            localY,
            requestedEffect,
            ...(isSamePlugin && session.spec.samePluginMeta !== null
                ? { samePluginMeta: session.spec.samePluginMeta }
                : {}),
            sessionId: session.sessionId,
            sourceOrigin: /** @type {"internal"} */ ("internal"),
            sourcePluginId: session.sourcePluginId,
            sourceWindowId: session.sourceWindowId,
            types: session.spec.types,
        };
        return Object.freeze(offerRecord);
    };

    const applyEvaluationVisuals = (session, targetShell, evaluation, hostX, hostY) => {
        session.lastEvaluation = evaluation;
        targetShell?.setTransferDropState?.(evaluation.accepted ? "valid" : "rejected");
        if (evaluation.accepted) {
            const badgeText =
                evaluation.label ?? (evaluation.effect === "copy" ? "Copy" : "Move");
            updateGhostVisuals(
                hostX,
                hostY,
                badgeText,
                evaluation.effect === "copy" ? "copy" : "valid"
            );
            return;
        }
        updateGhostVisuals(hostX, hostY, "Cannot drop here", "rejected");
    };

    const probeCoreTarget = (session, targetShell, offer) => {
        const dropTargets = targetShell?.getDropTargets?.() ?? [];
        const matching = dropTargets.filter((entry) =>
            hasMatchingTransferType(entry.accepts, session.spec.types)
        );
        const activeSet = new Set(matching);
        for (const previous of [...session.hoveredCoreTargets]) {
            if (!activeSet.has(previous)) {
                session.hoveredCoreTargets.delete(previous);
                if (typeof previous.onDragLeave === "function") {
                    try {
                        previous.onDragLeave();
                    } catch (error) {
                        reportError(
                            `data_transfer.drag_leave:${session.hoveredWindowId ?? ""}`,
                            error
                        );
                    }
                }
            }
        }
        const runFromIndex = (startIndex) => {
            for (let index = startIndex; index < matching.length; index += 1) {
                const target = matching[index];
                session.hoveredCoreTargets.add(target);
                let rawResult;
                try {
                    rawResult = target.onDragOver(offer);
                } catch (error) {
                    reportError(
                        `data_transfer.drag_over:${session.hoveredWindowId ?? ""}`,
                        error
                    );
                    continue;
                }
                if (isThenable(rawResult)) {
                    return raceWithTimeout(rawResult, hoverProbeTimeoutMs, false).then((resolved) => {
                        const evaluation = normalizeDropEvaluation(
                            resolved,
                            session.spec.allowedEffects,
                            offer.requestedEffect
                        );
                        if (evaluation.accepted) {
                            return { evaluation, matchedTarget: target };
                        }
                        return runFromIndex(index + 1);
                    });
                }
                const evaluation = normalizeDropEvaluation(
                    rawResult,
                    session.spec.allowedEffects,
                    offer.requestedEffect
                );
                if (evaluation.accepted) {
                    return { evaluation, matchedTarget: target };
                }
            }
            return {
                evaluation: Object.freeze({
                    accepted: false,
                    effect: /** @type {"none"} */ ("none"),
                    label: null,
                }),
                matchedTarget: null,
            };
        };
        return runFromIndex(0);
    };

    const evaluateTargetWindow = (session, targetWindowId, hostX, hostY, requestedEffect) => {
        const targetShell = getTilingStage()?.getWindowShell?.(targetWindowId) ?? null;
        if (!targetShell) {
            return {
                evaluation: Object.freeze({ accepted: false, effect: /** @type {"none"} */ ("none"), label: null }),
                matchedTarget: null,
                offer: null,
            };
        }
        const acceptedTypes = resolveTargetAcceptedTypes(targetWindowId, targetShell);
        if (!hasMatchingTransferType(acceptedTypes, session.spec.types)) {
            return {
                evaluation: Object.freeze({ accepted: false, effect: /** @type {"none"} */ ("none"), label: null }),
                matchedTarget: null,
                offer: null,
            };
        }
        const offer = buildHoverOffer(
            session,
            targetWindowId,
            targetShell,
            hostX,
            hostY,
            requestedEffect
        );
        const externalBridge = externalBridgesByWindowId.get(targetWindowId) ?? null;
        if (externalBridge !== null) {
            return externalBridge
                .requestOver(session.sessionId, offer, hoverProbeTimeoutMs)
                .then((rawResult) => ({
                    evaluation: normalizeDropEvaluation(
                        rawResult,
                        session.spec.allowedEffects,
                        requestedEffect
                    ),
                    matchedTarget: null,
                    offer,
                }));
        }
        const coreResult = probeCoreTarget(session, targetShell, offer);
        if (isThenable(coreResult)) {
            return Promise.resolve(coreResult).then((resolved) => ({ ...resolved, offer }));
        }
        return { ...coreResult, offer };
    };

    const scheduleExternalHoverProbe = (session, targetWindowId, targetShell, hostX, hostY, requestedEffect) => {
        if (session.externalOverInFlight) {
            session.pendingExternalOver = { hostX, hostY, requestedEffect, targetWindowId };
            return;
        }
        const seq = session.probeSequence + 1;
        session.probeSequence = seq;
        session.externalOverInFlight = true;
        void evaluateTargetWindow(session, targetWindowId, hostX, hostY, requestedEffect)
            .then(({ evaluation }) => {
                session.externalOverInFlight = false;
                if (
                    activeSession === session &&
                    !session.committing &&
                    !session.settled &&
                    session.hoveredWindowId === targetWindowId &&
                    session.probeSequence === seq
                ) {
                    applyEvaluationVisuals(
                        session,
                        targetShell,
                        evaluation,
                        session.lastHostX,
                        session.lastHostY
                    );
                }
                const nextPending = session.pendingExternalOver;
                session.pendingExternalOver = null;
                if (
                    nextPending !== null &&
                    activeSession === session &&
                    !session.committing &&
                    !session.settled &&
                    session.hoveredWindowId === nextPending.targetWindowId
                ) {
                    const nextShell =
                        getTilingStage()?.getWindowShell?.(nextPending.targetWindowId) ?? null;
                    if (nextShell) {
                        scheduleExternalHoverProbe(
                            session,
                            nextPending.targetWindowId,
                            nextShell,
                            nextPending.hostX,
                            nextPending.hostY,
                            nextPending.requestedEffect
                        );
                    }
                }
            })
            .catch((error) => {
                session.externalOverInFlight = false;
                reportError(`data_transfer.external_over:${targetWindowId}`, error);
            });
    };

    const evaluatePointerPosition = (session, hostX, hostY, ctrlKey) => {
        if (activeSession !== session || session.committing || session.settled) {
            return;
        }
        if (isModalOpen() || getVaultEpoch() !== session.vaultEpoch) {
            cancelActiveSession();
            return;
        }
        session.lastHostX = hostX;
        session.lastHostY = hostY;
        session.lastCtrlKey = Boolean(ctrlKey);
        const requestedEffect = resolveRequestedTransferEffect(
            session.spec.allowedEffects,
            session.lastCtrlKey
        );

        const pillTarget = findWorkspacePillAtPoint(session.workspacePillTargets, hostX, hostY);
        if (pillTarget !== null) {
            leaveCurrentTarget(session);
            if (session.hoveredWorkspacePill !== pillTarget.element) {
                clearWorkspacePillHover(session);
                session.hoveredWorkspacePill = pillTarget.element;
                pillTarget.element.classList.add("is-drop-hover");
            }
            const activeWorkspaceId = workspaceStore.getActiveWorkspaceId();
            if (pillTarget.workspaceId !== activeWorkspaceId) {
                updateGhostVisuals(hostX, hostY, `Switch to WS ${pillTarget.workspaceId}`, "");
                if (session.pendingWorkspaceId !== pillTarget.workspaceId) {
                    if (session.workspaceSwitchTimer !== null) {
                        clearTimeout(session.workspaceSwitchTimer);
                    }
                    session.pendingWorkspaceId = pillTarget.workspaceId;
                    session.workspaceSwitchTimer = setTimeout(() => {
                        session.workspaceSwitchTimer = null;
                        if (
                            activeSession !== session ||
                            session.committing ||
                            session.settled ||
                            session.pendingWorkspaceId !== pillTarget.workspaceId
                        ) {
                            return;
                        }
                        clearWorkspacePillHover(session);
                        isSwitchingWorkspace = true;
                        try {
                            workspaceStore.switchWorkspace(pillTarget.workspaceId);
                        } finally {
                            isSwitchingWorkspace = false;
                        }
                        session.cachedStageRect = null;
                        session.cachedWindowRects.clear();
                        session.sourceIframeOffsetDirty = true;
                        session.workspacePillTargets = collectWorkspacePillTargets(documentObject, {
                            requirePositiveRect: true,
                        });
                        evaluatePointerPosition(
                            session,
                            session.lastHostX,
                            session.lastHostY,
                            session.lastCtrlKey
                        );
                    }, workspaceHoverSwitchDelayMs);
                    /** @type {any} */ (session.workspaceSwitchTimer)?.unref?.();
                }
            } else {
                updateGhostVisuals(hostX, hostY, `WS ${pillTarget.workspaceId}`, "");
            }
            return;
        }
        clearWorkspacePillHover(session);

        const targetWindowId =
            getTilingStage()?.resolveWindowAtPoint?.(
                hostX,
                hostY,
                () => readCachedStageRect(session),
                { fallbackToFocused: false }
            ) ?? null;

        if (targetWindowId !== session.hoveredWindowId) {
            leaveCurrentTarget(session);
            session.hoveredWindowId = targetWindowId;
        }
        if (targetWindowId === null) {
            updateGhostVisuals(hostX, hostY, "", "");
            return;
        }
        const targetShell = getTilingStage()?.getWindowShell?.(targetWindowId) ?? null;
        if (!targetShell) {
            updateGhostVisuals(hostX, hostY, "Cannot drop here", "rejected");
            return;
        }
        const acceptedTypes = resolveTargetAcceptedTypes(targetWindowId, targetShell);
        if (!hasMatchingTransferType(acceptedTypes, session.spec.types)) {
            applyEvaluationVisuals(
                session,
                targetShell,
                Object.freeze({ accepted: false, effect: /** @type {"none"} */ ("none"), label: null }),
                hostX,
                hostY
            );
            return;
        }

        if (externalBridgesByWindowId.has(targetWindowId)) {
            updateGhostVisuals(
                hostX,
                hostY,
                session.lastEvaluation?.accepted
                    ? (session.lastEvaluation.label ??
                          (session.lastEvaluation.effect === "copy" ? "Copy" : "Move"))
                    : "",
                session.lastEvaluation?.accepted
                    ? session.lastEvaluation.effect === "copy"
                        ? "copy"
                        : "valid"
                    : ""
            );
            scheduleExternalHoverProbe(
                session,
                targetWindowId,
                targetShell,
                hostX,
                hostY,
                requestedEffect
            );
            return;
        }

        const seq = session.probeSequence + 1;
        session.probeSequence = seq;
        const applyCoreProbe = ({ evaluation, matchedTarget }) => {
            if (
                activeSession !== session ||
                session.committing ||
                session.settled ||
                session.hoveredWindowId !== targetWindowId ||
                session.probeSequence !== seq
            ) {
                return;
            }
            session.lastAcceptedCoreTarget = matchedTarget;
            applyEvaluationVisuals(
                session,
                targetShell,
                evaluation,
                session.lastHostX,
                session.lastHostY
            );
        };
        const probed = evaluateTargetWindow(session, targetWindowId, hostX, hostY, requestedEffect);
        if (isThenable(probed)) {
            void Promise.resolve(probed).then(applyCoreProbe);
            return;
        }
        applyCoreProbe(probed);
    };

    const commitDrop = async (session, hostX, hostY, ctrlKey) => {
        if (activeSession !== session || session.committing || session.settled) {
            return;
        }
        session.committing = true;
        session.probeSequence += 1;
        session.pendingExternalOver = null;
        session.lastHostX = hostX;
        session.lastHostY = hostY;
        session.lastCtrlKey = Boolean(ctrlKey);
        try {
            const requestedEffect = resolveRequestedTransferEffect(
                session.spec.allowedEffects,
                session.lastCtrlKey
            );

            const targetWindowId =
                !isModalOpen() && getVaultEpoch() === session.vaultEpoch
                    ? (getTilingStage()?.resolveWindowAtPoint?.(
                          hostX,
                          hostY,
                          () => readCachedStageRect(session),
                          { fallbackToFocused: false }
                      ) ?? null)
                    : null;

            if (targetWindowId !== session.hoveredWindowId) {
                leaveCurrentTarget(session);
                session.hoveredWindowId = targetWindowId;
            }

            releaseSourceChromeAndListeners(session);
            if (session.sourceKind === "core") {
                armClickSuppression();
            }

            if (targetWindowId === null) {
                settleSession(session, createRejectedTransferResult({ cancelled: false }));
                return;
            }

            const evaluated = evaluateTargetWindow(
                session,
                targetWindowId,
                hostX,
                hostY,
                requestedEffect
            );
            const { evaluation, matchedTarget, offer } = isThenable(evaluated)
                ? await evaluated
                : evaluated;
            if (
                disposed ||
                session.settled ||
                isModalOpen() ||
                getVaultEpoch() !== session.vaultEpoch ||
                !evaluation.accepted ||
                offer === null
            ) {
                settleSession(session, createRejectedTransferResult({ cancelled: false }));
                return;
            }

            const transfer = Object.freeze({
                ...offer,
                dataByType: session.spec.dataByType,
                effect: evaluation.effect,
                payload: session.spec.payload,
            });
            const targetShell = getTilingStage()?.getWindowShell?.(targetWindowId) ?? null;
            targetShell?.setTransferDropState?.(null);

            /** @type {unknown} */
            let rawCommitResult = null;
            const externalBridge = externalBridgesByWindowId.get(targetWindowId) ?? null;
            if (externalBridge !== null) {
                rawCommitResult = await externalBridge.requestDrop(
                    session.sessionId,
                    transfer,
                    dropCommitTimeoutMs
                );
            } else if (matchedTarget !== null && typeof matchedTarget.onDrop === "function") {
                try {
                    const pendingDrop = matchedTarget.onDrop(transfer);
                    rawCommitResult = isThenable(pendingDrop)
                        ? await raceWithTimeout(pendingDrop, dropCommitTimeoutMs, {
                              accepted: false,
                              effect: "none",
                          })
                        : pendingDrop;
                } catch (error) {
                    reportError(`data_transfer.drop:${targetWindowId}`, error);
                    rawCommitResult = { accepted: false, effect: "none" };
                }
            }
            if (disposed || session.settled) {
                return;
            }
            const normalizedCommit = normalizeDropCommitResult(
                rawCommitResult,
                session.spec.allowedEffects,
                evaluation.effect
            );
            if (normalizedCommit.accepted) {
                settleSession(
                    session,
                    Object.freeze({
                        accepted: true,
                        cancelled: false,
                        effect: normalizedCommit.effect,
                        targetWindowId,
                    })
                );
                return;
            }
            settleSession(
                session,
                createRejectedTransferResult({ cancelled: false, targetWindowId: null })
            );
        } catch (error) {
            reportError(`data_transfer.commit:${session.sourceWindowId}`, error);
        } finally {
            if (!session.settled) {
                settleSession(session, createRejectedTransferResult({ cancelled: false }));
            }
        }
    };

    const schedulePointerMove = (session, hostX, hostY, ctrlKey) => {
        session.pendingMove = { ctrlKey, hostX, hostY };
        if (typeof globalObject.requestAnimationFrame === "function") {
            if (session.rafId === null) {
                session.rafId = globalObject.requestAnimationFrame(() => {
                    session.rafId = null;
                    if (
                        activeSession !== session ||
                        session.committing ||
                        session.settled ||
                        session.pendingMove === null
                    ) {
                        return;
                    }
                    const nextMove = session.pendingMove;
                    session.pendingMove = null;
                    evaluatePointerPosition(
                        session,
                        nextMove.hostX,
                        nextMove.hostY,
                        nextMove.ctrlKey
                    );
                });
            }
            return;
        }
        const nextMove = session.pendingMove;
        session.pendingMove = null;
        evaluatePointerPosition(session, nextMove.hostX, nextMove.hostY, nextMove.ctrlKey);
    };

    const activateCoreSession = (session, hostX, hostY, ctrlKey) => {
        session.activated = true;
        clearExternalOsDrag();
        getDragController?.()?.cancel?.();
        getExternalFileDrop?.()?.clearHighlight?.();
        session.captureElement = tryCapturePointer(session.captureCandidate, session.pointerId);
        const sourceShell = getTilingStage()?.getWindowShell?.(session.sourceWindowId) ?? null;
        sourceShell?.setDragSourceKeepAlive?.(true);
        documentObject.body?.classList?.add("tile-is-transfer-dragging");
        session.cachedStageRect = null;
        session.cachedWindowRects.clear();
        session.workspacePillTargets = collectWorkspacePillTargets(documentObject, {
            requirePositiveRect: true,
        });
        prepareGhost(session.spec.preview);
        evaluatePointerPosition(session, hostX, hostY, ctrlKey);
    };

    const handleHostPointerMove = (event) => {
        const session = activeSession;
        if (!session || session.sourceKind !== "core" || session.committing || session.settled) {
            return;
        }
        if (
            session.pointerId !== null &&
            Number.isFinite(event?.pointerId) &&
            event.pointerId !== session.pointerId
        ) {
            return;
        }
        const hostX = Number.isFinite(event?.clientX) ? event.clientX : null;
        const hostY = Number.isFinite(event?.clientY) ? event.clientY : null;
        if (hostX === null || hostY === null) {
            return;
        }
        const ctrlKey = Boolean(event.ctrlKey);
        if (!session.activated) {
            if (Math.hypot(hostX - session.startX, hostY - session.startY) < session.spec.thresholdPx) {
                return;
            }
            activateCoreSession(session, hostX, hostY, ctrlKey);
            return;
        }
        schedulePointerMove(session, hostX, hostY, ctrlKey);
    };

    const handleHostPointerUp = (event) => {
        const session = activeSession;
        if (!session || session.sourceKind !== "core" || session.committing || session.settled) {
            return;
        }
        if (
            session.pointerId !== null &&
            Number.isFinite(event?.pointerId) &&
            event.pointerId !== session.pointerId
        ) {
            return;
        }
        if (!session.activated) {
            settleSession(session, createRejectedTransferResult({ cancelled: true }));
            return;
        }
        const hostX = Number.isFinite(event?.clientX) ? event.clientX : session.lastHostX;
        const hostY = Number.isFinite(event?.clientY) ? event.clientY : session.lastHostY;
        void commitDrop(session, hostX, hostY, Boolean(event?.ctrlKey));
    };

    const handleHostPointerCancel = (event) => {
        const session = activeSession;
        if (!session || session.sourceKind !== "core") {
            return;
        }
        if (
            session.pointerId !== null &&
            Number.isFinite(event?.pointerId) &&
            event.pointerId !== session.pointerId
        ) {
            return;
        }
        cancelActiveSession();
    };

    const handleHostKeyDown = (event) => {
        const session = activeSession;
        if (!session || session.committing || session.settled) {
            return;
        }
        if (event?.key === "Escape") {
            event.preventDefault?.();
            event.stopPropagation?.();
            event.stopImmediatePropagation?.();
            cancelActiveSession();
            return;
        }
        if (session.activated && event?.key === "Control" && !session.lastCtrlKey) {
            evaluatePointerPosition(session, session.lastHostX, session.lastHostY, true);
        }
    };

    const handleHostKeyUp = (event) => {
        const session = activeSession;
        if (!session || !session.activated || session.committing || session.settled) {
            return;
        }
        if (event?.key === "Control" && session.lastCtrlKey) {
            evaluatePointerPosition(session, session.lastHostX, session.lastHostY, false);
        }
    };

    const handleHostWindowBlur = () => {
        if (activeSession !== null) {
            cancelActiveSession();
        }
    };

    const createSessionRecord = (sourceKind, sourceWindowId, sourcePluginId, spec, extras) => ({
        activated: sourceKind === "external",
        cachedStageRect: null,
        cachedWindowRects: /** @type {Map<string, DOMRect | null>} */ (new Map()),
        captureCandidate: extras.captureCandidate ?? null,
        captureElement: null,
        chromeReleased: false,
        committing: false,
        detachListeners: /** @type {(() => void) | null} */ (null),
        externalOverInFlight: false,
        hoveredCoreTargets: new Set(),
        hoveredWindowId: null,
        hoveredWorkspacePill: null,
        lastAcceptedCoreTarget: null,
        lastCtrlKey: Boolean(extras.ctrlKey),
        lastEvaluation: null,
        lastHostX: extras.hostX,
        lastHostY: extras.hostY,
        pendingExternalOver: null,
        pendingMove: null,
        pendingWorkspaceId: null,
        pointerId: extras.pointerId ?? null,
        probeSequence: 0,
        rafId: null,
        resolve: extras.resolve ?? null,
        sessionId: nextSessionId++,
        settled: false,
        sourceIframeElement: extras.sourceIframeElement ?? null,
        sourceIframeOffsetDirty: false,
        sourceIframeOffsetLeft: extras.sourceIframeOffsetLeft ?? 0,
        sourceIframeOffsetTop: extras.sourceIframeOffsetTop ?? 0,
        sourceKind,
        sourcePluginId,
        sourceWindowId,
        spec,
        startX: extras.hostX,
        startY: extras.hostY,
        vaultEpoch: getVaultEpoch(),
        workspacePillTargets:
            /** @type {Array<{ element: HTMLElement, rect: DOMRect, workspaceId: number }>} */ ([]),
        workspaceSwitchTimer: null,
    });

    return {
        beginExternalDrag(sourceWindowId, payload) {
            if (disposed || isModalOpen() || activeSession !== null) {
                return { reason: "Another drag operation or modal is currently active.", sessionId: null };
            }
            const sourceRecord = workspaceStore.getWindow(sourceWindowId);
            const sourceBridge = externalBridgesByWindowId.get(sourceWindowId) ?? null;
            const sourceShell = getTilingStage()?.getWindowShell?.(sourceWindowId) ?? null;
            if (!sourceRecord || !sourceBridge || !sourceShell) {
                return { reason: "Unknown external drag source window.", sessionId: null };
            }
            const normalized = normalizeTransferDragSpec(payload?.spec);
            if (!normalized.ok || !normalized.value) {
                return {
                    reason: normalized.reason ?? "Invalid transfer drag spec.",
                    sessionId: null,
                };
            }
            if (!Number.isFinite(payload?.clientX) || !Number.isFinite(payload?.clientY)) {
                return {
                    reason: "External drag requires finite clientX and clientY coordinates.",
                    sessionId: null,
                };
            }
            const iframeElement = sourceBridge.getIframeElement();
            const iframeRect = readValidElementRect(iframeElement);
            const offsetLeft = iframeRect ? iframeRect.left : 0;
            const offsetTop = iframeRect ? iframeRect.top : 0;
            const hostX = offsetLeft + payload.clientX;
            const hostY = offsetTop + payload.clientY;

            clearExternalOsDrag();
            getDragController?.()?.cancel?.();
            getExternalFileDrop?.()?.clearHighlight?.();
            const session = createSessionRecord(
                "external",
                sourceWindowId,
                sourceRecord.pluginId,
                normalized.value,
                {
                    ctrlKey: Boolean(payload.ctrlKey),
                    hostX,
                    hostY,
                    sourceIframeElement: iframeElement,
                    sourceIframeOffsetLeft: offsetLeft,
                    sourceIframeOffsetTop: offsetTop,
                }
            );
            activeSession = session;
            iframeElement?.setAttribute?.("data-transfer-drag-source", "true");
            sourceShell.setDragSourceKeepAlive?.(true);
            documentObject.body?.classList?.add("tile-is-transfer-dragging");
            session.workspacePillTargets = collectWorkspacePillTargets(documentObject, {
                requirePositiveRect: true,
            });
            prepareGhost(session.spec.preview);
            session.detachListeners = attachCapturePointerDragListeners(
                {
                    blurTarget: globalObject,
                    keyTarget: documentObject,
                    pointerTarget: null,
                },
                {
                    onBlur: handleHostWindowBlur,
                    onKeyDown: handleHostKeyDown,
                    onKeyUp: handleHostKeyUp,
                }
            );
            evaluatePointerPosition(session, hostX, hostY, Boolean(payload.ctrlKey));
            return { sessionId: session.sessionId };
        },

        cancel: cancelActiveSession,

        cancelExternalDrag(sourceWindowId, payload) {
            if (
                activeSession !== null &&
                activeSession.sourceKind === "external" &&
                activeSession.sourceWindowId === sourceWindowId &&
                (payload?.sessionId === undefined || payload.sessionId === activeSession.sessionId)
            ) {
                cancelActiveSession();
            }
        },

        clearExternalOsDrag,

        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            cancelActiveSession();
            clearExternalOsDrag();
            clickSuppressor.clear();
            externalBridgesByWindowId.clear();
            externalAcceptedTypesByWindowId.clear();
            ghostElement.remove();
        },

        handleExternalOsDragEvent(eventPayload, callbacks = {}) {
            if (
                disposed ||
                !eventPayload ||
                isModalOpen() ||
                (activeSession !== null && activeSession.activated)
            ) {
                clearExternalOsDrag();
                return { handledByDropTarget: false, windowId: null };
            }
            if (eventPayload.type === "leave") {
                if (activeOsSession !== null && activeOsSession.committing) {
                    return { handledByDropTarget: true, windowId: activeOsSession.hoveredWindowId };
                }
                clearExternalOsDrag();
                return { handledByDropTarget: false, windowId: null };
            }
            const hostX = Number.isFinite(eventPayload.clientX) ? eventPayload.clientX : 0;
            const hostY = Number.isFinite(eventPayload.clientY) ? eventPayload.clientY : 0;
            const rawPaths = Array.isArray(eventPayload.paths)
                ? eventPayload.paths.filter((entry) => typeof entry === "string" && entry.length > 0)
                : [];

            if (eventPayload.type === "enter" || eventPayload.type === "over") {
                if (activeOsSession !== null && activeOsSession.committing) {
                    return { handledByDropTarget: true, windowId: activeOsSession.hoveredWindowId };
                }
                if (
                    eventPayload.type === "enter" ||
                    activeOsSession === null ||
                    activeOsSession.vaultEpoch !== getVaultEpoch()
                ) {
                    clearExternalOsDrag();
                    activeOsSession = createOsSessionRecord(
                        rawPaths.length > 0 ? rawPaths.length : 1
                    );
                } else if (rawPaths.length > 0) {
                    activeOsSession.itemCount = Math.min(MAX_TRANSFER_ENTRIES, rawPaths.length);
                }
                const osSession = activeOsSession;
                osSession.lastHostX = hostX;
                osSession.lastHostY = hostY;

                const targetWindowId =
                    getTilingStage()?.resolveWindowAtPoint?.(
                        hostX,
                        hostY,
                        () => readCachedStageRect(osSession),
                        { fallbackToFocused: false }
                    ) ?? null;

                if (targetWindowId !== osSession.hoveredWindowId) {
                    leaveCurrentTarget(osSession);
                    osSession.hoveredWindowId = targetWindowId;
                }
                if (targetWindowId === null) {
                    return { handledByDropTarget: false, windowId: null };
                }
                const targetShell = getTilingStage()?.getWindowShell?.(targetWindowId) ?? null;
                if (!targetShell) {
                    return { handledByDropTarget: false, windowId: targetWindowId };
                }
                const acceptedTypes = resolveTargetAcceptedTypes(targetWindowId, targetShell);
                if (!hasMatchingTransferType(acceptedTypes, OS_DRAG_OFFER_TYPES)) {
                    return { handledByDropTarget: false, windowId: targetWindowId };
                }

                if (externalBridgesByWindowId.has(targetWindowId)) {
                    scheduleOsExternalHoverProbe(
                        osSession,
                        targetWindowId,
                        targetShell,
                        hostX,
                        hostY
                    );
                    return { handledByDropTarget: true, windowId: targetWindowId };
                }

                const seq = osSession.probeSequence + 1;
                osSession.probeSequence = seq;
                const applyCoreProbe = ({ evaluation, matchedTarget }) => {
                    if (
                        activeOsSession !== osSession ||
                        osSession.committing ||
                        osSession.settled ||
                        osSession.hoveredWindowId !== targetWindowId ||
                        osSession.probeSequence !== seq
                    ) {
                        return;
                    }
                    osSession.lastAcceptedCoreTarget = matchedTarget;
                    applyOsEvaluationVisuals(osSession, targetShell, evaluation);
                };
                const probed = evaluateOsTargetWindow(osSession, targetWindowId, hostX, hostY);
                if (isThenable(probed)) {
                    void Promise.resolve(probed).then(applyCoreProbe);
                } else {
                    applyCoreProbe(probed);
                }
                return { handledByDropTarget: true, windowId: targetWindowId };
            }

            if (eventPayload.type !== "drop") {
                clearExternalOsDrag();
                return { handledByDropTarget: false, windowId: null };
            }

            if (rawPaths.length === 0) {
                clearExternalOsDrag();
                return { handledByDropTarget: false, windowId: null };
            }

            const osSession =
                activeOsSession !== null &&
                !activeOsSession.committing &&
                activeOsSession.vaultEpoch === getVaultEpoch()
                    ? activeOsSession
                    : createOsSessionRecord(rawPaths.length);
            activeOsSession = osSession;
            osSession.itemCount = Math.min(MAX_TRANSFER_ENTRIES, rawPaths.length);

            const targetWindowId =
                getTilingStage()?.resolveWindowAtPoint?.(
                    hostX,
                    hostY,
                    () => readCachedStageRect(osSession),
                    { fallbackToFocused: false }
                ) ?? null;

            if (targetWindowId !== osSession.hoveredWindowId) {
                leaveCurrentTarget(osSession);
                osSession.hoveredWindowId = targetWindowId;
            }
            if (targetWindowId === null) {
                clearExternalOsDrag();
                return { handledByDropTarget: false, windowId: null };
            }
            const targetShell = getTilingStage()?.getWindowShell?.(targetWindowId) ?? null;
            if (!targetShell) {
                clearExternalOsDrag();
                return { handledByDropTarget: false, windowId: targetWindowId };
            }
            const acceptedTypes = resolveTargetAcceptedTypes(targetWindowId, targetShell);
            if (!hasMatchingTransferType(acceptedTypes, OS_DRAG_OFFER_TYPES)) {
                clearExternalOsDrag();
                return { handledByDropTarget: false, windowId: targetWindowId };
            }
            void commitExternalOsDrop(
                osSession,
                targetWindowId,
                hostX,
                hostY,
                rawPaths,
                callbacks
            );
            return { handledByDropTarget: true, windowId: targetWindowId };
        },

        finishExternalDrag(sourceWindowId, payload) {
            const session = activeSession;
            if (
                !session ||
                session.sourceKind !== "external" ||
                session.sourceWindowId !== sourceWindowId ||
                payload?.sessionId !== session.sessionId
            ) {
                return;
            }
            ensureFreshSourceIframeOffset(session);
            const fallbackX = session.pendingMove?.hostX ?? session.lastHostX;
            const fallbackY = session.pendingMove?.hostY ?? session.lastHostY;
            const hostX = Number.isFinite(payload?.clientX)
                ? session.sourceIframeOffsetLeft + payload.clientX
                : fallbackX;
            const hostY = Number.isFinite(payload?.clientY)
                ? session.sourceIframeOffsetTop + payload.clientY
                : fallbackY;
            void commitDrop(session, hostX, hostY, Boolean(payload?.ctrlKey));
        },

        getDiagnosticsSnapshot() {
            /** @type {Map<string, { dropTargets: number }>} */
            const countsByPlugin = new Map();
            const addCount = (pluginId, delta) => {
                if (typeof pluginId !== "string" || pluginId.length === 0 || delta <= 0) {
                    return;
                }
                const existing = countsByPlugin.get(pluginId);
                if (existing) {
                    existing.dropTargets += delta;
                } else {
                    countsByPlugin.set(pluginId, { dropTargets: delta });
                }
            };
            const tilingStage = getTilingStage?.() ?? null;
            for (const record of workspaceStore.getAllWindows()) {
                if (externalAcceptedTypesByWindowId.has(record.windowId)) {
                    addCount(record.pluginId, 1);
                    continue;
                }
                const shell = tilingStage?.getWindowShell?.(record.windowId) ?? null;
                const coreTargets = shell?.getDropTargets?.() ?? null;
                if (Array.isArray(coreTargets) && coreTargets.length > 0) {
                    addCount(record.pluginId, coreTargets.length);
                }
            }
            return countsByPlugin;
        },

        handleExternalWindowDisconnected(windowId) {
            externalAcceptedTypesByWindowId.delete(windowId);
            if (activeOsSession !== null) {
                activeOsSession.cachedWindowRects.delete(windowId);
                if (activeOsSession.hoveredWindowId === windowId) {
                    leaveCurrentTarget(activeOsSession);
                }
            }
            if (activeSession === null) {
                return;
            }
            activeSession.cachedWindowRects.delete(windowId);
            if (activeSession.sourceWindowId === windowId) {
                cancelActiveSession();
            } else if (activeSession.hoveredWindowId === windowId) {
                leaveCurrentTarget(activeSession);
            }
        },

        handleWorkspaceStoreChange(reason) {
            if (activeOsSession !== null) {
                clearExternalOsDrag();
            }
            if (activeSession === null) {
                return;
            }
            if (isSwitchingWorkspace) {
                activeSession.cachedStageRect = null;
                activeSession.cachedWindowRects.clear();
                activeSession.sourceIframeOffsetDirty = true;
                return;
            }
            if (HARD_CANCEL_STORE_REASONS.has(reason)) {
                cancelActiveSession();
                return;
            }
            if (reason === "window-closed") {
                if (workspaceStore.getWindow(activeSession.sourceWindowId) === null) {
                    cancelActiveSession();
                    return;
                }
                if (
                    activeSession.hoveredWindowId !== null &&
                    workspaceStore.getWindow(activeSession.hoveredWindowId) === null
                ) {
                    leaveCurrentTarget(activeSession);
                }
                activeSession.cachedStageRect = null;
                activeSession.cachedWindowRects.clear();
                activeSession.sourceIframeOffsetDirty = true;
                return;
            }
            if (reason === "workspace" || reason === "layout" || reason === "window-opened") {
                leaveCurrentTarget(activeSession);
                activeSession.cachedStageRect = null;
                activeSession.cachedWindowRects.clear();
                activeSession.sourceIframeOffsetDirty = true;
                activeSession.workspacePillTargets = collectWorkspacePillTargets(documentObject, {
                    requirePositiveRect: true,
                });
            }
        },

        isDragging() {
            return activeSession !== null && activeSession.activated;
        },

        registerExternalWindow(windowId, bridge) {
            externalBridgesByWindowId.set(windowId, bridge);
            return () => {
                if (externalBridgesByWindowId.get(windowId) === bridge) {
                    externalBridgesByWindowId.delete(windowId);
                }
                externalAcceptedTypesByWindowId.delete(windowId);
                if (activeOsSession !== null) {
                    activeOsSession.cachedWindowRects.delete(windowId);
                    if (activeOsSession.hoveredWindowId === windowId) {
                        leaveCurrentTarget(activeOsSession);
                    }
                }
                if (activeSession !== null) {
                    activeSession.cachedWindowRects.delete(windowId);
                    if (activeSession.sourceWindowId === windowId) {
                        cancelActiveSession();
                    } else if (activeSession.hoveredWindowId === windowId) {
                        leaveCurrentTarget(activeSession);
                    }
                }
            };
        },

        setExternalDropTargetConfig(windowId, config) {
            if (!config || !config.active) {
                externalAcceptedTypesByWindowId.delete(windowId);
                return;
            }
            const normalized = normalizeTransferTypes(config.accepts);
            if (normalized.length === 0) {
                externalAcceptedTypesByWindowId.delete(windowId);
                return;
            }
            externalAcceptedTypesByWindowId.set(windowId, normalized);
        },

        startCoreDrag(sourceWindowId, pointerEvent, rawSpec) {
            if (
                disposed ||
                isModalOpen() ||
                activeSession !== null ||
                !pointerEvent ||
                typeof pointerEvent !== "object" ||
                (Number.isFinite(pointerEvent.button) && pointerEvent.button !== 0) ||
                !Number.isFinite(pointerEvent.clientX) ||
                !Number.isFinite(pointerEvent.clientY)
            ) {
                return Promise.resolve(createRejectedTransferResult({ cancelled: true }));
            }
            const sourceRecord = workspaceStore.getWindow(sourceWindowId);
            if (!sourceRecord) {
                return Promise.resolve(createRejectedTransferResult({ cancelled: true }));
            }
            const normalized = normalizeTransferDragSpec(rawSpec);
            if (!normalized.ok || !normalized.value) {
                return Promise.resolve(createRejectedTransferResult({ cancelled: true }));
            }
            clickSuppressor.clear();
            const pointerId = Number.isFinite(pointerEvent.pointerId)
                ? pointerEvent.pointerId
                : null;
            const captureCandidate = pointerEvent.currentTarget ?? pointerEvent.target ?? null;

            return new Promise((resolve) => {
                const session = createSessionRecord(
                    "core",
                    sourceWindowId,
                    sourceRecord.pluginId,
                    normalized.value,
                    {
                        captureCandidate,
                        ctrlKey: Boolean(pointerEvent.ctrlKey),
                        hostX: pointerEvent.clientX,
                        hostY: pointerEvent.clientY,
                        pointerId,
                        resolve,
                    }
                );
                activeSession = session;
                session.detachListeners = attachCapturePointerDragListeners(
                    {
                        blurTarget: globalObject,
                        keyTarget: documentObject,
                        pointerTarget: documentObject,
                        secondaryPointerEndTarget: globalObject,
                    },
                    {
                        onBlur: handleHostWindowBlur,
                        onKeyDown: handleHostKeyDown,
                        onKeyUp: handleHostKeyUp,
                        onPointerCancel: handleHostPointerCancel,
                        onPointerMove: handleHostPointerMove,
                        onPointerUp: handleHostPointerUp,
                    }
                );
                if (session.spec.thresholdPx === 0) {
                    activateCoreSession(
                        session,
                        pointerEvent.clientX,
                        pointerEvent.clientY,
                        Boolean(pointerEvent.ctrlKey)
                    );
                }
            });
        },

        updateExternalDragMove(sourceWindowId, payload) {
            const session = activeSession;
            if (
                !session ||
                session.sourceKind !== "external" ||
                session.sourceWindowId !== sourceWindowId ||
                payload?.sessionId !== session.sessionId ||
                session.committing ||
                session.settled
            ) {
                return;
            }
            const localX = Number(payload.clientX);
            const localY = Number(payload.clientY);
            if (!Number.isFinite(localX) || !Number.isFinite(localY)) {
                return;
            }
            ensureFreshSourceIframeOffset(session);
            const hostX = session.sourceIframeOffsetLeft + localX;
            const hostY = session.sourceIframeOffsetTop + localY;
            schedulePointerMove(session, hostX, hostY, Boolean(payload.ctrlKey));
        },
    };
}

function isThenable(value) {
    return (
        value !== null &&
        value !== undefined &&
        (typeof value === "object" || typeof value === "function") &&
        typeof (/** @type {{ then?: unknown }} */ (value)).then === "function"
    );
}

function raceWithTimeout(thenable, timeoutMs, timeoutFallback) {
    return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                resolve(timeoutFallback);
            }
        }, timeoutMs);
        /** @type {{ unref?: () => void } | null} */ (timer)?.unref?.();
        Promise.resolve(thenable).then(
            (value) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    resolve(value);
                }
            },
            () => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    resolve(timeoutFallback);
                }
            }
        );
    });
}

function resolvePositiveNumber(rawValue, fallback) {
    return typeof rawValue === "number" && Number.isFinite(rawValue) && rawValue > 0
        ? rawValue
        : fallback;
}
