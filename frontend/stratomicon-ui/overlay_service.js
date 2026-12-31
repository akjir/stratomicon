// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unified Dialog, Choice, Prompt, Confirm, Anchored Popover, and Keyboard Shortcuts overlay
 * service. Delegates to Stratomicon Shell API primitives when supplied (`options.shell`) and
 * provides a `STRAT-UI`-compliant safe-DOM fallback when `shell` is absent (for example in
 * `.nom` block handlers or file-handler Web Components).
 */

import { createElement } from "./dom_helpers.js";
import {
    buildChoiceContent,
    buildConfirmDialog,
    buildPromptDialog,
    buildShortcutsList,
    collectModalFocusableElements,
    normalizeDialogWidth,
    positionPopover,
    restoreElementFocusSafely,
    selectInputStemOrAll,
} from "./overlay_builders.js";

/**
 * Creates a leak-free overlay controller for dialogs, choices, prompts, confirmations, and popovers.
 * @param {UiOverlayServiceOptions} options Overlay controller dependencies (`shell` is optional).
 * @returns {UiOverlayService}
 */
export function createOverlayService(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const shell = options.shell ?? {};
    const delegateValidatedPrompt =
        /** @type {{ delegateValidatedPrompt?: boolean }} */ (options).delegateValidatedPrompt !==
        false;

    /** @type {Set<() => void>} */
    const activeModalClosers = new Set();
    /** @type {(() => void) | null} */
    let activePopoverClose = null;
    let disposed = false;
    let nextDialogTitleId = 0;
    let pendingDelegatedModalCount = 0;

    const closeActivePopover = () => {
        if (activePopoverClose !== null) {
            const closer = activePopoverClose;
            activePopoverClose = null;
            closer();
        }
    };

    const closeAllModals = () => {
        for (const closer of [...activeModalClosers]) {
            closer();
        }
        activeModalClosers.clear();
    };

    const trackDelegatedModal = (invokeModal) => {
        pendingDelegatedModalCount += 1;
        let promise;
        try {
            promise = Promise.resolve(invokeModal());
        } catch (error) {
            pendingDelegatedModalCount = Math.max(0, pendingDelegatedModalCount - 1);
            return Promise.reject(error);
        }
        return promise.finally(() => {
            pendingDelegatedModalCount = Math.max(0, pendingDelegatedModalCount - 1);
        });
    };

    const openLocalModal = (dialogElement, onDismiss) => {
        closeActivePopover();
        const previouslyFocusedElement = /** @type {HTMLElement | null} */ (
            documentObject.activeElement ?? null
        );
        const modalController = new AbortController();
        if (dialogElement.getAttribute?.("tabindex") === null) {
            dialogElement.tabIndex = -1;
        }
        const backdrop = createElement(documentObject, "div", {
            attrs: { "aria-modal": "true", role: "dialog" },
            className: "skit-modal-backdrop",
        });
        const titleElement = dialogElement.querySelector?.(".skit-dialog-title") ?? null;
        if (titleElement !== null) {
            const existingId = titleElement.getAttribute?.("id") || titleElement.id || "";
            const titleId =
                typeof existingId === "string" && existingId.length > 0
                    ? existingId
                    : `skit-dialog-title-${++nextDialogTitleId}`;
            titleElement.id = titleId;
            backdrop.setAttribute("aria-labelledby", titleId);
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
            modalController.abort();
            activeModalClosers.delete(close);
            if (backdrop.parentNode) {
                backdrop.parentNode.removeChild(backdrop);
            }
            restoreElementFocusSafely(previouslyFocusedElement);
            onDismiss?.();
        };

        backdrop.addEventListener(
            "mousedown",
            (event) => {
                if (event.target === backdrop) {
                    close();
                }
            },
            { signal: modalController.signal }
        );
        documentObject.addEventListener(
            "keydown",
            (event) => {
                if (
                    event.defaultPrevented ||
                    activePopoverClose !== null ||
                    !isTopMostModal(activeModalClosers, close)
                ) {
                    return;
                }
                if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    event.stopImmediatePropagation?.();
                    close();
                    return;
                }
                if (event.key === "Tab") {
                    const focusable = collectModalFocusableElements(dialogElement);
                    if (focusable.length === 0) {
                        event.preventDefault();
                        dialogElement.focus?.();
                        return;
                    }
                    const firstElement = focusable[0];
                    const lastElement = focusable[focusable.length - 1];
                    const activeElement = /** @type {Node | null} */ (
                        documentObject.activeElement ?? null
                    );
                    const insideDialog = dialogElement.contains?.(activeElement) ?? false;
                    if (event.shiftKey) {
                        if (activeElement === firstElement || !insideDialog) {
                            event.preventDefault();
                            lastElement.focus?.();
                        }
                    } else if (activeElement === lastElement || !insideDialog) {
                        event.preventDefault();
                        firstElement.focus?.();
                    }
                }
            },
            { capture: true, signal: modalController.signal }
        );

        activeModalClosers.add(close);
        return { close, signal: modalController.signal };
    };

    const showCustomModal = (spec) => {
        if (disposed || !spec || typeof spec !== "object") {
            return { close() {} };
        }
        closeActivePopover();
        const widthToken = normalizeDialogWidth(spec.width);
        if (typeof shell.showDialog === "function") {
            return openDelegatedModal(shell, { ...spec, width: widthToken }, activeModalClosers);
        }

        const dialog = createElement(documentObject, "div", {
            className: `skit-dialog skit-dialog-${widthToken}`,
        });
        const header = createElement(documentObject, "div", { className: "skit-dialog-header" });
        header.append(
            createElement(documentObject, "h3", {
                className: "skit-dialog-title",
                textContent: String(spec.title ?? ""),
            }),
            createElement(documentObject, "span", {
                className: "skit-dialog-hint",
                textContent: "Escape closes",
            })
        );
        const bodyHost = createElement(documentObject, "div", { className: "skit-dialog-body" });
        dialog.append(header, bodyHost);

        /** @type {(() => void) | null} */
        let bodyCleanup = null;
        let closedDuringMount = false;
        const runBodyCleanup = () => {
            closedDuringMount = true;
            if (typeof bodyCleanup === "function") {
                const cleanup = bodyCleanup;
                bodyCleanup = null;
                cleanup();
            }
        };

        const modal = openLocalModal(dialog, runBodyCleanup);
        try {
            if (typeof spec.body === "function") {
                bodyCleanup = spec.body(bodyHost) ?? null;
            } else if (typeof spec.body === "string") {
                bodyHost.textContent = spec.body;
            }
        } catch (error) {
            modal.close();
            throw error;
        }
        if (closedDuringMount) {
            if (typeof bodyCleanup === "function") {
                const cleanup = bodyCleanup;
                bodyCleanup = null;
                cleanup();
            }
        } else {
            const activeElement = /** @type {Node | null} */ (documentObject.activeElement ?? null);
            const alreadyInsideDialog =
                activeElement !== null && (dialog.contains?.(activeElement) ?? false);
            if (!alreadyInsideDialog) {
                const focusable = collectModalFocusableElements(dialog);
                const initialTarget = focusable[0] ?? dialog;
                initialTarget.focus?.();
            }
        }
        return {
            close() {
                modal.close();
            },
        };
    };

    const choose = (spec) => {
        if (disposed || !spec || typeof spec !== "object") {
            return Promise.resolve(null);
        }
        return new Promise((resolve) => {
            let settled = false;
            const finish = (outcome) => {
                if (settled) {
                    return;
                }
                settled = true;
                resolve(outcome);
            };

            /** @type {HTMLButtonElement | null} */
            let defaultFocusButton = null;
            let bodyMounted = false;
            let pendingClose = false;
            /** @type {(() => void) | null} */
            let closeDialog = null;

            const mountChoiceContent = (container) => {
                bodyMounted = true;
                const refs = buildChoiceContent(documentObject, spec, (actionId, applyToAll) => {
                    finish({ actionId, applyToAll });
                    if (closeDialog !== null) {
                        closeDialog();
                    } else {
                        pendingClose = true;
                    }
                });
                defaultFocusButton = refs.defaultButton;
                container.replaceChildren(refs.root);
                return () => {
                    refs.cleanup();
                    finish(null);
                };
            };

            const handle = showCustomModal({
                body: mountChoiceContent,
                title: spec.title,
                width: normalizeDialogWidth(spec.width),
            });
            closeDialog = () => handle.close();
            if (pendingClose) {
                pendingClose = false;
                closeDialog();
                return;
            }
            if (!bodyMounted) {
                finish(null);
                return;
            }
            const focusButton = /** @type {HTMLButtonElement | null} */ (defaultFocusButton);
            if (focusButton && typeof focusButton.focus === "function") {
                focusButton.focus();
            }
        });
    };

    const confirm = (spec) => {
        if (disposed) {
            return Promise.resolve(false);
        }
        closeActivePopover();
        if (typeof shell.showConfirm === "function") {
            const showConfirm = shell.showConfirm;
            return trackDelegatedModal(() => showConfirm.call(shell, spec));
        }
        return openLocalConfirm(documentObject, spec, openLocalModal);
    };

    const prompt = (spec) => {
        if (disposed) {
            return Promise.resolve(null);
        }
        closeActivePopover();
        if (
            typeof shell.showPrompt === "function" &&
            (delegateValidatedPrompt || typeof spec?.validate !== "function")
        ) {
            const showPrompt = shell.showPrompt;
            return trackDelegatedModal(() => showPrompt.call(shell, spec));
        }
        return openLocalPrompt(documentObject, spec, openLocalModal);
    };

    const showPopover = (spec) => {
        if (disposed || !spec || typeof spec.mount !== "function") {
            return { close() {} };
        }
        closeActivePopover();
        if (typeof shell.showPopover === "function") {
            return openDelegatedPopover(
                shell,
                spec,
                () => activePopoverClose,
                (nextCloser) => {
                    activePopoverClose = nextCloser;
                }
            );
        }
        return openLocalPopover(
            documentObject,
            globalObject,
            spec,
            () => activePopoverClose,
            (nextCloser) => {
                activePopoverClose = nextCloser;
            }
        );
    };

    return {
        choose,
        closeAll() {
            closeActivePopover();
            closeAllModals();
        },
        closePopover: closeActivePopover,
        confirm,
        dispose() {
            disposed = true;
            closeActivePopover();
            closeAllModals();
        },
        isModalOpen() {
            return !disposed && (activeModalClosers.size > 0 || pendingDelegatedModalCount > 0);
        },
        isPopoverOpen() {
            return !disposed && activePopoverClose !== null;
        },
        prompt,
        showCustomModal,
        showPopover,
        showShortcutsModal(title, sections) {
            return showCustomModal({
                body(container) {
                    container.appendChild(buildShortcutsList(documentObject, sections));
                },
                title,
                width: "lg",
            });
        },
    };
}

