// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Singleton delegated hover lifecycle controller for `[[entityId]]` and `[[entityId:blockId]]`
 * read-only floating page previews in `app-docs`.
 */

import {
    HOVER_PREVIEW_DEFAULT_CARD_HEIGHT_PX,
    HOVER_PREVIEW_DEFAULT_CARD_WIDTH_PX,
    buildBrokenLinkPreviewModel,
    buildHoverPreviewModel,
    buildMediaFileHoverPreviewModel,
    classifyVaultMediaPath,
    computeHoverPreviewPosition,
    createPreviewEntityCache,
} from "./hover_preview_model.js";
import { renderHoverPreviewCard } from "./hover_preview_view.js";

export const HOVER_CLOSE_DELAY_MS = 220;
export const HOVER_OPEN_DELAY_MS = 280;
export const HOVER_SWITCH_DELAY_MS = 120;

const MAX_INTRINSIC_CARD_HEIGHT_PX = 360;

export { renderHoverPreviewCard };

/**
 * @typedef {import("./hover_preview_model.js").HoverPreviewModel} HoverPreviewModel
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseHoverPreviewController} AppBaseHoverPreviewController
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Creates the singleton hover page preview controller bound to one `app-docs` activation.
 * Uses delegated `pointerover`/`pointerout` over `runtime.ownedContainers`, bounded LRU caching,
 * live open-pane draft fast paths, and leak-free `AbortController` teardown.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{
 *   closeDelayMs?: number,
 *   openDelayMs?: number,
 *   switchDelayMs?: number,
 *   timers?: { clearTimeout: typeof clearTimeout, setTimeout: typeof setTimeout },
 * }} [options] Optional timing and timer injection overrides (used in tests).
 * @returns {AppBaseHoverPreviewController}
 */
