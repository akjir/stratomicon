// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Self-contained sandbox overlay service factory (`context.ui.overlays`) providing safe-DOM
 * modals, confirmations, prompts, choice dialogs, keyboard shortcut cheatsheets, and popovers.
 * Captures zero module-level bindings so `createSandboxOverlayService.toString()` executes
 * directly inside isolated `<iframe sandbox="allow-scripts">` documents.
 */

/**
 * Builds the frozen `context.ui.overlays` namespace for a sandboxed plugin instance.
 * @param {{
 *   activeLocalOverlayServices: Set<any>,
 *   defaultShell: any,
 *   documentObject: any,
 *   domHelpers: {
 *     clampNumber: (value: number, minimum: number, maximum: number) => number,
 *     composeClasses: (...inputs: any[]) => string,
 *     createKbdBadge: (docOrLabel: any, maybeLabel?: any) => any,
 *     createSafeElement: (doc: any, tagName: string, opts?: any) => any,
 *     readBoundingRect: (element: any) => any,
 *   },
 *   windowObject: any,
 * }} runtimeDeps Bound sandbox DOM helpers, default shell proxy, and overlay tracking set.
 */
export function createSandboxOverlayService(runtimeDeps) {
    const {
        activeLocalOverlayServices,
        defaultShell,
        documentObject,
        domHelpers,
        windowObject,
    } = runtimeDeps;
    const {
        clampNumber,
        composeClasses,
        createKbdBadge,
        createSafeElement,
        readBoundingRect,
    } = domHelpers;

    const POPOVER_ESTIMATED_HEIGHT_PX = 210;
    const POPOVER_ESTIMATED_WIDTH_PX = 220;
    const POPOVER_GAP_PX = 6;
    const POPOVER_MARGIN_PX = 8;

    const normalizeDialogWidth = (rawWidth) =>
        rawWidth === "sm" || rawWidth === "lg" ? rawWidth : "md";

    const hasHiddenOrInertAncestorNode = (element, stopAt) => {
        let current = element ?? null;
        while (current !== null && current !== undefined) {
            const hasAttr = typeof current.getAttribute === "function";
            if (
                current.hidden ||
                current.inert ||
                (hasAttr &&
                    (current.getAttribute("hidden") !== null ||
                        current.getAttribute("inert") !== null ||
                        current.getAttribute("aria-hidden") === "true")) ||
                current.classList?.contains?.("is-hidden-tile")
            ) {
                return true;
            }
            if (stopAt !== null && current === stopAt) {
                break;
            }
            current = current.parentNode ?? null;
        }
        return false;
    };

    const collectModalFocusableElements = (container) => {
        const candidates = container?.querySelectorAll?.(
            "button, [href], input, select, textarea, [tabindex]"
        );
        if (!candidates) {
            return [];
        }
        const focusable = [];
        for (const element of candidates) {
            const rawType =
                typeof element.tagName === "string" && element.tagName.toUpperCase() === "INPUT"
                    ? String(element.getAttribute?.("type") ?? element.type ?? "")
                          .trim()
                          .toLowerCase()
                    : "";
            const rawTabIndex = element.getAttribute?.("tabindex");
            const parsedTabIndex =
                typeof rawTabIndex === "string" ? Number.parseInt(rawTabIndex, 10) : Number.NaN;
            if (
                element.disabled ||
                rawType === "hidden" ||
                (Number.isFinite(parsedTabIndex) && parsedTabIndex < 0) ||
                hasHiddenOrInertAncestorNode(element, container)
            ) {
                continue;
            }
            focusable.push(element);
        }
        return focusable;
    };

    const restoreElementFocusSafely = (element) => {
        if (
            !element ||
            typeof element.focus !== "function" ||
            element.isConnected === false ||
            element.disabled ||
            hasHiddenOrInertAncestorNode(element, null)
        ) {
            return false;
        }
        try {
            element.focus();
            return true;
        } catch {
            return false;
        }
    };

    const createOverlayService = (overlayOptions = {}) => {
        const safeOptions = overlayOptions ?? {};
        const doc = safeOptions.documentObject ?? documentObject;
        const win = safeOptions.globalObject ?? windowObject;
        const shellRef = Object.hasOwn(safeOptions, "shell")
            ? (safeOptions.shell ?? {})
            : (defaultShell ?? {});
        const activeModalClosers = new Set();
        /** @type {(() => void) | null} */
        let activePopoverClose = null;
        let nextDialogTitleId = 0;
        let overlayDisposed = false;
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

        const isTopMostModal = (closer) => {
            let topMost = null;
            for (const candidate of activeModalClosers) {
                topMost = candidate;
            }
            return topMost === closer;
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
            const previouslyFocusedElement = doc.activeElement ?? null;
            const modalController = new AbortController();
            if (dialogElement.getAttribute?.("tabindex") === null) {
                dialogElement.tabIndex = -1;
            }
            const backdrop = createSafeElement(doc, "div", {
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
            if (doc.body) {
                doc.body.appendChild(backdrop);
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
            doc.addEventListener(
                "keydown",
                (event) => {
                    if (
                        event.defaultPrevented ||
                        activePopoverClose !== null ||
                        !isTopMostModal(close)
                    ) {
                        return;
                    }
                    if (event.key === "Escape") {
                        event.preventDefault?.();
                        event.stopPropagation?.();
                        event.stopImmediatePropagation?.();
                        close();
                        return;
                    }
                    if (event.key === "Tab") {
                        const focusable = collectModalFocusableElements(dialogElement);
                        if (focusable.length === 0) {
                            event.preventDefault?.();
                            dialogElement.focus?.();
                            return;
                        }
                        const firstElement = focusable[0];
                        const lastElement = focusable[focusable.length - 1];
                        const activeElement = doc.activeElement ?? null;
                        const insideDialog = dialogElement.contains?.(activeElement) ?? false;
                        if (event.shiftKey) {
                            if (activeElement === firstElement || !insideDialog) {
                                event.preventDefault?.();
                                lastElement.focus?.();
                            }
                        } else if (activeElement === lastElement || !insideDialog) {
                            event.preventDefault?.();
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
            if (overlayDisposed || !spec || typeof spec !== "object") {
                return { close() {} };
            }
            closeActivePopover();
            const widthToken = normalizeDialogWidth(spec.width);
            const dialog = createSafeElement(doc, "div", {
                className: `skit-dialog skit-dialog-${widthToken}`,
            });
            const header = createSafeElement(doc, "div", { className: "skit-dialog-header" });
            header.append(
                createSafeElement(doc, "h3", {
                    className: "skit-dialog-title",
                    textContent: String(spec.title ?? ""),
                }),
                createSafeElement(doc, "span", {
                    className: "skit-dialog-hint",
                    textContent: "Escape closes",
                })
            );
            const bodyHost = createSafeElement(doc, "div", { className: "skit-dialog-body" });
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
            if (closedDuringMount && typeof bodyCleanup === "function") {
                const cleanup = bodyCleanup;
                bodyCleanup = null;
                cleanup();
            }
            return { close: () => modal.close() };
        };

        const choose = (spec) => {
            if (overlayDisposed || !spec || typeof spec !== "object") {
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
                const focusState = {
                    /** @type {{ focus?: () => void } | null} */
                    button: null,
                };
                let bodyMounted = false;
                let pendingClose = false;
                /** @type {(() => void) | null} */
                let closeDialog = null;
                const handle = showCustomModal({
                    body(container) {
                        bodyMounted = true;
                        const contentAbort = new AbortController();
                        const root = createSafeElement(doc, "div", {
                            className: "skit-choice-dialog",
                        });
                        if (typeof spec.lead === "string" && spec.lead.length > 0) {
                            root.appendChild(
                                createSafeElement(doc, "p", {
                                    className: "skit-choice-lead",
                                    textContent: spec.lead,
                                })
                            );
                        }
                        if (typeof spec.message === "string" && spec.message.length > 0) {
                            root.appendChild(
                                createSafeElement(doc, "p", {
                                    className: "skit-dialog-message",
                                    textContent: spec.message,
                                })
                            );
                        }
                        /** @type {{ checked?: boolean } | null} */
                        let applyCheckbox = null;
                        if (
                            typeof spec.applyToAllLabel === "string" &&
                            spec.applyToAllLabel.length > 0
                        ) {
                            const labelNode = createSafeElement(doc, "label", {
                                className: "skit-choice-apply-all",
                            });
                            applyCheckbox = createSafeElement(doc, "input", {
                                attrs: { "data-skit-choice-apply-all": "true" },
                                type: "checkbox",
                            });
                            labelNode.append(
                                applyCheckbox,
                                createSafeElement(doc, "span", {
                                    textContent: spec.applyToAllLabel,
                                })
                            );
                            root.appendChild(labelNode);
                        }
                        const actions = createSafeElement(doc, "div", {
                            className: "skit-dialog-actions",
                        });
                        const enabledButtons = [];
                        const choices = Array.isArray(spec.choices) ? spec.choices : [];
                        for (const option of choices) {
                            if (!option || typeof option !== "object") {
                                continue;
                            }
                            const actionId =
                                typeof option.id === "string" ? option.id : String(option.id ?? "");
                            const labelText =
                                typeof option.label === "string"
                                    ? option.label
                                    : String(option.label ?? actionId);
                            const variantClass =
                                option.variant === "primary"
                                    ? "skit-btn skit-btn-solid"
                                    : option.variant === "danger"
                                      ? "skit-btn skit-btn-danger-solid"
                                      : "skit-btn";
                            const button = createSafeElement(doc, "button", {
                                attrs: { "data-skit-choice": actionId },
                                className: variantClass,
                                disabled: Boolean(option.disabled),
                                textContent: labelText,
                                type: "button",
                            });
                            button.addEventListener(
                                "click",
                                () => {
                                    finish({
                                        actionId,
                                        applyToAll: Boolean(applyCheckbox?.checked),
                                    });
                                    if (closeDialog !== null) {
                                        closeDialog();
                                    } else {
                                        pendingClose = true;
                                    }
                                },
                                { signal: contentAbort.signal }
                            );
                            actions.appendChild(button);
                            if (!option.disabled) {
                                enabledButtons.push(button);
                                if (option.defaultFocus) {
                                    focusState.button = button;
                                }
                            }
                        }
                        if (focusState.button === null && enabledButtons.length > 0) {
                            focusState.button = enabledButtons[enabledButtons.length - 1];
                        }
                        actions.addEventListener(
                            "keydown",
                            (event) => {
                                if (
                                    enabledButtons.length < 2 ||
                                    (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
                                ) {
                                    return;
                                }
                                const currentIndex = enabledButtons.indexOf(doc.activeElement);
                                if (currentIndex < 0) {
                                    return;
                                }
                                event.preventDefault?.();
                                const delta = event.key === "ArrowRight" ? 1 : -1;
                                const nextIndex =
                                    (currentIndex + delta + enabledButtons.length) %
                                    enabledButtons.length;
                                enabledButtons[nextIndex].focus?.();
                            },
                            { signal: contentAbort.signal }
                        );
                        root.appendChild(actions);
                        container.replaceChildren(root);
                        return () => {
                            contentAbort.abort();
                            finish(null);
                        };
                    },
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
                if (focusState.button !== null && typeof focusState.button.focus === "function") {
                    focusState.button.focus();
                }
            });
        };

        const confirm = (spec) => {
            if (overlayDisposed) {
                return Promise.resolve(false);
            }
            closeActivePopover();
            if (typeof shellRef.showConfirm === "function") {
                return trackDelegatedModal(() => shellRef.showConfirm(spec));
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
                const dialog = createSafeElement(doc, "div", {
                    className: "skit-dialog skit-dialog-sm",
                });
                const actions = createSafeElement(doc, "div", {
                    className: "skit-dialog-actions",
                });
                const cancelButton = createSafeElement(doc, "button", {
                    attrs: { "data-skit-dialog-cancel": "true" },
                    className: "skit-btn",
                    textContent: spec?.cancelLabel ?? "Cancel",
                    type: "button",
                });
                const confirmButton = createSafeElement(doc, "button", {
                    attrs: { "data-skit-dialog-confirm": "true" },
                    className: spec?.confirmDanger
                        ? "skit-btn skit-btn-danger-solid"
                        : "skit-btn skit-btn-solid",
                    textContent: spec?.confirmLabel ?? "Confirm",
                    type: "button",
                });
                actions.append(cancelButton, confirmButton);
                dialog.append(
                    createSafeElement(doc, "h3", {
                        className: "skit-dialog-title",
                        textContent: String(spec?.title ?? "Confirm"),
                    }),
                    createSafeElement(doc, "p", {
                        className: "skit-dialog-message",
                        textContent: typeof spec?.body === "string" ? spec.body : "",
                    }),
                    actions
                );
                const modal = openLocalModal(dialog, () => finish(false));
                cancelButton.addEventListener(
                    "click",
                    () => {
                        finish(false);
                        modal.close();
                    },
                    { signal: modal.signal }
                );
                confirmButton.addEventListener(
                    "click",
                    () => {
                        finish(true);
                        modal.close();
                    },
                    { signal: modal.signal }
                );
                if (typeof confirmButton.focus === "function") {
                    confirmButton.focus();
                }
            });
        };

        const prompt = (spec) => {
            if (overlayDisposed) {
                return Promise.resolve(null);
            }
            closeActivePopover();
            const canDelegateToShell =
                typeof shellRef.showPrompt === "function" &&
                !(shellRef === defaultShell && typeof spec?.validate === "function");
            if (canDelegateToShell) {
                return trackDelegatedModal(() => shellRef.showPrompt(spec));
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
                const dialog = createSafeElement(doc, "div", {
                    className: "skit-dialog skit-dialog-sm",
                });
                const input = createSafeElement(doc, "input", {
                    attrs: {
                        "aria-label": String(spec?.label ?? spec?.title ?? "Input"),
                        "data-skit-prompt-input": "true",
                    },
                    className: "skit-input skit-prompt-input",
                    placeholder: spec?.placeholder ?? "",
                    type: "text",
                    value: spec?.defaultValue ?? "",
                });
                const errorNode = createSafeElement(doc, "div", {
                    className: "skit-dialog-error",
                    hidden: true,
                });
                const actions = createSafeElement(doc, "div", {
                    className: "skit-dialog-actions",
                });
                const cancelButton = createSafeElement(doc, "button", {
                    attrs: { "data-skit-dialog-cancel": "true" },
                    className: "skit-btn",
                    textContent: "Cancel",
                    type: "button",
                });
                const confirmButton = createSafeElement(doc, "button", {
                    attrs: { "data-skit-dialog-confirm": "true" },
                    className: "skit-btn skit-btn-solid",
                    textContent: spec?.confirmLabel ?? "Confirm",
                    type: "button",
                });
                actions.append(cancelButton, confirmButton);
                dialog.append(
                    createSafeElement(doc, "h3", {
                        className: "skit-dialog-title",
                        textContent: String(spec?.title ?? "Enter value"),
                    }),
                    input,
                    errorNode,
                    actions
                );
                const modal = openLocalModal(dialog, () => finish(null));
                const submit = () => {
                    const candidate = input.value.trim();
                    const errorText =
                        typeof spec?.validate === "function" ? spec.validate(candidate) : null;
                    if (typeof errorText === "string" && errorText.length > 0) {
                        input.classList.add("skit-input-invalid");
                        errorNode.textContent = errorText;
                        errorNode.hidden = false;
                        if (typeof input.focus === "function") {
                            input.focus();
                        }
                        return;
                    }
                    input.classList.remove("skit-input-invalid");
                    finish(candidate);
                    modal.close();
                };
                cancelButton.addEventListener(
                    "click",
                    () => {
                        finish(null);
                        modal.close();
                    },
                    { signal: modal.signal }
                );
                confirmButton.addEventListener("click", submit, { signal: modal.signal });
                input.addEventListener(
                    "keydown",
                    (event) => {
                        if (event.key === "Enter") {
                            event.preventDefault?.();
                            event.stopPropagation?.();
                            submit();
                        }
                    },
                    { signal: modal.signal }
                );
                if (typeof input.focus === "function") {
                    input.focus();
                }
                const initialValue = input.value;
                if (Boolean(spec?.selectStem) && typeof input.setSelectionRange === "function") {
                    const dotIndex = initialValue.lastIndexOf(".");
                    if (dotIndex > 0) {
                        input.setSelectionRange(0, dotIndex);
                    } else if (typeof input.select === "function") {
                        input.select();
                    }
                } else if (typeof input.select === "function") {
                    input.select();
                }
            });
        };

        const showPopover = (spec) => {
            if (overlayDisposed || !spec || typeof spec.mount !== "function") {
                return { close() {} };
            }
            closeActivePopover();
            const previouslyFocusedElement = doc.activeElement ?? null;
            const popAbort = new AbortController();
            const ariaLabel =
                typeof spec.ariaLabel === "string" && spec.ariaLabel.trim()
                    ? spec.ariaLabel
                    : "Popover";
            const popover = createSafeElement(doc, "div", {
                attrs: { "aria-label": ariaLabel, role: "menu" },
                className: composeClasses("skit-popover", spec.className),
            });
            const repositionPopover = () => {
                const anchorRect = readBoundingRect(spec.anchor) ?? {
                    bottom: 40,
                    height: 30,
                    left: 16,
                    right: 46,
                    top: 10,
                    width: 30,
                };
                const popRect = readBoundingRect(popover);
                const width =
                    popRect && popRect.width > 0 ? popRect.width : POPOVER_ESTIMATED_WIDTH_PX;
                const height =
                    popRect && popRect.height > 0 ? popRect.height : POPOVER_ESTIMATED_HEIGHT_PX;
                const viewportWidth = Number.isFinite(win?.innerWidth) ? win.innerWidth : 1200;
                const viewportHeight = Number.isFinite(win?.innerHeight) ? win.innerHeight : 800;
                const rawLeft = spec.align === "end" ? anchorRect.right - width : anchorRect.left;
                const rawTop =
                    spec.placement === "top"
                        ? anchorRect.top - height - POPOVER_GAP_PX
                        : anchorRect.bottom + POPOVER_GAP_PX;
                popover.style.left = `${Math.round(
                    clampNumber(
                        rawLeft,
                        POPOVER_MARGIN_PX,
                        Math.max(POPOVER_MARGIN_PX, viewportWidth - width - POPOVER_MARGIN_PX)
                    )
                )}px`;
                popover.style.top = `${Math.round(
                    clampNumber(
                        rawTop,
                        POPOVER_MARGIN_PX,
                        Math.max(POPOVER_MARGIN_PX, viewportHeight - height - POPOVER_MARGIN_PX)
                    )
                )}px`;
            };
            if (doc.body) {
                doc.body.appendChild(popover);
            }
            /** @type {(() => void) | null} */
            let mountCleanup = null;
            let closed = false;
            const handleViewportUpdate = (event) => {
                if (closed) {
                    return;
                }
                if (
                    event?.type === "scroll" &&
                    event.target &&
                    popover.contains?.(event.target)
                ) {
                    return;
                }
                if (spec.anchor && spec.anchor.isConnected === false) {
                    close();
                    return;
                }
                repositionPopover();
            };
            const close = () => {
                if (closed) {
                    return;
                }
                closed = true;
                popAbort.abort();
                if (typeof win?.removeEventListener === "function") {
                    win.removeEventListener("resize", handleViewportUpdate);
                }
                if (activePopoverClose === close) {
                    activePopoverClose = null;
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
                spec.onClose?.();
            };
            activePopoverClose = close;
            try {
                mountCleanup = spec.mount(popover, close) ?? null;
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
            repositionPopover();
            doc.addEventListener(
                "mousedown",
                (event) => {
                    if (
                        !popover.contains(event.target) &&
                        (!spec.anchor || !spec.anchor.contains?.(event.target))
                    ) {
                        close();
                    }
                },
                { capture: true, signal: popAbort.signal }
            );
            doc.addEventListener(
                "keydown",
                (event) => {
                    if (event.key === "Escape") {
                        event.preventDefault?.();
                        event.stopPropagation?.();
                        event.stopImmediatePropagation?.();
                        close();
                    }
                },
                { capture: true, signal: popAbort.signal }
            );
            doc.addEventListener("scroll", handleViewportUpdate, {
                capture: true,
                passive: true,
                signal: popAbort.signal,
            });
            if (typeof win?.addEventListener === "function") {
                win.addEventListener("resize", handleViewportUpdate, {
                    passive: true,
                    signal: popAbort.signal,
                });
            }
            return { close };
        };

        const showShortcutsModal = (title, sections) =>
            showCustomModal({
                body(container) {
                    const fragment = doc.createDocumentFragment();
                    const safeSections = Array.isArray(sections) ? sections : [];
                    for (const section of safeSections) {
                        if (!section || typeof section !== "object") {
                            continue;
                        }
                        const block = createSafeElement(doc, "section", {
                            className: "skit-shortcuts-section",
                        });
                        block.appendChild(
                            createSafeElement(doc, "h4", {
                                className: "skit-shortcuts-heading",
                                textContent: String(section.title ?? ""),
                            })
                        );
                        const items = Array.isArray(section.items) ? section.items : [];
                        for (const item of items) {
                            if (!item || typeof item !== "object") {
                                continue;
                            }
                            const row = createSafeElement(doc, "div", {
                                className: "skit-shortcuts-row",
                            });
                            const keyGroup = createSafeElement(doc, "span", {
                                className: "skit-shortcuts-keys",
                            });
                            const keys = Array.isArray(item.keys) ? item.keys : [];
                            for (const token of keys) {
                                if (typeof token !== "string" || token.length === 0) {
                                    continue;
                                }
                                if (token === "/" || token === "+") {
                                    keyGroup.appendChild(
                                        createSafeElement(doc, "span", {
                                            className: "skit-shortcuts-sep",
                                            textContent: token,
                                        })
                                    );
                                } else {
                                    keyGroup.appendChild(createKbdBadge(doc, token));
                                }
                            }
                            if (typeof item.note === "string" && item.note.length > 0) {
                                keyGroup.appendChild(
                                    createSafeElement(doc, "span", {
                                        className: "skit-shortcuts-note",
                                        textContent: item.note,
                                    })
                                );
                            }
                            row.append(
                                createSafeElement(doc, "span", {
                                    className: "skit-shortcuts-desc",
                                    textContent: String(item.description ?? ""),
                                }),
                                keyGroup
                            );
                            block.appendChild(row);
                        }
                        fragment.appendChild(block);
                    }
                    container.appendChild(fragment);
                },
                title,
                width: "lg",
            });

        const serviceHandle = {
            choose,
            closeAll() {
                closeActivePopover();
                closeAllModals();
            },
            closePopover: closeActivePopover,
            confirm,
            dispose() {
                overlayDisposed = true;
                activeLocalOverlayServices.delete(serviceHandle);
                closeActivePopover();
                closeAllModals();
            },
            isModalOpen: () =>
                !overlayDisposed &&
                (activeModalClosers.size > 0 || pendingDelegatedModalCount > 0),
            isPopoverOpen: () => !overlayDisposed && activePopoverClose !== null,
            prompt,
            showCustomModal,
            showPopover,
            showShortcutsModal,
        };
        activeLocalOverlayServices.add(serviceHandle);
        return serviceHandle;
    };

    return Object.freeze({
        createOverlayService,
    });
}
