// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shell-tracked Dialog, Confirm, Prompt, and anchored Popover controller owned by the App Shell.
 * Synchronizes automatically with `shell.isModalOpen()` and tears down plugin-owned overlays on unload.
 */

import { collectFocusableElements, restoreFocusSafely } from "../shared/dom.js";

const OVERLAY_ELEMENT_ID_COUNTER = { nextId: 0 };
const POPOVER_ESTIMATED_HEIGHT_PX = 200;
const POPOVER_ESTIMATED_WIDTH_PX = 220;
const POPOVER_GAP_PX = 6;
const POPOVER_MARGIN_PX = 8;

/**
 * Builds the Android back-button handler dismissing active transient surfaces in strict priority
 * order, returning `true` when consumed and `false` to delegate back to the OS.
 * @param {Record<string, any>} deps Active shell controllers and queried elements.
 * @returns {() => boolean}
 */
export function createAndroidBackHandler(deps) {
    const {
        contextMenu,
        dataTransferController,
        dragController,
        elements,
        fastSwitcher,
        overlayController,
        presentationController = null,
        settingsController,
        shortcutsModal,
        state,
        syncAppShellInert,
        tilingStage,
        vaultController,
        workspaceStore,
    } = deps;
    return () => {
        if (state.disposed) {
            return false;
        }
        if (elements.startupErrorScreen && !elements.startupErrorScreen.hidden) {
            return false;
        }
        if (dataTransferController?.isDragging?.()) {
            dataTransferController.cancel?.();
            return true;
        }
        if (dragController?.isDragging?.()) {
            dragController.cancel?.();
            return true;
        }
        if (contextMenu.isOpen()) {
            contextMenu.close();
            return true;
        }
        if (overlayController.isPopoverOpen()) {
            overlayController.closePopover();
            return true;
        }
        if (elements.vaultSwitcherPopover && !elements.vaultSwitcherPopover.hidden) {
            vaultController.closeQuickSwitcher(true);
            return true;
        }
        if (tilingStage?.isActionMenuOpen?.()) {
            tilingStage.closeActionMenu();
            return true;
        }
        if (overlayController.isModalOpen()) {
            return overlayController.closeTopModal();
        }
        if (fastSwitcher?.isOpen()) {
            fastSwitcher.close();
            return true;
        }
        if (shortcutsModal?.isOpen()) {
            shortcutsModal.close();
            return true;
        }
        if (elements.externalPluginsWarningModal && !elements.externalPluginsWarningModal.hidden) {
            if (typeof elements.externalPluginsWarningCancel?.click === "function") {
                elements.externalPluginsWarningCancel.click();
            } else {
                elements.externalPluginsWarningModal.hidden = true;
                syncAppShellInert();
            }
            return true;
        }
        if (elements.settingsModal && !elements.settingsModal.hidden) {
            settingsController.closeSettings();
            return true;
        }
        if (elements.vaultModal && !elements.vaultModal.hidden) {
            if (elements.vaultManagerSubview && !elements.vaultManagerSubview.hidden) {
                const backButton = elements.vaultManagerSubview.querySelector?.(".vault-subview-back");
                if (typeof backButton?.click === "function") {
                    backButton.click();
                    return true;
                }
            }
            if (state.vaultSnapshot !== null) {
                vaultController.closeVaultManager();
                return Boolean(elements.vaultModal.hidden);
            }
            return false;
        }
        const activeWorkspace = workspaceStore.getActiveWorkspace();
        const focusedId = activeWorkspace?.focusedWindowId ?? null;
        if (focusedId && tilingStage?.getWindowShell(focusedId)?.closeOverlayDrawers?.()) {
            return true;
        }
        const activeWorkspaceId =
            activeWorkspace?.id ?? workspaceStore.getActiveWorkspaceId?.() ?? null;
        if (
            activeWorkspaceId !== null &&
            typeof workspaceStore.getWorkspaceWindows === "function"
        ) {
            for (const record of workspaceStore.getWorkspaceWindows(activeWorkspaceId)) {
                if (record.windowId === focusedId) {
                    continue;
                }
                const shell = tilingStage?.getWindowShell?.(record.windowId) ?? null;
                if (
                    shell &&
                    !shell.root?.hidden &&
                    !shell.root?.classList?.contains?.("is-hidden-tile") &&
                    shell.closeOverlayDrawers?.()
                ) {
                    return true;
                }
            }
        }
        if (presentationController?.handleEscape?.()) {
            return true;
        }
        return false;
    };
}