export function createHoverPreviewController(runtime, controllers, options = {}) {
    const openDelayMs = resolveDelayMs(options.openDelayMs, HOVER_OPEN_DELAY_MS);
    const switchDelayMs = resolveDelayMs(options.switchDelayMs, HOVER_SWITCH_DELAY_MS);
    const closeDelayMs = resolveDelayMs(options.closeDelayMs, HOVER_CLOSE_DELAY_MS);
    const setTimer =
        options.timers?.setTimeout ??
        (typeof runtime.globalObject?.setTimeout === "function"
            ? runtime.globalObject.setTimeout.bind(runtime.globalObject)
            : globalThis.setTimeout.bind(globalThis));
    const clearTimer =
        options.timers?.clearTimeout ??
        (typeof runtime.globalObject?.clearTimeout === "function"
            ? runtime.globalObject.clearTimeout.bind(runtime.globalObject)
            : globalThis.clearTimeout.bind(globalThis));

    const cache = createPreviewEntityCache();
    /** @type {Array<() => void>} */
    const cardDisposers = [];
    /** @type {Map<HTMLElement, string>} */
    const stashedTitles = new Map();
    /** @type {AbortController | null} */
    let listenerAbort = null;
    /** @type {AbortController | null} */
    let cardAbort = null;
    /** @type {HTMLElement | null} */
    let cardElement = null;
    /** @type {HTMLElement | null} */
    let activeAnchor = null;
    /** @type {string | null} */
    let activeEntityId = null;
    /** @type {string | null} */
    let activeMediaFilePath = null;
    /** @type {string | null} */
    let activeSourcePaneId = null;
    /** @type {HTMLElement | null} */
    let pendingAnchor = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let openTimerId = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let closeTimerId = null;
    let activeRequestSeq = 0;
    let disposed = false;

    const cancelOpenTimer = () => {
        if (openTimerId !== null) {
            clearTimer(openTimerId);
            openTimerId = null;
        }
        pendingAnchor = null;
    };

    const cancelCloseTimer = () => {
        if (closeTimerId !== null) {
            clearTimer(closeTimerId);
            closeTimerId = null;
        }
    };

    const stashAnchorTitle = (anchor) => {
        if (!anchor || stashedTitles.has(anchor)) {
            return;
        }
        const existingTitle = typeof anchor.title === "string" ? anchor.title : "";
        if (existingTitle.length > 0) {
            stashedTitles.set(anchor, existingTitle);
            anchor.title = "";
            anchor.removeAttribute?.("title");
        }
    };

    const restoreAnchorTitle = (anchor) => {
        if (!anchor || !stashedTitles.has(anchor)) {
            return;
        }
        const savedTitle = stashedTitles.get(anchor);
        stashedTitles.delete(anchor);
        if (typeof savedTitle === "string") {
            anchor.title = savedTitle;
        }
    };

    const restoreAllStashedTitles = () => {
        for (const [anchor, savedTitle] of stashedTitles.entries()) {
            anchor.title = savedTitle;
        }
        stashedTitles.clear();
    };

    const isSuppressed = () => isHoverPreviewSuppressed(runtime, disposed);
    const isOpen = () => !disposed && cardElement !== null && cardElement.isConnected !== false;

    const disposeCardResources = () => {
        for (const disposeFn of cardDisposers.splice(0, cardDisposers.length)) {
            try {
                disposeFn();
            } catch {
                // Isolate thumbnail or view cleanup errors.
            }
        }
    };

    const close = () => {
        cancelOpenTimer();
        cancelCloseTimer();
        activeRequestSeq += 1;
        disposeCardResources();
        restoreAllStashedTitles();
        if (cardAbort !== null) {
            cardAbort.abort();
            cardAbort = null;
        }
        if (cardElement !== null) {
            cardElement.remove();
            cardElement = null;
        }
        activeAnchor = null;
        activeEntityId = null;
        activeMediaFilePath = null;
        activeSourcePaneId = null;
    };

    const scheduleClose = () => {
        cancelCloseTimer();
        closeTimerId = setTimer(() => {
            closeTimerId = null;
            close();
        }, closeDelayMs);
    };

    const ensureCardElement = () => {
        if (cardElement !== null) {
            return cardElement;
        }
        const { documentObject } = runtime;
        const element = documentObject.createElement("div");
        element.className = "hover-preview-card";
        element.setAttribute("role", "region");
        element.setAttribute("data-hover-preview-card", "true");
        const nextCardAbort = new AbortController();
        cardAbort = nextCardAbort;
        element.addEventListener(
            "pointerover",
            () => {
                cancelCloseTimer();
            },
            { signal: nextCardAbort.signal }
        );
        element.addEventListener(
            "pointerout",
            (event) => {
                const relatedTarget = /** @type {Node | null} */ (event.relatedTarget ?? null);
                if (relatedTarget !== null && element.contains(relatedTarget)) {
                    return;
                }
                if (
                    relatedTarget !== null &&
                    activeAnchor !== null &&
                    activeAnchor.contains(relatedTarget)
                ) {
                    cancelCloseTimer();
                    return;
                }
                scheduleClose();
            },
            { signal: nextCardAbort.signal }
        );
        if (documentObject.body) {
            documentObject.body.appendChild(element);
        }
        cardElement = element;
        return element;
    };

    const renderModelIntoCard = (model, anchor) => {
        const card = ensureCardElement();
        disposeCardResources();
        const sourcePaneId = activeSourcePaneId;
        const content = renderHoverPreviewCard(runtime.documentObject, model, {
            createIcon: runtime.shell?.createIcon ?? null,
            entityLookup: runtime.state.entityLookup,
            globalObject: runtime.globalObject ?? null,
            onNavigate: (targetId, blockId, inNewWindow = false) => {
                close();
                controllers.navigation?.handleNavigateLink(
                    targetId,
                    blockId,
                    sourcePaneId ?? undefined,
                    Boolean(inNewWindow)
                );
            },
            onOpenExternalLink:
                typeof runtime.shell?.openExternalLink === "function"
                    ? (kind, target, openOptions) => {
                          close();
                          return runtime.shell.openExternalLink(kind, target, openOptions);
                      }
                    : null,
            onOpenVaultFile: (relativePath, inNewWindow = false) => {
                close();
                void controllers.navigation?.openVaultFileByPath(relativePath, {
                    inNewWindow: Boolean(inNewWindow),
                    paneId: sourcePaneId ?? undefined,
                });
            },
            onRegisterDisposer: (disposer) => {
                if (typeof disposer === "function") {
                    cardDisposers.push(disposer);
                }
            },
            signal: cardAbort?.signal ?? null,
            thumbnails: runtime.thumbnails ?? null,
        });
        card.setAttribute("aria-label", `Preview: ${model.title}`);
        if (model.status === "media_file") {
            delete card.dataset.entityId;
            delete card.dataset.blockId;
            card.dataset.mediaFilePath = model.relativePath;
        } else {
            delete card.dataset.mediaFilePath;
            card.dataset.entityId = model.entityId;
            if (model.blockPath !== null) {
                card.dataset.blockId = model.blockPath;
            } else {
                delete card.dataset.blockId;
            }
        }
        card.replaceChildren(content);
        positionPreviewCard(card, anchor, runtime.globalObject);
    };

    const openPreviewForAnchor = (anchor) => {
        if (isSuppressed() || !anchor || anchor.isConnected === false) {
            close();
            return;
        }
        const vaultFilePath = anchor.getAttribute?.("data-vault-file-path") ?? "";
        if (vaultFilePath.length > 0 && anchor.getAttribute?.("data-invalid-nom") !== "true") {
            const mediaModel = buildMediaFileHoverPreviewModel(
                vaultFilePath,
                anchor.getAttribute?.("data-display-name") ?? null
            );
            if (mediaModel === null) {
                close();
                return;
            }
            const sourcePane = runtime.resolvePaneForNode?.(anchor) ?? null;
            cancelCloseTimer();
            const previousActiveAnchor = activeAnchor;
            if (previousActiveAnchor !== null && previousActiveAnchor !== anchor) {
                restoreAnchorTitle(previousActiveAnchor);
            }
            stashAnchorTitle(anchor);
            activeAnchor = anchor;
            activeEntityId = null;
            activeMediaFilePath = mediaModel.relativePath;
            activeSourcePaneId = sourcePane?.paneId ?? null;
            activeRequestSeq += 1;
            renderModelIntoCard(mediaModel, anchor);
            return;
        }
        const targetId = anchor.dataset?.linkTargetId ?? "";
        if (targetId.length === 0) {
            close();
            return;
        }
        const blockPath = anchor.dataset?.linkBlockId ?? null;
        const sourcePane = runtime.resolvePaneForNode?.(anchor) ?? null;

        cancelCloseTimer();
        const previousActiveAnchor = activeAnchor;
        if (previousActiveAnchor !== null && previousActiveAnchor !== anchor) {
            restoreAnchorTitle(previousActiveAnchor);
        }
        stashAnchorTitle(anchor);
        activeAnchor = anchor;
        activeEntityId = targetId;
        activeMediaFilePath = null;
        activeSourcePaneId = sourcePane?.paneId ?? null;
        activeRequestSeq += 1;
        const requestSeq = activeRequestSeq;
        const capturedGeneration = runtime.state.vaultGeneration;
        const summary = runtime.state.entityLookup?.get(targetId) ?? null;

        const liveDetail = resolveOpenPaneDetail(runtime, targetId);
        if (liveDetail !== null) {
            renderModelIntoCard(
                buildHoverPreviewModel({
                    blockPath,
                    detail: liveDetail,
                    entityId: targetId,
                    entityLookup: runtime.state.entityLookup,
                    summary,
                }),
                anchor
            );
            return;
        }
        if (summary === null) {
            renderModelIntoCard(buildBrokenLinkPreviewModel(targetId, blockPath), anchor);
            return;
        }
        const cachedDetail = cache.get(targetId, capturedGeneration);
        if (cachedDetail !== null) {
            renderModelIntoCard(
                buildHoverPreviewModel({
                    blockPath,
                    detail: cachedDetail,
                    entityId: targetId,
                    entityLookup: runtime.state.entityLookup,
                    summary,
                }),
                anchor
            );
            return;
        }
        if (typeof runtime.transport?.getEntity !== "function") {
            renderModelIntoCard(
                buildHoverPreviewModel({
                    blockPath,
                    detail: null,
                    entityId: targetId,
                    entityLookup: runtime.state.entityLookup,
                    errorMessage: "Preview transport is unavailable.",
                    summary,
                }),
                anchor
            );
            return;
        }

        renderModelIntoCard(
            buildHoverPreviewModel({
                blockPath,
                detail: null,
                entityId: targetId,
                entityLookup: runtime.state.entityLookup,
                loading: true,
                summary,
            }),
            anchor
        );

        void cache
            .getOrLoad(targetId, capturedGeneration, () => runtime.transport.getEntity(targetId))
            .then((loadedDetail) => {
                if (
                    isSuppressed() ||
                    activeRequestSeq !== requestSeq ||
                    runtime.state.vaultGeneration !== capturedGeneration ||
                    activeAnchor !== anchor ||
                    anchor.isConnected === false
                ) {
                    return;
                }
                const nextSummary = runtime.state.entityLookup?.get(targetId) ?? summary;
                const hydratedModel =
                    loadedDetail !== null
                        ? buildHoverPreviewModel({
                              blockPath,
                              detail: loadedDetail,
                              entityId: targetId,
                              entityLookup: runtime.state.entityLookup,
                              summary: nextSummary,
                          })
                        : buildBrokenLinkPreviewModel(targetId, blockPath);
                renderModelIntoCard(hydratedModel, anchor);
            })
            .catch(() => {
                if (
                    disposed ||
                    runtime.disposed ||
                    activeRequestSeq !== requestSeq ||
                    runtime.state.vaultGeneration !== capturedGeneration ||
                    activeAnchor !== anchor ||
                    anchor.isConnected === false
                ) {
                    return;
                }
                renderModelIntoCard(
                    buildHoverPreviewModel({
                        blockPath,
                        detail: null,
                        entityId: targetId,
                        entityLookup: runtime.state.entityLookup,
                        errorMessage: "Could not load preview.",
                        summary,
                    }),
                    anchor
                );
            });
    };

    const handlePointerOver = (event) => {
        if (event?.pointerType === "touch" || isSuppressed()) {
            return;
        }
        const target = /** @type {Node | null} */ (event?.target ?? null);
        if (target === null) {
            return;
        }
        if (cardElement !== null && cardElement.contains(target)) {
            cancelCloseTimer();
            return;
        }
        const chip = resolveOwnedPreviewAnchor(target, runtime.ownedContainers);
        if (chip === null) {
            return;
        }
        cancelCloseTimer();
        if (chip === activeAnchor && isOpen()) {
            stashAnchorTitle(chip);
            return;
        }
        if (chip === pendingAnchor) {
            return;
        }
        if (pendingAnchor !== null && pendingAnchor !== activeAnchor) {
            restoreAnchorTitle(pendingAnchor);
        }
        cancelOpenTimer();
        stashAnchorTitle(chip);
        pendingAnchor = chip;
        const delayMs = isOpen() ? switchDelayMs : openDelayMs;
        openTimerId = setTimer(() => {
            openTimerId = null;
            const candidate = pendingAnchor;
            pendingAnchor = null;
            if (candidate !== null) {
                openPreviewForAnchor(candidate);
            }
        }, delayMs);
    };

    const handlePointerOut = (event) => {
        if (event?.pointerType === "touch") {
            return;
        }
        const target = /** @type {Node | null} */ (event?.target ?? null);
        if (target === null) {
            return;
        }
        const chip = resolveOwnedPreviewAnchor(target, runtime.ownedContainers);
        if (chip === null) {
            return;
        }
        const relatedTarget = /** @type {Node | null} */ (event?.relatedTarget ?? null);
        if (relatedTarget !== null && chip.contains(relatedTarget)) {
            return;
        }
        if (relatedTarget !== null && cardElement !== null && cardElement.contains(relatedTarget)) {
            cancelCloseTimer();
            return;
        }
        if (chip === pendingAnchor) {
            cancelOpenTimer();
            if (chip !== activeAnchor) {
                restoreAnchorTitle(chip);
            }
        }
        if (chip === activeAnchor && isOpen()) {
            scheduleClose();
        }
    };

    const handlePointerDown = (event) => {
        const target = /** @type {Node | null} */ (event?.target ?? null);
        if (cardElement !== null && target !== null && cardElement.contains(target)) {
            return;
        }
        if (isOpen() || pendingAnchor !== null) {
            close();
        }
    };

    const handleCaptureScroll = (event) => {
        if (!isOpen() && pendingAnchor === null) {
            return;
        }
        const target = /** @type {Node | null} */ (event?.target ?? null);
        if (cardElement !== null && target !== null && cardElement.contains(target)) {
            return;
        }
        close();
    };

    const handleCaptureKeydown = (event) => {
        if (event?.key !== "Escape") {
            return;
        }
        if (isOpen()) {
            event.preventDefault?.();
            event.stopPropagation?.();
            close();
            return;
        }
        if (pendingAnchor !== null) {
            const abandoned = pendingAnchor;
            cancelOpenTimer();
            restoreAnchorTitle(abandoned);
        }
    };

    const bindGlobalListeners = (disposers) => {
        if (disposed || listenerAbort !== null) {
            return;
        }
        const { documentObject, globalObject } = runtime;
        const abortController = new AbortController();
        listenerAbort = abortController;
        const signal = abortController.signal;

        documentObject?.addEventListener?.("pointerover", handlePointerOver, { signal });
        documentObject?.addEventListener?.("pointerout", handlePointerOut, { signal });
        documentObject?.addEventListener?.("pointerdown", handlePointerDown, {
            capture: true,
            signal,
        });
        documentObject?.addEventListener?.("scroll", handleCaptureScroll, {
            capture: true,
            passive: true,
            signal,
        });
        documentObject?.addEventListener?.("keydown", handleCaptureKeydown, {
            capture: true,
            signal,
        });
        globalObject?.addEventListener?.("blur", close, { signal });
        globalObject?.addEventListener?.("resize", close, { signal });

        if (Array.isArray(disposers)) {
            disposers.push(() => {
                abortController.abort();
                if (listenerAbort === abortController) {
                    listenerAbort = null;
                }
            });
        }
    };

    const invalidateEntity = (entityId, invalidateOptions = {}) => {
        if (typeof entityId !== "string" || entityId.length === 0) {
            return;
        }
        cache.invalidate(entityId);
        if (invalidateOptions?.closeIfShowing && activeEntityId === entityId) {
            close();
        }
    };

    const invalidateMediaFile = (relativePath, invalidateOptions = {}) => {
        if (typeof relativePath !== "string" || relativePath.length === 0) {
            return;
        }
        if (invalidateOptions?.closeIfShowing && activeMediaFilePath === relativePath) {
            close();
        }
    };

    const trimMemory = () => {
        close();
        cache.clear();
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        close();
        cache.clear();
        if (listenerAbort !== null) {
            listenerAbort.abort();
            listenerAbort = null;
        }
    };

    return {
        bindGlobalListeners,
        clearCache: () => cache.clear(),
        close,
        dispose,
        invalidateEntity,
        invalidateMediaFile,
        isOpen,
        trimMemory,
    };
}

