// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Self-contained sandbox `.skit-*` safe-DOM UI component factory (`context.ui.components`).
 * Captures zero module-level bindings so `createSandboxComponents.toString()` executes directly
 * inside isolated `<iframe sandbox="allow-scripts">` documents.
 */

/**
 * Builds the frozen `context.ui.components` namespace containing all 19 safe-DOM `.skit-*` builders.
 * @param {{
 *   appendSafeChildren: (doc: any, parent: any, children: any) => void,
 *   appendSlot: (doc: any, parent: any, tagName: string, className: string, children: any) => void,
 *   appendTextElement: (doc: any, parent: any, tagName: string, className: string, text: any) => void,
 *   attachListener: (target: any, eventType: string, handler: any, signal?: any, extraOptions?: any) => void,
 *   buildRequiredAttrs: (opts: any, baseAttrs?: Record<string, string>) => Record<string, string>,
 *   clampNumber: (value: number, minimum: number, maximum: number) => number,
 *   composeClasses: (...inputs: any[]) => string,
 *   createSafeElement: (doc: any, tagName: string, opts?: any) => any,
 *   filterStringAttrs: (attrs: any, requiredAttrs?: any) => Record<string, string>,
 *   hasNonEmptyString: (value: unknown) => boolean,
 *   isDomNode: (candidate: unknown) => boolean,
 *   linkAbortSignal: (signal: any, onAbort: () => void) => { alreadyAborted: boolean, unlink: () => void },
 *   lookupClass: (table: Record<string, string>, key: any, fallback: string) => string,
 *   mergeSafeAttrs: (opts: any, requiredAttrs: Record<string, string>) => Record<string, string>,
 *   readBoundingRect: (element: any) => { height: number } | null,
 *   replaceChildrenSafe: (doc: any, parent: any, children: any) => void,
 *   resolveDocAndOptions: (firstArg: any, secondArg: any) => { doc: any, opts: any },
 * }} domHelpers Shared safe-DOM helper primitives from `createSandboxDomAndTheme`.
 */