/**
 * Creates a leak-free App Shell overlay controller managing modal dialogs and single-instance popovers.
 * @param {{ documentObject: Document, globalObject?: StratomiconGlobalObject, onModalStateChange?: () => void }} options Overlay options.
 * @returns {ShellOverlayController & { closePopover: () => void, closeTopModal: () => boolean }}
 */
export function createShellOverlayController(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const onModalStateChange =
        typeof options.onModalStateChange === "function" ? options.onModalStateChange : null;

    /** @type {Array<{ close: () => void, dialogElement: HTMLElement, ownerPluginId: string | null }>} */
    const activeModals = [];
    /** @type {{ close: (restoreFocus?: boolean) => void, ownerPluginId: string | null } | null} */
    let activePopover = null;

    const closeActivePopover = (restoreFocus = true) => {
        if (activePopover !== null) {
            const current = activePopover;
            activePopover = null;
            try {
                current.close(restoreFocus);
            } catch {
                // Isolate popover teardown failures.
            }
        }
    };

    const closeForOwner = (ownerPluginId) => {
        if (activePopover !== null && activePopover.ownerPluginId === ownerPluginId) {
            closeActivePopover();
        }
        for (const modal of [...activeModals]) {
            if (modal.ownerPluginId === ownerPluginId) {
                try {
                    modal.close();
                } catch {
                    // Isolate modal teardown failures.
                }
            }
        }
    };

    const mountModalBackdrop = (dialogElement, ownerPluginId, onDismiss) => {
        closeActivePopover();
        /** @type {HTMLElement | null} */
        let previousFocusElement = /** @type {HTMLElement | null} */ (
            documentObject.activeElement ?? null
        );
        dialogElement.tabIndex = -1;
        const backdrop = documentObject.createElement("div");
        backdrop.className = "shell-overlay-backdrop";
        backdrop.setAttribute("role", "dialog");
        backdrop.setAttribute("aria-modal", "true");
        const titleElement = dialogElement.querySelector?.(".shell-dialog-title") ?? null;
        if (titleElement) {
            if (!titleElement.id) {
                titleElement.id = createOverlayElementId("shell-dialog-title");
            }
            backdrop.setAttribute("aria-labelledby", titleElement.id);
        }
        backdrop.appendChild(dialogElement);
        if (documentObject.body) {
            documentObject.body.appendChild(backdrop);
        }

        let closed = false;
        const close = () => {
            if (closed) {
                return;
            }
            closed = true;
            try {
                if (typeof onDismiss === "function") {
                    onDismiss();
                }
            } catch {
                // Isolate modal dismiss and cleanup failures.
            } finally {
                backdrop.removeEventListener("mousedown", handleBackdropMouseDown);
                documentObject.removeEventListener("keydown", handleKeyDown, true);
                const wasTopModal = activeModals[activeModals.length - 1] === record;
                const modalIndex = activeModals.indexOf(record);
                if (modalIndex !== -1) {
                    activeModals.splice(modalIndex, 1);
                }
                if (backdrop.parentNode) {
                    backdrop.parentNode.removeChild(backdrop);
                }
                onModalStateChange?.();
                const restoreTarget = previousFocusElement;
                previousFocusElement = null;
                if (wasTopModal) {
                    if (activeModals.length === 0) {
                        restoreFocusSafely(restoreTarget);
                    } else {
                        const nextTopDialog = activeModals[activeModals.length - 1].dialogElement;
                        if (
                            !restoreTarget ||
                            !nextTopDialog.contains?.(restoreTarget) ||
                            !restoreFocusSafely(restoreTarget)
                        ) {
                            focusModalDialog(nextTopDialog);
                        }
                    }
                }
            }
        };

        const handleBackdropMouseDown = (event) => {
            if (event.target === backdrop) {
                close();
            }
        };
        const handleKeyDown = (event) => {
            if (event.defaultPrevented) {
                return;
            }
            if (activeModals[activeModals.length - 1] !== record) {
                return;
            }
            if (event.key === "Escape") {
                if (activePopover !== null) {
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                close();
                return;
            }
            if (event.key === "Tab") {
                const focusable = collectFocusableElements(dialogElement);
                if (focusable.length === 0) {
                    event.preventDefault();
                    dialogElement.focus?.();
                    return;
                }
                const firstElement = focusable[0];
                const lastElement = focusable[focusable.length - 1];
                const activeElement = documentObject.activeElement;
                if (event.shiftKey) {
                    if (activeElement === firstElement || !dialogElement.contains(activeElement)) {
                        event.preventDefault();
                        lastElement.focus?.();
                    }
                } else if (activeElement === lastElement || !dialogElement.contains(activeElement)) {
                    event.preventDefault();
                    firstElement.focus?.();
                }
            }
        };

        const record = { close, dialogElement, ownerPluginId };
        activeModals.push(record);
        onModalStateChange?.();
        backdrop.addEventListener("mousedown", handleBackdropMouseDown);
        documentObject.addEventListener("keydown", handleKeyDown, true);
        return close;
    };

    /**
     * @param {ShellDialogSpec} spec
     * @param {string | null} [ownerPluginId]
     * @returns {Promise<boolean>}
     */
    const showConfirm = (spec, ownerPluginId = null) =>
        new Promise((resolve) => {
            let settled = false;
            const finish = (accepted) => {
                if (settled) {
                    return;
                }
                settled = true;
                resolve(Boolean(accepted));
            };

            const refs = buildConfirmDialogElement(documentObject, spec);
            const close = mountModalBackdrop(refs.dialog, ownerPluginId, () => finish(false));
            refs.cancelButton.addEventListener("click", () => {
                finish(false);
                close();
            });
            refs.confirmButton.addEventListener("click", () => {
                finish(true);
                close();
            });
            if (typeof refs.confirmButton.focus === "function") {
                refs.confirmButton.focus();
            }
        });

    /**
     * @param {ShellPromptSpec} spec
     * @param {string | null} [ownerPluginId]
     * @returns {Promise<string | null>}
     */
    const showPrompt = (spec, ownerPluginId = null) =>
        new Promise((resolve) => {
            let settled = false;
            const finish = (value) => {
                if (settled) {
                    return;
                }
                settled = true;
                resolve(value);
            };

            const refs = buildPromptDialogElement(documentObject, spec);
            const close = mountModalBackdrop(refs.dialog, ownerPluginId, () => finish(null));

            const clearValidationError = () => {
                refs.errorNode.textContent = "";
                refs.errorNode.hidden = true;
                refs.input.classList.remove("input-invalid");
                refs.input.removeAttribute("aria-invalid");
                refs.input.removeAttribute("aria-describedby");
            };

            const submit = () => {
                const candidate = refs.input.value.trim();
                /** @type {string | null} */
                let errorText = null;
                if (typeof spec?.validate === "function") {
                    try {
                        errorText = spec.validate(candidate);
                    } catch (error) {
                        errorText =
                            error instanceof Error && error.message.length > 0
                                ? error.message
                                : "Validation failed.";
                    }
                }
                if (typeof errorText === "string" && errorText.length > 0) {
                    refs.errorNode.textContent = errorText;
                    refs.errorNode.hidden = false;
                    refs.input.classList.add("input-invalid");
                    refs.input.setAttribute("aria-invalid", "true");
                    if (refs.errorNode.id) {
                        refs.input.setAttribute("aria-describedby", refs.errorNode.id);
                    }
                    if (typeof refs.input.focus === "function") {
                        refs.input.focus();
                    }
                    return;
                }
                clearValidationError();
                finish(candidate);
                close();
            };

            refs.cancelButton.addEventListener("click", () => {
                finish(null);
                close();
            });
            refs.confirmButton.addEventListener("click", submit);
            refs.input.addEventListener("input", () => {
                if (!refs.errorNode.hidden || refs.input.classList.contains("input-invalid")) {
                    clearValidationError();
                }
            });
            refs.input.addEventListener("keydown", (event) => {
                if (event.key === "Enter") {
                    event.preventDefault();
                    submit();
                }
            });

            if (typeof refs.input.focus === "function") {
                refs.input.focus();
            }
            selectPromptStemOrAll(refs.input, Boolean(spec?.selectStem));
        });

    /**
     * @param {ShellDialogSpec} spec
     * @param {string | null} [ownerPluginId]
     * @returns {{ close: () => void }}
     */
    const showDialog = (spec, ownerPluginId = null) => {
        const { bodyCleanup: initialCleanup, dialog } = buildCustomDialogElement(
            documentObject,
            spec
        );
        let bodyCleanup = initialCleanup;
        const runBodyCleanup = () => {
            if (typeof bodyCleanup === "function") {
                const cleanup = bodyCleanup;
                bodyCleanup = null;
                try {
                    cleanup();
                } catch {
                    // Isolate custom dialog cleanup failures.
                }
            }
        };

        const closeModal = mountModalBackdrop(dialog, ownerPluginId, runBodyCleanup);
        if (!dialog.contains(documentObject.activeElement)) {
            const focusable = collectFocusableElements(dialog);
            const initialTarget = focusable[0] ?? dialog;
            if (typeof initialTarget.focus === "function") {
                initialTarget.focus();
            }
        }
        return {
            close() {
                try {
                    runBodyCleanup();
                } finally {
                    closeModal();
                }
            },
        };
    };

    /**
     * @param {ShellPopoverSpec} spec
     * @param {string | null} [ownerPluginId]
     * @returns {{ close: () => void }}
     */
    const showPopover = (spec, ownerPluginId = null) => {
        closeActivePopover();
        if (!spec || !spec.anchor || typeof spec.mount !== "function") {
            return { close() {} };
        }

        const preferredPlacement = spec.placement === "top" ? "top" : "bottom";
        const preferredAlign = spec.align === "end" ? "end" : "start";
        /** @type {HTMLElement | null} */
        let previousFocusElement = /** @type {HTMLElement | null} */ (
            documentObject.activeElement ?? null
        );

        const popover = documentObject.createElement("div");
        popover.className = "shell-popover";
        popover.setAttribute("role", "menu");
        popover.setAttribute("aria-label", String(spec.ariaLabel ?? "Popover"));

        let closed = false;
        /** @type {(() => void) | null} */
        let mountCleanup = null;
        /** @type {number | null} */
        let scrollRafId = null;

        const cancelScrollFrame = () => {
            if (scrollRafId !== null && typeof globalObject.cancelAnimationFrame === "function") {
                globalObject.cancelAnimationFrame(scrollRafId);
            }
            scrollRafId = null;
        };

        const handleOutsideMouseDown = (event) => {
            const target = event.target;
            if (!popover.contains(target) && !spec.anchor.contains(target)) {
                close();
            }
        };
        const handleKeyDown = (event) => {
            if (event.defaultPrevented) {
                return;
            }
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                close();
            }
        };
        const handleWindowDismiss = () => {
            close();
        };
        const syncPopoverForScroll = () => {
            scrollRafId = null;
            if (closed) {
                return;
            }
            if (spec.anchor.isConnected === false || !spec.anchor.parentNode) {
                close();
                return;
            }
            const anchorRect =
                typeof spec.anchor.getBoundingClientRect === "function"
                    ? spec.anchor.getBoundingClientRect()
                    : null;
            if (isPopoverAnchorRectOutsideViewport(anchorRect, globalObject)) {
                close();
                return;
            }
            positionShellPopover(
                popover,
                spec.anchor,
                preferredPlacement,
                preferredAlign,
                globalObject,
                anchorRect
            );
        };
        const handleCaptureScroll = (event) => {
            if (closed) {
                return;
            }
            const scrollTarget = /** @type {Node | null} */ (event?.target ?? null);
            if (scrollTarget !== null && popover.contains(scrollTarget)) {
                return;
            }
            if (spec.anchor.isConnected === false || !spec.anchor.parentNode) {
                close();
                return;
            }
            const isDocumentOrAncestor =
                scrollTarget === null ||
                scrollTarget === documentObject ||
                scrollTarget === documentObject.documentElement ||
                scrollTarget === documentObject.body ||
                (typeof (/** @type {any} */ (scrollTarget).contains) === "function" &&
                    /** @type {any} */ (scrollTarget).contains(spec.anchor));
            if (!isDocumentOrAncestor) {
                return;
            }
            if (typeof globalObject.requestAnimationFrame === "function") {
                if (scrollRafId === null) {
                    scrollRafId = globalObject.requestAnimationFrame(syncPopoverForScroll);
                }
                return;
            }
            syncPopoverForScroll();
        };

        const closeInternal = (restoreFocus = true) => {
            if (closed) {
                return;
            }
            closed = true;
            cancelScrollFrame();
            try {
                if (typeof mountCleanup === "function") {
                    const cleanup = mountCleanup;
                    mountCleanup = null;
                    cleanup();
                }
            } catch {
                // Isolate popover cleanup failures.
            } finally {
                if (activePopover && activePopover.close === closeInternal) {
                    activePopover = null;
                }
                documentObject.removeEventListener("mousedown", handleOutsideMouseDown, true);
                documentObject.removeEventListener("keydown", handleKeyDown, true);
                documentObject.removeEventListener("scroll", handleCaptureScroll, true);
                if (typeof globalObject.removeEventListener === "function") {
                    globalObject.removeEventListener("resize", handleWindowDismiss);
                    globalObject.removeEventListener("blur", handleWindowDismiss);
                }
                if (popover.parentNode) {
                    popover.parentNode.removeChild(popover);
                }
                const restoreTarget = previousFocusElement;
                previousFocusElement = null;
                if (restoreFocus && restoreTarget !== null) {
                    restoreFocusSafely(restoreTarget);
                }
            }
        };
        const close = () => closeInternal(true);

        /** @type {(() => void) | void | null} */
        let returned = null;
        try {
            returned = spec.mount(popover, close);
        } catch {
            close();
            return { close };
        }
        mountCleanup = typeof returned === "function" ? returned : null;
        if (closed) {
            if (typeof mountCleanup === "function") {
                const cleanup = mountCleanup;
                mountCleanup = null;
                try {
                    cleanup();
                } catch {
                    // Isolate popover cleanup failures.
                }
            }
            return { close };
        }
        if (documentObject.body) {
            documentObject.body.appendChild(popover);
        }
        positionShellPopover(
            popover,
            spec.anchor,
            preferredPlacement,
            preferredAlign,
            globalObject
        );

        activePopover = { close: closeInternal, ownerPluginId };
        documentObject.addEventListener("mousedown", handleOutsideMouseDown, true);
        documentObject.addEventListener("keydown", handleKeyDown, true);
        documentObject.addEventListener("scroll", handleCaptureScroll, {
            capture: true,
            passive: true,
        });
        if (typeof globalObject.addEventListener === "function") {
            globalObject.addEventListener("resize", handleWindowDismiss);
            globalObject.addEventListener("blur", handleWindowDismiss);
        }
        return { close };
    };

    const closeTopModal = () => {
        const topModal = activeModals[activeModals.length - 1] ?? null;
        if (!topModal) {
            return false;
        }
        try {
            topModal.close();
        } catch {
            // Isolate top-modal teardown failures during back navigation.
        }
        return true;
    };

    return {
        closeForOwner,
        closePopover: () => closeActivePopover(true),
        closeTopModal,
        dispose() {
            closeActivePopover(false);
            for (const modal of [...activeModals]) {
                try {
                    modal.close();
                } catch {
                    // Isolate modal teardown failures on controller dispose.
                }
            }
            activeModals.length = 0;
            onModalStateChange?.();
        },
        isModalOpen() {
            return activeModals.length > 0;
        },
        isPopoverOpen() {
            return activePopover !== null;
        },
        showConfirm,
        showDialog,
        showPopover,
        showPrompt,
    };
}