/**
 * Returns true when `closer` is the top-most (most recently opened) modal in `activeModalClosers`.
 * @param {Set<() => void>} activeModalClosers Active modal closer set in open order.
 * @param {() => void} closer Candidate modal closer.
 * @returns {boolean}
 */
function isTopMostModal(activeModalClosers, closer) {
    /** @type {(() => void) | null} */
    let topMostCloser = null;
    for (const candidate of activeModalClosers) {
        topMostCloser = candidate;
    }
    return topMostCloser === closer;
}

/**
 * Opens a Shell-delegated custom dialog with deterministic mount and synchronous-dismiss tracking.
 * @param {Partial<ShellPluginApi>} shell Host shell API.
 * @param {ShellDialogSpec} spec Dialog specification.
 * @param {Set<() => void>} activeModalClosers Active modal closer registry.
 * @returns {{ close: () => void }}
 */
function openDelegatedModal(shell, spec, activeModalClosers) {
    const showDialog = shell.showDialog;
    if (typeof showDialog !== "function") {
        return { close() {} };
    }
    /** @type {(() => void) | null} */
    let closeRef = null;
    let closed = false;
    let dismissed = false;
    let mounted = false;

    const mountBody = (container) => {
        mounted = true;
        /** @type {(() => void) | null} */
        let userCleanup = null;
        if (typeof spec.body === "function") {
            const rawCleanup = spec.body(container);
            userCleanup = typeof rawCleanup === "function" ? rawCleanup : null;
        } else if (spec.body !== undefined && spec.body !== null) {
            container.textContent = String(spec.body);
        }
        return () => {
            closed = true;
            dismissed = true;
            if (closeRef !== null) {
                activeModalClosers.delete(closeRef);
            }
            if (typeof userCleanup === "function") {
                const cleanup = userCleanup;
                userCleanup = null;
                cleanup();
            }
        };
    };

    const handle = showDialog.call(shell, { ...spec, body: mountBody });
    if (!mounted || dismissed) {
        return { close() {} };
    }
    const close = () => {
        if (closed) {
            return;
        }
        closed = true;
        activeModalClosers.delete(close);
        handle?.close?.();
    };
    closeRef = close;
    activeModalClosers.add(close);
    return { close };
}