/**
 * Returns true when modal, switcher, autocomplete, pointer drag, or disposal should suppress previews.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {boolean} disposed Controller disposal flag.
 * @returns {boolean}
 */
function isHoverPreviewSuppressed(runtime, disposed) {
    return (
        disposed ||
        runtime.disposed ||
        Boolean(runtime.shell?.isModalOpen?.()) ||
        Boolean(runtime.state?.quickSwitcherOpen) ||
        Boolean(runtime.autocomplete?.isOpen?.()) ||
        Boolean(runtime.pointerState?.pointerDown)
    );
}

/**
 * Measures anchor and card intrinsic dimensions in one batched read pass and applies clamped coordinates.
 * @param {HTMLElement} cardElement Floating preview card element.
 * @param {HTMLElement} anchor Trigger `.nom-link` chip.
 * @param {StratomiconGlobalObject | null | undefined} globalObject Host window/global scope.
 */
function positionPreviewCard(cardElement, anchor, globalObject) {
    const anchorRect =
        typeof anchor.getBoundingClientRect === "function" ? anchor.getBoundingClientRect() : null;
    const measuredRect =
        typeof cardElement.getBoundingClientRect === "function"
            ? cardElement.getBoundingClientRect()
            : null;
    const cardWidth =
        measuredRect && measuredRect.width > 0
            ? measuredRect.width
            : HOVER_PREVIEW_DEFAULT_CARD_WIDTH_PX;
    const measuredHeight = measuredRect && measuredRect.height > 0 ? measuredRect.height : 0;
    const scrollHeight =
        Number.isFinite(cardElement.scrollHeight) && cardElement.scrollHeight > 0
            ? cardElement.scrollHeight
            : 0;
    const intrinsicHeight = Math.max(measuredHeight, scrollHeight);
    const cardHeight =
        intrinsicHeight > 0
            ? Math.min(MAX_INTRINSIC_CARD_HEIGHT_PX, intrinsicHeight)
            : HOVER_PREVIEW_DEFAULT_CARD_HEIGHT_PX;

    const layout = computeHoverPreviewPosition({
        anchorRect,
        cardHeight,
        cardWidth,
        viewportHeight: globalObject?.innerHeight,
        viewportWidth: globalObject?.innerWidth,
    });
    cardElement.style.left = `${layout.left}px`;
    cardElement.style.top = `${layout.top}px`;
    cardElement.style.maxHeight = `${layout.maxHeight}px`;
    cardElement.dataset.placement = layout.placement;
}