/**
 * Builds the safe-DOM confirmation dialog element and action buttons.
 * @param {Document} documentObject DOM document factory.
 * @param {ShellDialogSpec} spec Confirmation dialog specification.
 * @returns {{ cancelButton: HTMLButtonElement, confirmButton: HTMLButtonElement, dialog: HTMLDivElement }}
 */
function buildConfirmDialogElement(documentObject, spec) {
    const dialog = documentObject.createElement("div");
    dialog.className = "shell-dialog shell-dialog-sm";

    const title = documentObject.createElement("h3");
    title.className = "shell-dialog-title";
    title.textContent = String(spec?.title ?? "Confirm");

    const message = documentObject.createElement("p");
    message.className = "shell-dialog-message";
    message.textContent = typeof spec?.body === "string" ? spec.body : "";

    const actions = documentObject.createElement("div");
    actions.className = "shell-dialog-actions";

    const cancelButton = documentObject.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "shell-dialog-btn";
    cancelButton.setAttribute("data-shell-dialog-cancel", "true");
    cancelButton.textContent = spec?.cancelLabel ?? "Cancel";

    const confirmButton = documentObject.createElement("button");
    confirmButton.type = "button";
    confirmButton.className = spec?.confirmDanger
        ? "shell-dialog-btn shell-dialog-btn-danger"
        : "shell-dialog-btn shell-dialog-btn-primary";
    confirmButton.setAttribute("data-shell-dialog-confirm", "true");
    confirmButton.textContent = spec?.confirmLabel ?? "Confirm";

    actions.append(cancelButton, confirmButton);
    dialog.append(title, message, actions);
    return { cancelButton, confirmButton, dialog };
}