/**
 * Opens a Shell-delegated popover with stale-handle isolation and synchronous-dismiss tracking.
 * @param {Partial<ShellPluginApi>} shell Host shell API.
 * @param {ShellPopoverSpec} spec Popover specification.
 * @param {() => (() => void) | null} getActivePopoverClose Reader for current active popover closer.
 * @param {(nextCloser: (() => void) | null) => void} setActivePopoverClose Writer for active popover closer.
 * @returns {{ close: () => void }}
 */
function openDelegatedPopover(shell, spec, getActivePopoverClose, setActivePopoverClose) {
    const showPopover = shell.showPopover;
    if (typeof showPopover !== "function") {
        return { close() {} };
    }
    /** @type {(() => void) | null} */
    let closeRef = null;
    let closed = false;
    let dismissed = false;
    let mounted = false;

    const mountPopover = (container, shellClose) => {
        mounted = true;
        /** @type {(() => void) | null} */
        let userCleanup = null;
        const wrappedShellClose = () => {
            closed = true;
            dismissed = true;
            if (getActivePopoverClose() === closeRef) {
                setActivePopoverClose(null);
            }
            shellClose?.();
        };
        const rawCleanup = spec.mount(container, wrappedShellClose);
        userCleanup = typeof rawCleanup === "function" ? rawCleanup : null;
        if (dismissed && typeof userCleanup === "function") {
            const cleanup = userCleanup;
            userCleanup = null;
            cleanup();
        }
        return () => {
            closed = true;
            dismissed = true;
            if (getActivePopoverClose() === closeRef) {
                setActivePopoverClose(null);
            }
            if (typeof userCleanup === "function") {
                const cleanup = userCleanup;
                userCleanup = null;
                cleanup();
            }
        };
    };

    const handle = showPopover.call(shell, { ...spec, mount: mountPopover });
    if (!mounted || dismissed) {
        return { close() {} };
    }
    const close = () => {
        if (closed) {
            return;
        }
        closed = true;
        if (getActivePopoverClose() === close) {
            setActivePopoverClose(null);
        }
        handle?.close?.();
    };
    closeRef = close;
    setActivePopoverClose(close);
    return { close };
}