export function createSandboxComponents(domHelpers) {
    const {
        appendSafeChildren,
        appendSlot,
        appendTextElement,
        attachListener,
        buildRequiredAttrs,
        clampNumber,
        composeClasses,
        createSafeElement,
        filterStringAttrs,
        hasNonEmptyString,
        isDomNode,
        linkAbortSignal,
        lookupClass,
        mergeSafeAttrs,
        readBoundingRect,
        replaceChildrenSafe,
        resolveDocAndOptions,
    } = domHelpers;

    const ALLOWED_INPUT_TYPES = new Set(["email", "number", "password", "search", "text", "url"]);
    const BADGE_TONES = Object.freeze({
        accent: "skit-badge-accent",
        danger: "skit-badge-danger",
        neutral: "",
        success: "skit-badge-success",
        template: "skit-badge-template",
        warn: "skit-badge-warn",
    });
    const BANNER_TONES = Object.freeze({
        danger: "skit-banner-danger",
        info: "skit-banner-info",
        success: "skit-banner-success",
        warn: "skit-banner-warn",
    });
    const BUTTON_VARIANTS = Object.freeze({
        danger: "skit-btn-danger",
        "danger-solid": "skit-btn-danger-solid",
        default: "",
        ghost: "skit-btn-ghost",
        "ghost-danger": "skit-btn-ghost skit-btn-ghost-danger",
        primary: "skit-btn-primary",
        solid: "skit-btn-solid",
    });
    const CARD_PADDINGS = Object.freeze({ md: "", none: "skit-card-flush", sm: "skit-card-compact" });
    const PROGRESS_TONES = Object.freeze({
        accent: "",
        danger: "skit-progress-danger",
        success: "skit-progress-success",
        warn: "skit-progress-warn",
    });
    const PROGRESS_TONE_CLASSES = Object.freeze([
        "skit-progress-danger",
        "skit-progress-success",
        "skit-progress-warn",
    ]);
    const SURFACE_PLANES = Object.freeze({
        chrome: "skit-surface-chrome",
        contained: "skit-surface-contained",
        surface: "skit-surface-base",
        workspace: "skit-surface-workspace",
    });

    return Object.freeze({
        createBadge(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            return createSafeElement(doc, "span", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses(
                    opts.mono ? "skit-chip" : "skit-badge",
                    lookupClass(BADGE_TONES, opts.tone, ""),
                    opts.tabular ? "skit-tabular" : "",
                    opts.className
                ),
                textContent: String(opts.label ?? opts.text ?? ""),
                title: opts.title,
            });
        },
        createBanner(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const root = createSafeElement(doc, "div", {
                attrs: mergeSafeAttrs(opts, { role: opts.tone === "danger" ? "alert" : "status" }),
                className: composeClasses("skit-banner", lookupClass(BANNER_TONES, opts.tone, "skit-banner-info"), opts.className),
            });
            const content = createSafeElement(doc, "div", { className: "skit-banner-content" });
            appendTextElement(doc, content, "div", "skit-banner-title", opts.title);
            appendTextElement(doc, content, "div", "skit-banner-message", opts.message);
            if (opts.children !== undefined && opts.children !== null) {
                appendSafeChildren(doc, content, opts.children);
            }
            root.appendChild(content);
            appendSlot(doc, root, "div", "skit-banner-actions", opts.actions);
            return root;
        },
        createButton(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const requiredAttrs = buildRequiredAttrs(
                opts,
                typeof opts.pressed === "boolean" ? { "aria-pressed": String(opts.pressed) } : {}
            );
            const button = createSafeElement(doc, "button", {
                attrs: mergeSafeAttrs(opts, requiredAttrs),
                className: composeClasses(
                    "skit-btn",
                    lookupClass(BUTTON_VARIANTS, opts.variant, ""),
                    opts.size === "xs" ? "skit-btn-xs" : "",
                    opts.className
                ),
                disabled: Boolean(opts.disabled),
                title: opts.title,
                type: "button",
            });
            if (isDomNode(opts.icon)) {
                button.appendChild(opts.icon);
            }
            const labelText = typeof opts.label === "string" ? opts.label : typeof opts.text === "string" ? opts.text : "";
            appendTextElement(doc, button, "span", "", labelText);
            if (typeof opts.onClick === "function") {
                attachListener(button, "click", opts.onClick, opts.signal);
            }
            return button;
        },
        createCard(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            /** @type {Record<string, string>} */
            const stateAttrs =
                typeof opts.selected === "boolean" ? { "data-selected": String(opts.selected) } : {};
            const root = createSafeElement(doc, "div", {
                attrs: mergeSafeAttrs(opts, stateAttrs),
                className: composeClasses(
                    "skit-card",
                    lookupClass(CARD_PADDINGS, opts.padding, ""),
                    opts.interactive ? "skit-card-interactive" : "",
                    opts.className
                ),
            });
            appendSlot(doc, root, "div", "skit-card-header", opts.header);
            if (opts.children !== undefined && opts.children !== null) {
                appendSafeChildren(doc, root, opts.children);
            }
            appendSlot(doc, root, "div", "skit-card-footer", opts.footer);
            return root;
        },
        createEmptyState(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const root = createSafeElement(doc, "div", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses("skit-empty-state", opts.className),
            });
            if (isDomNode(opts.icon)) {
                const iconWrap = createSafeElement(doc, "div", { className: "skit-empty-icon" });
                iconWrap.appendChild(opts.icon);
                root.appendChild(iconWrap);
            }
            appendTextElement(doc, root, "h3", "skit-empty-title", opts.title);
            appendTextElement(doc, root, "p", "skit-empty-description", opts.description);
            appendSlot(doc, root, "div", "skit-empty-actions", opts.actions);
            return root;
        },
        createField(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const root = createSafeElement(doc, "div", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses("skit-field", opts.className),
            });
            const labelNode = createSafeElement(doc, "label", {
                className: "skit-field-label",
                textContent: String(opts.label ?? ""),
            });
            const controlElement = isDomNode(opts.control) ? opts.control : null;
            const existingId = controlElement && typeof controlElement.id === "string" ? controlElement.id.trim() : "";
            const controlId = existingId.length > 0 ? existingId : typeof opts.id === "string" ? opts.id.trim() : "";
            if (controlId.length > 0) {
                labelNode.setAttribute("for", controlId);
                if (!("htmlFor" in labelNode) || labelNode.htmlFor !== controlId) {
                    labelNode.htmlFor = controlId;
                }
                if (controlElement !== null && existingId.length === 0) {
                    controlElement.setAttribute("id", controlId);
                }
            }
            root.appendChild(labelNode);
            if (controlElement !== null) {
                root.appendChild(controlElement);
            }
            appendTextElement(doc, root, "div", "skit-field-hint", opts.hint);
            const errorNode = createSafeElement(doc, "div", {
                attrs: { role: "alert" },
                className: "skit-field-error",
                hidden: true,
            });
            root.appendChild(errorNode);
            const setError = (message) => {
                const hasError = hasNonEmptyString(message);
                errorNode.textContent = hasError ? message : "";
                errorNode.hidden = !hasError;
                if (controlElement?.classList) {
                    controlElement.classList.toggle("skit-input-invalid", hasError);
                }
            };
            if (hasNonEmptyString(opts.error)) {
                setError(opts.error);
            }
            return { errorNode, labelNode, root, setError };
        },
        createFramedCard(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const root = createSafeElement(doc, "div", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses(opts.embeddedInBlockCard ? "skit-framed-embedded" : "skit-framed", opts.className),
            });
            const inner = createSafeElement(doc, "div", { className: "skit-framed-inner" });
            const headerNode = createSafeElement(doc, "div", { className: "skit-framed-header" });
            const chipNode = createSafeElement(doc, "span", {
                className: "skit-framed-chip",
                hidden: !hasNonEmptyString(opts.chip),
                textContent: typeof opts.chip === "string" ? opts.chip : "",
            });
            const actionsNode = createSafeElement(doc, "div", { className: "skit-framed-actions" });
            if (opts.actions !== undefined && opts.actions !== null) {
                appendSafeChildren(doc, actionsNode, opts.actions);
            }
            headerNode.append(chipNode, actionsNode);
            const bodyNode = createSafeElement(doc, "div", { className: "skit-framed-body" });
            if (opts.body !== undefined && opts.body !== null) {
                appendSafeChildren(doc, bodyNode, opts.body);
            }
            const footerNode = createSafeElement(doc, "div", {
                className: "skit-framed-footer",
                hidden: opts.footer === undefined || opts.footer === null,
            });
            if (opts.footer !== undefined && opts.footer !== null) {
                appendSafeChildren(doc, footerNode, opts.footer);
            }
            inner.append(headerNode, bodyNode, footerNode);
            root.appendChild(inner);
            return {
                actionsNode,
                bodyNode,
                chipNode,
                footerNode,
                headerNode,
                root,
                setChip(label) {
                    const text = typeof label === "string" ? label : "";
                    chipNode.textContent = text;
                    chipNode.hidden = text.length === 0;
                },
                setFooter(content) {
                    const empty =
                        content === null ||
                        content === undefined ||
                        content === false ||
                        (typeof content === "string" && content.length === 0);
                    replaceChildrenSafe(doc, footerNode, empty ? null : content);
                    footerNode.hidden = empty;
                },
            };
        },
        createIconButton(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const requiredAttrs = { "aria-label": String(opts.ariaLabel ?? "") };
            if (typeof opts.pressed === "boolean") {
                requiredAttrs["aria-pressed"] = String(opts.pressed);
            }
            const button = createSafeElement(doc, "button", {
                attrs: mergeSafeAttrs(opts, requiredAttrs),
                className: composeClasses(
                    "skit-icon-btn",
                    opts.size === "sm" ? "skit-icon-btn-sm" : "",
                    opts.activeTab ? "skit-icon-btn-tab" : "",
                    opts.className
                ),
                disabled: Boolean(opts.disabled),
                title: opts.title ?? opts.ariaLabel,
                type: "button",
            });
            if (isDomNode(opts.icon)) {
                button.appendChild(opts.icon);
            }
            if (typeof opts.onClick === "function") {
                attachListener(button, "click", opts.onClick, opts.signal);
            }
            return button;
        },
        createInput(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const input = createSafeElement(doc, "input", {
                attrs: mergeSafeAttrs(opts, buildRequiredAttrs(opts)),
                className: composeClasses(
                    "skit-input",
                    opts.mono ? "skit-mono" : "",
                    opts.invalid ? "skit-input-invalid" : "",
                    opts.className
                ),
                disabled: Boolean(opts.disabled),
                placeholder: opts.placeholder,
                title: opts.title,
                type: typeof opts.type === "string" && ALLOWED_INPUT_TYPES.has(opts.type) ? opts.type : "text",
                value: opts.value !== undefined && opts.value !== null ? String(opts.value) : "",
            });
            if (opts.readOnly === true) {
                input.readOnly = true;
            }
            if (typeof opts.onInput === "function") {
                attachListener(input, "input", (event) => opts.onInput(input.value, event), opts.signal);
            }
            if (typeof opts.onChange === "function") {
                attachListener(input, "change", (event) => opts.onChange(input.value, event), opts.signal);
            }
            return input;
        },
        createListRow(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const requiredAttrs = {
                "aria-selected": String(Boolean(opts.selected)),
                "data-cursor": String(Boolean(opts.cursor)),
                "data-selected": String(Boolean(opts.selected)),
                role: "option",
                ...(opts.disabled ? { "aria-disabled": "true" } : {}),
            };
            const row = createSafeElement(doc, "div", {
                attrs: mergeSafeAttrs(opts, requiredAttrs),
                className: composeClasses("skit-list-row", opts.disabled ? "skit-list-row-disabled" : "", opts.className),
                title: opts.titleTooltip,
            });
            appendSlot(doc, row, "span", "skit-list-row-leading", opts.leading);
            const main = createSafeElement(doc, "div", { className: "skit-list-row-main" });
            main.appendChild(createSafeElement(doc, "span", { className: "skit-list-row-title", textContent: String(opts.title ?? "") }));
            appendTextElement(doc, main, "span", "skit-list-row-subtitle", opts.subtitle);
            row.appendChild(main);
            appendSlot(doc, row, "span", "skit-list-row-trailing", opts.trailing);
            if (typeof opts.onClick === "function" && !opts.disabled) {
                attachListener(row, "click", opts.onClick, opts.signal);
            }
            return row;
        },
        createProgressBar(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const resolveMax = (rawMax) => (typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 100);
            let currentMax = resolveMax(opts.max);
            const hasExplicitAriaLabel = hasNonEmptyString(opts.ariaLabel);
            const root = createSafeElement(doc, "div", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses("skit-progress", opts.className),
            });
            const headerNode = createSafeElement(doc, "div", { className: "skit-progress-header", hidden: true });
            const labelNode = createSafeElement(doc, "span", { className: "skit-progress-label" });
            headerNode.appendChild(labelNode);
            const track = createSafeElement(doc, "div", {
                attrs: buildRequiredAttrs(opts, { "aria-valuemax": String(currentMax), "aria-valuemin": "0", role: "progressbar" }),
                className: "skit-progress-track",
            });
            const fill = createSafeElement(doc, "div", { className: "skit-progress-fill" });
            track.appendChild(fill);
            root.append(headerNode, track);
            const setLabel = (nextLabel) => {
                const text = typeof nextLabel === "string" ? nextLabel : "";
                labelNode.textContent = text;
                headerNode.hidden = text.length === 0;
                if (!hasExplicitAriaLabel) {
                    if (text.length > 0) {
                        track.setAttribute("aria-label", text);
                    } else {
                        track.removeAttribute("aria-label");
                    }
                }
            };
            const setTone = (nextTone) => {
                for (const toneClass of PROGRESS_TONE_CLASSES) {
                    root.classList.remove(toneClass);
                }
                const resolvedClass = lookupClass(PROGRESS_TONES, nextTone, "");
                if (resolvedClass.length > 0) {
                    root.classList.add(resolvedClass);
                }
            };
            const setValue = (nextValue, nextMax) => {
                if (nextMax !== undefined) {
                    currentMax = resolveMax(nextMax);
                    track.setAttribute("aria-valuemax", String(currentMax));
                }
                if (typeof nextValue === "number" && Number.isFinite(nextValue)) {
                    const clamped = clampNumber(nextValue, 0, currentMax);
                    const percent = Math.round((clamped / currentMax) * 10_000) / 100;
                    track.setAttribute("aria-valuenow", String(clamped));
                    fill.classList.remove("skit-progress-indeterminate");
                    fill.style.width = `${percent}%`;
                    return;
                }
                track.removeAttribute("aria-valuenow");
                fill.style.width = "";
                fill.classList.add("skit-progress-indeterminate");
            };
            setLabel(opts.label);
            setTone(opts.tone ?? "accent");
            setValue(opts.value);
            return { root, setLabel, setTone, setValue };
        },
        createSection(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const root = createSafeElement(doc, "section", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses("skit-section", opts.className),
            });
            const headerNode = createSafeElement(doc, "div", { className: "skit-section-header" });
            const headingGroup = createSafeElement(doc, "div", { className: "skit-section-heading" });
            appendTextElement(doc, headingGroup, "h3", "skit-section-title", opts.title);
            appendTextElement(doc, headingGroup, "p", "skit-section-description", opts.description);
            headerNode.appendChild(headingGroup);
            appendSlot(doc, headerNode, "div", "skit-section-actions", opts.actions);
            root.appendChild(headerNode);
            const bodyNode = createSafeElement(doc, "div", { className: "skit-section-body" });
            if (opts.children !== undefined && opts.children !== null) {
                appendSafeChildren(doc, bodyNode, opts.children);
            }
            root.appendChild(bodyNode);
            return { bodyNode, headerNode, root };
        },
        createSelect(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const select = createSafeElement(doc, "select", {
                attrs: mergeSafeAttrs(opts, buildRequiredAttrs(opts)),
                className: composeClasses("skit-select", opts.invalid ? "skit-input-invalid" : "", opts.className),
                disabled: Boolean(opts.disabled),
                title: opts.title,
            });
            const fragment = doc.createDocumentFragment();
            for (const choice of Array.isArray(opts.options) ? opts.options : []) {
                if (choice && typeof choice === "object") {
                    fragment.appendChild(
                        createSafeElement(doc, "option", {
                            disabled: Boolean(choice.disabled),
                            textContent: String(choice.label ?? choice.value ?? ""),
                            value: String(choice.value ?? ""),
                        })
                    );
                }
            }
            select.appendChild(fragment);
            if (typeof opts.value === "string") {
                select.value = opts.value;
            }
            if (typeof opts.onChange === "function") {
                attachListener(select, "change", (event) => opts.onChange(select.value, event), opts.signal);
            }
            return select;
        },
        createSurface(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            return createSafeElement(doc, "div", {
                attrs: filterStringAttrs(opts.attrs),
                children: opts.children,
                className: composeClasses(
                    "skit-surface",
                    lookupClass(SURFACE_PLANES, opts.plane, "skit-surface-workspace"),
                    opts.className
                ),
            });
        },
        createTabs(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const root = createSafeElement(doc, "div", {
                attrs: mergeSafeAttrs(opts, buildRequiredAttrs(opts, { role: "tablist" })),
                className: composeClasses("skit-tabs", opts.variant === "segmented" ? "skit-tabs-segmented" : "", opts.className),
            });
            const entriesById = new Map();
            const entriesByButton = new Map();
            /** @type {Array<{ button: any, disabled: boolean, id: string }>} */
            const enabledEntries = [];
            const fragment = doc.createDocumentFragment();
            for (const tab of Array.isArray(opts.tabs) ? opts.tabs : []) {
                if (!tab || typeof tab !== "object" || !hasNonEmptyString(tab.id) || entriesById.has(tab.id)) {
                    continue;
                }
                const isDisabled = Boolean(tab.disabled);
                const button = createSafeElement(doc, "button", {
                    attrs: {
                        "aria-selected": "false",
                        "data-tab-id": tab.id,
                        role: "tab",
                        tabindex: "-1",
                        ...(isDisabled ? { "aria-disabled": "true" } : {}),
                    },
                    className: "skit-tab",
                    disabled: isDisabled,
                    type: "button",
                });
                if (isDomNode(tab.icon)) {
                    button.appendChild(tab.icon);
                }
                button.appendChild(createSafeElement(doc, "span", { className: "skit-tab-label", textContent: String(tab.label ?? tab.id) }));
                appendTextElement(doc, button, "span", "skit-tab-badge", tab.badge);
                const entry = { button, disabled: isDisabled, id: tab.id };
                entriesById.set(tab.id, entry);
                entriesByButton.set(button, entry);
                if (!isDisabled) {
                    enabledEntries.push(entry);
                }
                fragment.appendChild(button);
            }
            root.appendChild(fragment);
            let activeId = null;
            const syncSelection = () => {
                for (const entry of entriesById.values()) {
                    const selected = entry.id === activeId && !entry.disabled;
                    entry.button.setAttribute("aria-selected", String(selected));
                    entry.button.setAttribute("tabindex", selected ? "0" : "-1");
                }
            };
            const activateTab = (candidateId, emitChange) => {
                const target = typeof candidateId === "string" ? entriesById.get(candidateId) : null;
                if (!target || target.disabled) {
                    return;
                }
                const changed = activeId !== target.id;
                activeId = target.id;
                syncSelection();
                if (emitChange && changed && typeof opts.onChange === "function") {
                    opts.onChange(target.id);
                }
            };
            const initial = typeof opts.activeId === "string" ? entriesById.get(opts.activeId) : null;
            activeId = initial && !initial.disabled ? initial.id : (enabledEntries[0]?.id ?? null);
            syncSelection();
            const localController = new AbortController();
            let disposed = false;
            const dispose = () => {
                if (disposed) {
                    return;
                }
                disposed = true;
                linked.unlink();
                localController.abort();
            };
            const linked = linkAbortSignal(opts.signal, dispose);
            if (linked.alreadyAborted) {
                dispose();
            } else {
                attachListener(root, "click", (event) => {
                    const button = event?.target?.closest?.('[role="tab"]') ?? null;
                    const entry = button !== null ? entriesByButton.get(button) : null;
                    if (entry && !entry.disabled) {
                        activateTab(entry.id, true);
                    }
                }, localController.signal);
                attachListener(root, "keydown", (event) => {
                    if (enabledEntries.length === 0) {
                        return;
                    }
                    const keyName = String(event?.key ?? "");
                    /** @type {{ button: any, disabled: boolean, id: string } | null} */
                    let targetEntry = null;
                    if (keyName === "Home") {
                        targetEntry = enabledEntries[0];
                    } else if (keyName === "End") {
                        targetEntry = enabledEntries[enabledEntries.length - 1];
                    } else if (keyName === "ArrowLeft" || keyName === "ArrowRight") {
                        const focused = event?.target?.closest?.('[role="tab"]') ?? null;
                        let currentIndex = enabledEntries.findIndex((entry) => entry.button === focused);
                        if (currentIndex < 0) {
                            currentIndex = Math.max(0, enabledEntries.findIndex((entry) => entry.id === activeId));
                        }
                        const step = keyName === "ArrowRight" ? 1 : -1;
                        targetEntry = enabledEntries[(currentIndex + step + enabledEntries.length) % enabledEntries.length];
                    }
                    if (targetEntry !== null) {
                        event.preventDefault?.();
                        targetEntry.button.focus?.();
                        activateTab(targetEntry.id, true);
                    }
                }, localController.signal);
            }
            return { dispose, getActiveId: () => activeId, root, setActiveId: (nextId) => activateTab(nextId, false) };
        },
        createTextarea(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const requiredAttrs = buildRequiredAttrs(
                opts,
                Number.isSafeInteger(opts.rows) && opts.rows > 0 ? { rows: String(opts.rows) } : {}
            );
            const textarea = createSafeElement(doc, "textarea", {
                attrs: mergeSafeAttrs(opts, requiredAttrs),
                className: composeClasses(
                    "skit-textarea",
                    opts.mono ? "skit-mono" : "",
                    opts.ltrCode ? "skit-code-ltr" : "",
                    opts.invalid ? "skit-input-invalid" : "",
                    opts.className
                ),
                disabled: Boolean(opts.disabled),
                placeholder: opts.placeholder,
                title: opts.title,
                value: opts.value !== undefined && opts.value !== null ? String(opts.value) : "",
            });
            if (opts.readOnly === true) {
                textarea.readOnly = true;
            }
            if (typeof opts.onInput === "function") {
                attachListener(textarea, "input", (event) => opts.onInput(textarea.value, event), opts.signal);
            }
            return textarea;
        },
        createToggle(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            let checked = Boolean(opts.checked);
            const root = createSafeElement(doc, "div", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses("skit-toggle-row", opts.className),
            });
            if (hasNonEmptyString(opts.label) || hasNonEmptyString(opts.description)) {
                const info = createSafeElement(doc, "div", { className: "skit-toggle-info" });
                appendTextElement(doc, info, "span", "skit-toggle-label", opts.label);
                appendTextElement(doc, info, "span", "skit-toggle-description", opts.description);
                root.appendChild(info);
            }
            const button = createSafeElement(doc, "button", {
                attrs: { "aria-checked": String(checked), "aria-label": String(opts.ariaLabel ?? opts.label ?? "Toggle"), role: "switch" },
                className: "skit-toggle",
                type: "button",
            });
            button.appendChild(createSafeElement(doc, "span", { className: "skit-toggle-thumb" }));
            const setChecked = (nextChecked) => {
                checked = Boolean(nextChecked);
                button.setAttribute("aria-checked", String(checked));
            };
            const setDisabled = (nextDisabled) => {
                const isDisabled = Boolean(nextDisabled);
                button.disabled = isDisabled;
                if (isDisabled) {
                    button.setAttribute("aria-disabled", "true");
                } else {
                    button.removeAttribute("aria-disabled");
                }
            };
            setDisabled(Boolean(opts.disabled));
            attachListener(button, "click", (event) => {
                if (button.disabled) {
                    return;
                }
                setChecked(!checked);
                if (typeof opts.onChange === "function") {
                    opts.onChange(checked, event);
                }
            }, opts.signal);
            root.appendChild(button);
            return { button, isChecked: () => checked, root, setChecked, setDisabled };
        },
        createToolbar(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const root = createSafeElement(doc, "div", {
                attrs: mergeSafeAttrs(opts, { role: "toolbar" }),
                className: composeClasses("skit-toolbar", opts.className),
            });
            appendSlot(doc, root, "div", "skit-toolbar-group skit-toolbar-left", opts.left);
            appendSlot(doc, root, "div", "skit-toolbar-group skit-toolbar-center", opts.center);
            appendSlot(doc, root, "div", "skit-toolbar-group skit-toolbar-right", opts.right);
            return root;
        },
        createVirtualList(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const itemHeight = typeof opts.itemHeight === "number" && Number.isFinite(opts.itemHeight) && opts.itemHeight >= 1 ? opts.itemHeight : 32;
            const overscan = typeof opts.overscan === "number" && Number.isFinite(opts.overscan) && opts.overscan >= 0 ? Math.floor(opts.overscan) : 4;
            const renderItem = typeof opts.renderItem === "function" ? opts.renderItem : null;
            const root = createSafeElement(doc, "div", {
                attrs: mergeSafeAttrs(opts, buildRequiredAttrs(opts, { role: "list" })),
                className: composeClasses("skit-virtual-list", opts.className),
            });
            const spacer = createSafeElement(doc, "div", { className: "skit-virtual-list-spacer" });
            const viewport = createSafeElement(doc, "div", { className: "skit-virtual-list-items" });
            spacer.appendChild(viewport);
            root.appendChild(spacer);
            /** @type {HTMLElement | null} */
            let emptyNode = null;
            if (hasNonEmptyString(opts.emptyState)) {
                emptyNode = createSafeElement(doc, "div", { className: "skit-virtual-list-empty", hidden: true, textContent: opts.emptyState });
                root.appendChild(emptyNode);
            } else if (isDomNode(opts.emptyState)) {
                const node = /** @type {HTMLElement} */ (
                    createSafeElement(doc, "div", { className: "skit-virtual-list-empty", hidden: true })
                );
                node.appendChild(opts.emptyState);
                root.appendChild(node);
                emptyNode = node;
            }
            let items = Array.isArray(opts.items) ? [...opts.items] : [];
            let disposed = false;
            let renderVersion = 1;
            let renderedVersion = 0;
            let startIndex = 0;
            let endIndex = -1;
            /** @type {{ disconnect: () => void, observe: (target: unknown) => void } | null} */
            let resizeObserver = null;
            const localController = new AbortController();
            const readViewportHeight = () => {
                if (Number.isFinite(root.clientHeight) && root.clientHeight > 0) {
                    return root.clientHeight;
                }
                const rect = readBoundingRect(root);
                return rect && Number.isFinite(rect.height) && rect.height > 0 ? rect.height : itemHeight * 10;
            };
            const renderWindow = (force) => {
                if (disposed) {
                    return;
                }
                const total = items.length;
                if (total === 0) {
                    startIndex = 0;
                    endIndex = -1;
                    renderedVersion = renderVersion;
                    spacer.hidden = emptyNode !== null;
                    spacer.style.height = "0px";
                    viewport.style.transform = "translateY(0px)";
                    viewport.replaceChildren();
                    if (emptyNode !== null) {
                        emptyNode.hidden = false;
                    }
                    return;
                }
                const scrollTop = Number.isFinite(root.scrollTop) && root.scrollTop > 0 ? root.scrollTop : 0;
                const viewportHeight = readViewportHeight();
                const firstVisible = Math.floor(scrollTop / itemHeight);
                const lastVisible = Math.floor((scrollTop + viewportHeight - 1) / itemHeight);
                const nextStart = Math.max(0, Math.min(total - 1, firstVisible - overscan));
                const nextEnd = Math.min(total - 1, Math.max(firstVisible, lastVisible) + overscan);
                if (!force && renderedVersion === renderVersion && nextStart === startIndex && nextEnd === endIndex) {
                    return;
                }
                startIndex = nextStart;
                endIndex = nextEnd;
                renderedVersion = renderVersion;
                spacer.hidden = false;
                if (emptyNode !== null) {
                    emptyNode.hidden = true;
                }
                spacer.style.height = `${total * itemHeight}px`;
                viewport.style.transform = `translateY(${nextStart * itemHeight}px)`;
                const fragment = doc.createDocumentFragment();
                if (renderItem !== null) {
                    for (let index = nextStart; index <= nextEnd; index += 1) {
                        const row = renderItem(items[index], index);
                        if (isDomNode(row)) {
                            fragment.appendChild(row);
                        }
                    }
                }
                viewport.replaceChildren(fragment);
            };
            const dispose = () => {
                if (disposed) {
                    return;
                }
                disposed = true;
                linked.unlink();
                if (resizeObserver !== null) {
                    resizeObserver.disconnect();
                    resizeObserver = null;
                }
                localController.abort();
                items = [];
                startIndex = 0;
                endIndex = -1;
                viewport.replaceChildren();
            };
            const linked = linkAbortSignal(opts.signal, dispose);
            if (linked.alreadyAborted) {
                dispose();
            } else {
                attachListener(root, "scroll", () => renderWindow(false), localController.signal, { passive: true });
                const ResizeObserverCtor =
                    doc?.defaultView?.ResizeObserver ?? (typeof globalThis !== "undefined" ? globalThis.ResizeObserver : null);
                if (typeof ResizeObserverCtor === "function") {
                    try {
                        const observer = new ResizeObserverCtor(() => renderWindow(false));
                        observer.observe(root);
                        resizeObserver = observer;
                    } catch {
                        // Ignore ResizeObserver restrictions in minimal environments.
                        resizeObserver = null;
                    }
                }
                renderWindow(true);
            }
            return {
                dispose,
                getVisibleRange: () => ({ endIndex, startIndex }),
                refresh() {
                    if (disposed) {
                        return;
                    }
                    renderVersion += 1;
                    renderWindow(true);
                },
                root,
                scrollToIndex(index, align = "start") {
                    if (disposed || items.length === 0 || !Number.isFinite(index)) {
                        return;
                    }
                    const safeIndex = clampNumber(Math.floor(index), 0, items.length - 1);
                    const viewportHeight = readViewportHeight();
                    const currentScrollTop = Number.isFinite(root.scrollTop) && root.scrollTop > 0 ? root.scrollTop : 0;
                    const itemTop = safeIndex * itemHeight;
                    const itemBottom = itemTop + itemHeight;
                    const maxTop = Math.max(0, items.length * itemHeight - viewportHeight);
                    let targetTop = itemTop;
                    if (align === "center") {
                        targetTop = itemTop - Math.max(0, (viewportHeight - itemHeight) / 2);
                    } else if (align === "end") {
                        targetTop = itemBottom - viewportHeight;
                    } else if (align === "auto") {
                        targetTop = itemTop < currentScrollTop ? itemTop : itemBottom > currentScrollTop + viewportHeight ? itemBottom - viewportHeight : currentScrollTop;
                    }
                    root.scrollTop = clampNumber(targetTop, 0, maxTop);
                    renderWindow(false);
                },
                setItems(nextItems) {
                    if (disposed) {
                        return;
                    }
                    items = Array.isArray(nextItems) ? [...nextItems] : [];
                    const maxTop = Math.max(0, items.length * itemHeight - readViewportHeight());
                    if (Number.isFinite(root.scrollTop) && root.scrollTop > maxTop) {
                        root.scrollTop = maxTop;
                    }
                    renderVersion += 1;
                    renderWindow(true);
                },
            };
        },
    });
}