/**
 * Builds the safe-DOM custom dialog container, mounting its optional body callback or string.
 * @param {Document} documentObject DOM document factory.
 * @param {ShellDialogSpec} spec Custom dialog specification.
 * @returns {{ bodyCleanup: (() => void) | null, dialog: HTMLDivElement }}
 */
function buildCustomDialogElement(documentObject, spec) {
    const widthToken = spec?.width === "sm" || spec?.width === "lg" ? spec.width : "md";
    const dialog = documentObject.createElement("div");
    dialog.className = `shell-dialog shell-dialog-${widthToken}`;

    const header = documentObject.createElement("div");
    header.className = "shell-dialog-header";
    const heading = documentObject.createElement("h3");
    heading.className = "shell-dialog-title";
    heading.textContent = String(spec?.title ?? "");
    const hint = documentObject.createElement("span");
    hint.className = "shell-dialog-hint";
    hint.textContent = "Escape closes";
    header.append(heading, hint);

    const bodyHost = documentObject.createElement("div");
    bodyHost.className = "shell-dialog-body";
    dialog.append(header, bodyHost);

    /** @type {(() => void) | null} */
    let bodyCleanup = null;
    if (typeof spec?.body === "function") {
        try {
            const returned = spec.body(bodyHost);
            bodyCleanup = typeof returned === "function" ? returned : null;
        } catch (error) {
            bodyCleanup = null;
            const errorNode = documentObject.createElement("p");
            errorNode.className = "shell-dialog-error";
            errorNode.textContent =
                error instanceof Error && error.message.length > 0
                    ? error.message
                    : "Dialog content failed to load.";
            bodyHost.replaceChildren(errorNode);
        }
    } else if (typeof spec?.body === "string") {
        bodyHost.textContent = spec.body;
    }
    return { bodyCleanup, dialog };
}

