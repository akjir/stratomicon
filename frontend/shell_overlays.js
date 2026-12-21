// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shell-tracked Dialog, Confirm, Prompt, and anchored Popover controller owned by the App Shell.
 * Synchronizes automatically with `shell.isModalOpen()` and tears down plugin-owned overlays on unload.
 */

const POPOVER_ESTIMATED_HEIGHT_PX = 200;
const POPOVER_ESTIMATED_WIDTH_PX = 220;
const POPOVER_GAP_PX = 6;
const POPOVER_MARGIN_PX = 8;

/**
 * Creates a leak-free App Shell overlay controller managing modal dialogs and single-instance popovers.
 * @param {{ documentObject: Document, globalObject?: StratomiconGlobalObject }} options Overlay options.
 * @returns {ShellOverlayController}
 */
export function createShellOverlayController(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;

    /** @type {Array<{ close: () => void, ownerPluginId: string | null }>} */
    const activeModals = [];
    /** @type {{ close: () => void, ownerPluginId: string | null } | null} */
    let activePopover = null;

    const closeActivePopover = () => {
        if (activePopover !== null) {
            const current = activePopover;
            activePopover = null;
            current.close();
        }
    };

    const closeForOwner = (ownerPluginId) => {
        if (activePopover !== null && activePopover.ownerPluginId === ownerPluginId) {
            closeActivePopover();
        }
        for (const modal of [...activeModals]) {
            if (modal.ownerPluginId === ownerPluginId) {
                modal.close();
            }
        }
    };

    const mountModalBackdrop = (dialogElement, ownerPluginId, onDismiss) => {
        closeActivePopover();
        const backdrop = documentObject.createElement("div");
        backdrop.className = "shell-overlay-backdrop";
        backdrop.setAttribute("role", "dialog");
        backdrop.setAttribute("aria-modal", "true");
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
            backdrop.removeEventListener("mousedown", handleBackdropMouseDown);
            documentObject.removeEventListener("keydown", handleKeyDown, true);
            const modalIndex = activeModals.indexOf(record);
            if (modalIndex !== -1) {
                activeModals.splice(modalIndex, 1);
            }
            if (backdrop.parentNode) {
                backdrop.parentNode.removeChild(backdrop);
            }
            if (typeof onDismiss === "function") {
                onDismiss();
            }
        };

        const handleBackdropMouseDown = (event) => {
            if (event.target === backdrop) {
                close();
            }
        };
        const handleKeyDown = (event) => {
            if (event.key !== "Escape") {
                return;
            }
            if (activePopover !== null) {
                return;
            }
            if (activeModals[activeModals.length - 1] !== record) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            close();
        };

        const record = { close, ownerPluginId };
        activeModals.push(record);
        backdrop.addEventListener("mousedown", handleBackdropMouseDown);
        documentObject.addEventListener("keydown", handleKeyDown, true);
        return close;
    };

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

            const submit = () => {
                const candidate = refs.input.value.trim();
                const errorText =
                    typeof spec?.validate === "function" ? spec.validate(candidate) : null;
                if (typeof errorText === "string" && errorText.length > 0) {
                    refs.errorNode.textContent = errorText;
                    refs.errorNode.hidden = false;
                    if (typeof refs.input.focus === "function") {
                        refs.input.focus();
                    }
                    return;
                }
                finish(candidate);
                close();
            };

            refs.cancelButton.addEventListener("click", () => {
                finish(null);
                close();
            });
            refs.confirmButton.addEventListener("click", submit);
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
                cleanup();
            }
        };

        const closeModal = mountModalBackdrop(dialog, ownerPluginId, runBodyCleanup);
        return {
            close() {
                runBodyCleanup();
                closeModal();
            },
        };
    };

    const showPopover = (spec, ownerPluginId = null) => {
        closeActivePopover();
        if (!spec || !spec.anchor || typeof spec.mount !== "function") {
            return { close() {} };
        }

        const popover = documentObject.createElement("div");
        popover.className = "shell-popover";
        popover.setAttribute("role", "menu");
        popover.setAttribute("aria-label", String(spec.ariaLabel ?? "Popover"));

        let closed = false;
        let mountCleanup = null;

        const handleOutsideMouseDown = (event) => {
            const target = event.target;
            if (!popover.contains(target) && !spec.anchor.contains(target)) {
                close();
            }
        };
        const handleKeyDown = (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                close();
            }
        };

        const close = () => {
            if (closed) {
                return;
            }
            closed = true;
            if (activePopover && activePopover.close === close) {
                activePopover = null;
            }
            documentObject.removeEventListener("mousedown", handleOutsideMouseDown, true);
            documentObject.removeEventListener("keydown", handleKeyDown, true);
            if (typeof mountCleanup === "function") {
                const cleanup = mountCleanup;
                mountCleanup = null;
                cleanup();
            }
            if (popover.parentNode) {
                popover.parentNode.removeChild(popover);
            }
        };

        const returned = spec.mount(popover, close);
        mountCleanup = typeof returned === "function" ? returned : null;
        if (closed) {
            if (typeof mountCleanup === "function") {
                const cleanup = mountCleanup;
                mountCleanup = null;
                cleanup();
            }
            return { close };
        }
        if (documentObject.body) {
            documentObject.body.appendChild(popover);
        }
        positionShellPopover(
            popover,
            spec.anchor,
            spec.placement === "top" ? "top" : "bottom",
            spec.align === "end" ? "end" : "start",
            globalObject
        );

        activePopover = { close, ownerPluginId };
        documentObject.addEventListener("mousedown", handleOutsideMouseDown, true);
        documentObject.addEventListener("keydown", handleKeyDown, true);
        return { close };
    };

    return {
        closeForOwner,
        dispose() {
            closeActivePopover();
            for (const modal of [...activeModals]) {
                modal.close();
            }
            activeModals.length = 0;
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

    let bodyCleanup = null;
    if (typeof spec?.body === "function") {
        const returned = spec.body(bodyHost);
        bodyCleanup = typeof returned === "function" ? returned : null;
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
    errorNode.className = "shell-dialog-error";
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
 * Positions an anchored shell popover relative to `anchor` clamped within viewport edges.
 * @param {HTMLElement} popover Floating popover element.
 * @param {HTMLElement} anchor Trigger element.
 * @param {"top" | "bottom"} placement Preferred vertical placement.
 * @param {"start" | "end"} align Horizontal alignment relative to `anchor`.
 * @param {StratomiconGlobalObject} globalObject Window or global scope.
 */
function positionShellPopover(popover, anchor, placement, align, globalObject) {
    const anchorRect =
        typeof anchor.getBoundingClientRect === "function"
            ? anchor.getBoundingClientRect()
            : { bottom: 40, left: 16, right: 46, top: 10 };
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
    const viewportWidth = Number.isFinite(globalObject.innerWidth) ? globalObject.innerWidth : 1200;
    const viewportHeight = Number.isFinite(globalObject.innerHeight) ? globalObject.innerHeight : 800;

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