/**
 * Runs the safe-DOM fallback confirmation modal with `AbortSignal`-scoped listeners.
 * @param {Document} documentObject DOM document factory.
 * @param {ShellDialogSpec} spec Confirmation specification.
 * @param {(dialogElement: HTMLElement, onDismiss: () => void) => { close: () => void, signal: AbortSignal }} openLocalModal Local modal mounter.
 * @returns {Promise<boolean>}
 */
function openLocalConfirm(documentObject, spec, openLocalModal) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (accepted) => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(accepted);
        };
        const refs = buildConfirmDialog(documentObject, spec);
        const modal = openLocalModal(refs.dialog, () => finish(false));

        refs.cancelButton.addEventListener(
            "click",
            () => {
                finish(false);
                modal.close();
            },
            { signal: modal.signal }
        );
        refs.confirmButton.addEventListener(
            "click",
            () => {
                finish(true);
                modal.close();
            },
            { signal: modal.signal }
        );
        if (typeof refs.confirmButton.focus === "function") {
            refs.confirmButton.focus();
        }
    });
}

/**
 * Runs the safe-DOM fallback anchored popover matching `shell/overlays.js` `"bottom"` default placement.
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any>} globalObject Global viewport metrics object.
 * @param {ShellPopoverSpec} spec Popover specification.
 * @param {() => (() => void) | null} getActivePopoverClose Reader for active popover closer.
 * @param {(nextCloser: (() => void) | null) => void} setActivePopoverClose Writer for active popover closer.
 * @returns {{ close: () => void }}
 */