/**
 * Builds the safe-DOM prompt dialog element with text input and inline error container.
 * @param {Document} documentObject DOM document factory.
 * @param {ShellPromptSpec} spec Prompt dialog specification.
 * @returns {{ cancelButton: HTMLButtonElement, confirmButton: HTMLButtonElement, dialog: HTMLDivElement, errorNode: HTMLDivElement, input: HTMLInputElement }}
 */
function buildPromptDialogElement(documentObject, spec) {
    const dialog = documentObject.createElement("div");
    dialog.className = "shell-dialog shell-dialog-sm";

    const title = documentObject.createElement("h3");
    title.className = "shell-dialog-title";
    title.textContent = String(spec?.title ?? "Enter value");

    const input = documentObject.createElement("input");
    input.type = "text";
    input.className = "shell-dialog-input";
    input.setAttribute("aria-label", String(spec?.label ?? spec?.title ?? "Input"));
    input.setAttribute("data-shell-prompt-input", "true");
    input.placeholder = String(spec?.placeholder ?? "");
    input.value = String(spec?.defaultValue ?? "");

    const errorNode = documentObject.createElement("div");
    errorNode.id = createOverlayElementId("shell-prompt-error");
    errorNode.className = "shell-dialog-error";
    errorNode.setAttribute("role", "alert");
    errorNode.hidden = true;

    const actions = documentObject.createElement("div");
    actions.className = "shell-dialog-actions";

    const cancelButton = documentObject.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "shell-dialog-btn";
    cancelButton.setAttribute("data-shell-dialog-cancel", "true");
    cancelButton.textContent = "Cancel";

    const confirmButton = documentObject.createElement("button");
    confirmButton.type = "button";
    confirmButton.className = "shell-dialog-btn shell-dialog-btn-primary";
    confirmButton.setAttribute("data-shell-dialog-confirm", "true");
    confirmButton.textContent = spec?.confirmLabel ?? "Confirm";

    actions.append(cancelButton, confirmButton);
    dialog.append(title, input, errorNode, actions);
    return { cancelButton, confirmButton, dialog, errorNode, input };
}