/**
 * Resolves a non-negative delay override or returns `fallbackMs`.
 * @param {unknown} candidate Optional override value.
 * @param {number} fallbackMs Default delay in milliseconds.
 * @returns {number}
 */
function resolveDelayMs(candidate, fallbackMs) {
    return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0
        ? candidate
        : fallbackMs;
}

/**
 * Returns a live `EntityDetail` projection when `entityId` is already loaded in any mounted pane,
 * reflecting unsaved inline edits immediately with zero transport roundtrip.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} entityId Target entity ID.
 * @returns {EntityDetail | null}
 */
function resolveOpenPaneDetail(runtime, entityId) {
    const panes = runtime.getVisiblePanes?.() ?? [];
    for (const pane of panes) {
        const activeDetail = pane?.activeDetail ?? null;
        if (activeDetail?.file?.entity?.id !== entityId) {
            continue;
        }
        const liveFile = pane.draftFile ?? activeDetail.file;
        const liveTitle =
            typeof pane.draftTitle === "string" && pane.draftTitle.trim().length > 0
                ? pane.draftTitle.trim()
                : activeDetail.title;
        return {
            ...activeDetail,
            file: liveFile,
            title: liveTitle,
        };
    }
    return null;
}

/**
 * Resolves the nearest hover-previewable `.nom-link[data-link-target-id]` chip or vault media
 * `[data-vault-file-path]` tree row residing inside `ownedContainers`.
 * @param {Node | null} targetNode Event target node.
 * @param {Set<HTMLElement> | null | undefined} ownedContainers Plugin-owned DOM container set.
 * @returns {HTMLElement | null}
 */