function openLocalPopover(
    documentObject,
    globalObject,
    spec,
    getActivePopoverClose,
    setActivePopoverClose
) {
    const previouslyFocusedElement = /** @type {HTMLElement | null} */ (
        documentObject.activeElement ?? null
    );
    const popoverController = new AbortController();
    const ariaLabel =
        typeof spec.ariaLabel === "string" && spec.ariaLabel.trim() ? spec.ariaLabel : "Popover";
    const rawRole = /** @type {{ role?: unknown }} */ (spec).role;
    const popoverRole =
        typeof rawRole === "string" && rawRole.trim().length > 0 ? rawRole.trim() : "dialog";
    const popover = createElement(documentObject, "div", {
        attrs: { "aria-label": ariaLabel, role: popoverRole },
        className: "skit-popover",
    });
    const placement = spec.placement === "top" ? "top" : "bottom";
    const align = spec.align === "end" ? "end" : "start";
    const onCloseCallback = /** @type {{ onClose?: () => void }} */ (spec).onClose;
    const requestFrame =
        typeof globalObject?.requestAnimationFrame === "function"
            ? globalObject.requestAnimationFrame.bind(globalObject)
            : typeof documentObject?.defaultView?.requestAnimationFrame === "function"
              ? documentObject.defaultView.requestAnimationFrame.bind(documentObject.defaultView)
              : null;
    const cancelFrame =
        typeof globalObject?.cancelAnimationFrame === "function"
            ? globalObject.cancelAnimationFrame.bind(globalObject)
            : typeof documentObject?.defaultView?.cancelAnimationFrame === "function"
              ? documentObject.defaultView.cancelAnimationFrame.bind(documentObject.defaultView)
              : null;
    /** @type {(() => void) | null} */
    let mountCleanup = null;
    /** @type {number | null} */
    let pendingRepositionFrameId = null;
    let repositionScheduled = false;
    let closed = false;

    const cancelPendingReposition = () => {
        if (!repositionScheduled) {
            return;
        }
        repositionScheduled = false;
        const frameId = pendingRepositionFrameId;
        pendingRepositionFrameId = null;
        if (frameId !== null && cancelFrame !== null) {
            cancelFrame(frameId);
        }
    };

    const runReposition = () => {
        if (closed) {
            return;
        }
        if (spec.anchor && spec.anchor.isConnected === false) {
            close();
            return;
        }
        positionPopover(popover, spec.anchor, placement, align, globalObject);
    };

    const handleViewportUpdate = (event) => {
        if (closed) {
            return;
        }
        const eventTarget = /** @type {Node | null} */ (event?.target ?? null);
        if (event?.type === "scroll" && eventTarget !== null && popover.contains(eventTarget)) {
            return;
        }
        if (spec.anchor && spec.anchor.isConnected === false) {
            close();
            return;
        }
        if (requestFrame === null) {
            positionPopover(popover, spec.anchor, placement, align, globalObject);
            return;
        }
        if (repositionScheduled) {
            return;
        }
        repositionScheduled = true;
        let ranSync = false;
        const frameId = requestFrame(() => {
            ranSync = true;
            repositionScheduled = false;
            pendingRepositionFrameId = null;
            runReposition();
        });
        if (!ranSync && repositionScheduled) {
            pendingRepositionFrameId = typeof frameId === "number" ? frameId : null;
        }
    };

    const close = () => {
        if (closed) {
            return;
        }
        closed = true;
        cancelPendingReposition();
        if (getActivePopoverClose() === close) {
            setActivePopoverClose(null);
        }
        popoverController.abort();
        if (typeof globalObject?.removeEventListener === "function") {
            globalObject.removeEventListener("resize", handleViewportUpdate);
        }
        if (typeof mountCleanup === "function") {
            const cleanup = mountCleanup;
            mountCleanup = null;
            cleanup();
        }
        if (popover.parentNode) {
            popover.parentNode.removeChild(popover);
        }
        restoreElementFocusSafely(previouslyFocusedElement);
        if (typeof onCloseCallback === "function") {
            onCloseCallback();
        }
    };

    if (documentObject.body) {
        documentObject.body.appendChild(popover);
    }

    try {
        const rawCleanup = spec.mount(popover, close);
        mountCleanup = typeof rawCleanup === "function" ? rawCleanup : null;
    } catch (error) {
        close();
        throw error;
    }
    if (closed) {
        if (typeof mountCleanup === "function") {
            const cleanup = mountCleanup;
            mountCleanup = null;
            cleanup();
        }
        return { close };
    }
    positionPopover(popover, spec.anchor, placement, align, globalObject);

    documentObject.addEventListener(
        "mousedown",
        (event) => {
            const target = /** @type {Node | null} */ (event.target);
            const insideAnchor =
                typeof spec.anchor?.contains === "function" && spec.anchor.contains(target);
            if (!popover.contains(target) && !insideAnchor) {
                close();
            }
        },
        { capture: true, signal: popoverController.signal }
    );
    documentObject.addEventListener(
        "keydown",
        (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                close();
            }
        },
        { capture: true, signal: popoverController.signal }
    );
    documentObject.addEventListener("scroll", handleViewportUpdate, {
        capture: true,
        passive: true,
        signal: popoverController.signal,
    });
    if (typeof globalObject?.addEventListener === "function") {
        globalObject.addEventListener("resize", handleViewportUpdate, {
            passive: true,
            signal: popoverController.signal,
        });
    }

    setActivePopoverClose(close);
    return { close };
}