/**
 * Generates a unique DOM ID for overlay dialog titles and validation error messages.
 * @param {string} prefix Element ID prefix.
 * @returns {string}
 */
function createOverlayElementId(prefix) {
    OVERLAY_ELEMENT_ID_COUNTER.nextId += 1;
    return `${prefix}-${OVERLAY_ELEMENT_ID_COUNTER.nextId}`;
}

/**
 * Focuses the first tab-focusable element inside `dialogElement`, falling back to `dialogElement`.
 * @param {HTMLElement} dialogElement Active modal dialog container.
 */
function focusModalDialog(dialogElement) {
    const focusable = collectFocusableElements(dialogElement);
    const target = focusable[0] ?? dialogElement;
    if (!restoreFocusSafely(target)) {
        dialogElement.focus?.();
    }
}

/**
 * Returns true when `rect` has scrolled completely outside the visible viewport.
 * @param {DOMRect | null | undefined} rect Measured anchor bounding rect.
 * @param {StratomiconGlobalObject} globalObject Window or global scope.
 * @returns {boolean}
 */
function isPopoverAnchorRectOutsideViewport(rect, globalObject) {
    if (
        !rect ||
        !Number.isFinite(rect.top) ||
        !Number.isFinite(rect.bottom) ||
        !Number.isFinite(rect.left) ||
        !Number.isFinite(rect.right)
    ) {
        return false;
    }
    const rawInnerWidth = globalObject.innerWidth;
    const rawInnerHeight = globalObject.innerHeight;
    const viewportWidth =
        typeof rawInnerWidth === "number" && Number.isFinite(rawInnerWidth) ? rawInnerWidth : 1200;
    const viewportHeight =
        typeof rawInnerHeight === "number" && Number.isFinite(rawInnerHeight) ? rawInnerHeight : 800;
    return (
        rect.bottom <= 0 ||
        rect.top >= viewportHeight ||
        rect.right <= 0 ||
        rect.left >= viewportWidth
    );
}