function resolveOwnedPreviewAnchor(targetNode, ownedContainers) {
    if (!targetNode || !ownedContainers || ownedContainers.size === 0) {
        return null;
    }
    const element =
        targetNode.nodeType === 1
            ? /** @type {HTMLElement} */ (targetNode)
            : /** @type {HTMLElement | null} */ (targetNode.parentElement ?? null);
    if (!element || typeof element.closest !== "function") {
        return null;
    }
    /** @type {HTMLElement | null} */
    let candidate = /** @type {HTMLElement | null} */ (element.closest(".nom-link"));
    if (candidate !== null && !candidate.dataset?.linkTargetId) {
        candidate = null;
    }
    if (candidate === null) {
        const mediaRow = /** @type {HTMLElement | null} */ (
            element.closest("[data-vault-file-path]")
        );
        if (
            mediaRow !== null &&
            mediaRow.getAttribute?.("data-invalid-nom") !== "true" &&
            classifyVaultMediaPath(mediaRow.getAttribute?.("data-vault-file-path") ?? "") !== null
        ) {
            candidate = mediaRow;
        }
    }
    if (candidate === null) {
        return null;
    }
    for (const container of ownedContainers) {
        if (
            container === candidate ||
            (typeof container?.contains === "function" && container.contains(candidate))
        ) {
            return candidate;
        }
    }
    return null;
}