/**
 * Runs the safe-DOM fallback prompt dialog with validation and `AbortSignal`-scoped listeners.
 * @param {Document} documentObject DOM document factory.
 * @param {ShellPromptSpec} spec Prompt specification.
 * @param {(dialogElement: HTMLElement, onDismiss: () => void) => { close: () => void, signal: AbortSignal }} openLocalModal Local modal mounter.
 * @returns {Promise<string | null>}
 */
function openLocalPrompt(documentObject, spec, openLocalModal) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(value);
        };
        const refs = buildPromptDialog(documentObject, spec);
        const modal = openLocalModal(refs.dialog, () => finish(null));

        const submit = () => {
            const candidate = refs.input.value.trim();
            const errorText = typeof spec?.validate === "function" ? spec.validate(candidate) : null;
            if (typeof errorText === "string" && errorText.length > 0) {
                refs.input.classList.add("skit-input-invalid");
                refs.errorNode.textContent = errorText;
                refs.errorNode.hidden = false;
                if (typeof refs.input.focus === "function") {
                    refs.input.focus();
                }
                return;
            }
            refs.input.classList.remove("skit-input-invalid");
            finish(candidate);
            modal.close();
        };

        refs.cancelButton.addEventListener(
            "click",
            () => {
                finish(null);
                modal.close();
            },
            { signal: modal.signal }
        );
        refs.confirmButton.addEventListener("click", submit, { signal: modal.signal });
        refs.input.addEventListener(
            "keydown",
            (event) => {
                if (event.key === "Enter") {
                    event.preventDefault();
                    event.stopPropagation();
                    submit();
                }
            },
            { signal: modal.signal }
        );

        if (typeof refs.input.focus === "function") {
            refs.input.focus();
        }
        selectInputStemOrAll(refs.input, Boolean(spec?.selectStem));
    });
}