/**
 * Positions an anchored shell popover relative to `anchor` clamped within viewport edges.
 * @param {HTMLElement} popover Floating popover element.
 * @param {HTMLElement} anchor Trigger element.
 * @param {"top" | "bottom"} placement Preferred vertical placement.
 * @param {"start" | "end"} align Horizontal alignment relative to `anchor`.
 * @param {StratomiconGlobalObject} globalObject Window or global scope.
 * @param {DOMRect | null} [precomputedAnchorRect] Optional pre-read anchor rect to avoid double layout read.
 */
function positionShellPopover(
    popover,
    anchor,
    placement,
    align,
    globalObject,
    precomputedAnchorRect = null
) {
    const anchorRect =
        precomputedAnchorRect ??
        (typeof anchor.getBoundingClientRect === "function"
            ? anchor.getBoundingClientRect()
            : { bottom: 40, left: 16, right: 46, top: 10 });
    const popoverRect =
        typeof popover.getBoundingClientRect === "function"
            ? popover.getBoundingClientRect()
            : null;
    const width =
        popoverRect && Number.isFinite(popoverRect.width) && popoverRect.width > 0
            ? popoverRect.width
            : POPOVER_ESTIMATED_WIDTH_PX;
    const height =
        popoverRect && Number.isFinite(popoverRect.height) && popoverRect.height > 0
            ? popoverRect.height
            : POPOVER_ESTIMATED_HEIGHT_PX;
    const rawInnerWidth = globalObject.innerWidth;
    const rawInnerHeight = globalObject.innerHeight;
    const viewportWidth =
        typeof rawInnerWidth === "number" && Number.isFinite(rawInnerWidth) ? rawInnerWidth : 1200;
    const viewportHeight =
        typeof rawInnerHeight === "number" && Number.isFinite(rawInnerHeight) ? rawInnerHeight : 800;

    const rawLeft = align === "end" ? anchorRect.right - width : anchorRect.left;
    const rawTop =
        placement === "top"
            ? anchorRect.top - height - POPOVER_GAP_PX
            : anchorRect.bottom + POPOVER_GAP_PX;
    const clampedLeft = Math.max(
        POPOVER_MARGIN_PX,
        Math.min(rawLeft, Math.max(POPOVER_MARGIN_PX, viewportWidth - width - POPOVER_MARGIN_PX))
    );
    const clampedTop = Math.max(
        POPOVER_MARGIN_PX,
        Math.min(rawTop, Math.max(POPOVER_MARGIN_PX, viewportHeight - height - POPOVER_MARGIN_PX))
    );
    popover.style.left = `${Math.round(clampedLeft)}px`;
    popover.style.top = `${Math.round(clampedTop)}px`;
}

/**
 * Selects either the filename stem (excluding extension) or the entire prompt value.
 * @param {HTMLInputElement} input Prompt input element.
 * @param {boolean} selectStem Whether to stop selection before the final dot.
 */
function selectPromptStemOrAll(input, selectStem) {
    const value = input.value;
    if (selectStem && typeof input.setSelectionRange === "function") {
        const dotIndex = value.lastIndexOf(".");
        if (dotIndex > 0) {
            input.setSelectionRange(0, dotIndex);
            return;
        }
    }
    if (typeof input.select === "function") {
        input.select();
    }
}
