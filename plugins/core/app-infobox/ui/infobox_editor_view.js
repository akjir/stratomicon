// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Archetype 3 inline editor for `app-infobox::infobox` blocks:
 * - Header controls (title, subtitle, badge, badge tone, layout, accent rail)
 * - Dynamic embeddable `slot` manager with quick `Add image` shortcut (when `app-media::image` is
 *   active) and generic `Embed block...` picker from `ActiveSchema.blockRules`, live host-mediated
 *   `nom.mountChildBlock(...)` preview/inline editing, scoped `Escape`, and Archetype 6 disabled
 *   degradation
 * - Ordered body editor for `section` separators and queryable direct top-level `any_field` rows
 *   with UTF-8 display labels, optional query-key reveal/edit, multi-value `arg rest` rows,
 *   `nom.registerInlineField` (`[[` autocomplete), and `nom.onRegisterFormatHandler`
 */

import {
    ACCENT_VALUES,
    APP_INFOBOX_BLOCK_DIRECTIVE,
    BADGE_TONE_VALUES,
    LAYOUT_VALUES,
    MAX_INFOBOX_ROWS,
    MAX_INFOBOX_SECTIONS,
    MAX_INFOBOX_SLOTS,
    MAX_ROW_VALUES,
    SLOT_PLACEMENT_VALUES,
    allocateSubBlockId,
    collectModelSubBlockIds,
    collectRowKeys,
    countModelItems,
    isValidNomFieldKey,
    scaffoldEmbeddedBlockFromRule,
    slugifyFieldKey,
} from "./infobox_model.js";

export const SLOW_EMBEDDED_MOUNT_WARN_MS = 1000;

/**
 * @typedef {import("./infobox_model.js").InfoboxAccent} InfoboxAccent
 * @typedef {import("./infobox_model.js").InfoboxBadgeTone} InfoboxBadgeTone
 * @typedef {import("./infobox_model.js").InfoboxItem} InfoboxItem
 * @typedef {import("./infobox_model.js").InfoboxLayout} InfoboxLayout
 * @typedef {import("./infobox_model.js").InfoboxModel} InfoboxModel
 * @typedef {import("./infobox_model.js").InfoboxRowItem} InfoboxRowItem
 * @typedef {import("./infobox_model.js").InfoboxSectionItem} InfoboxSectionItem
 * @typedef {import("./infobox_model.js").InfoboxSlotItem} InfoboxSlotItem
 * @typedef {import("./infobox_model.js").InfoboxSlotPlacement} InfoboxSlotPlacement
 */

/**
 * Renders inline-formatted text safely via `nom.renderInline` or plain text nodes.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<NomHandlerViewContext>} nom Block handler context.
 * @param {HTMLElement} target Target container element.
 * @param {string} rawText Raw string content.
 */
export function appendInlineText(documentObject, nom, target, rawText) {
    const text = String(rawText ?? "");
    if (text.length === 0) {
        return;
    }
    if (typeof nom.renderInline === "function") {
        target.appendChild(nom.renderInline(text));
    } else {
        target.appendChild(documentObject.createTextNode(text));
    }
}

/**
 * Builds an Archetype 6 read-only degradation card for an embedded child block whose plugin is
 * disabled or uninstalled (`NOM-EXT-001`).
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} childBlock Embedded child block AST node.
 * @param {Readonly<InactiveNomHandlerMatch> | null} inactiveHandler Optional inactive handler match.
 * @returns {HTMLDivElement}
 */
export function buildDisabledEmbeddedNotice(documentObject, childBlock, inactiveHandler) {
    const notice = documentObject.createElement("div");
    notice.className = "app-infobox-disabled-child";
    notice.setAttribute("data-disabled-embedded-directive", childBlock.directive);

    const header = documentObject.createElement("div");
    header.className = "app-infobox-disabled-child-header";

    const badge = documentObject.createElement("span");
    badge.className = "pill";
    badge.textContent = childBlock.directive;
    header.appendChild(badge);

    const title = documentObject.createElement("span");
    title.className = "app-infobox-disabled-child-title";
    title.textContent = inactiveHandler
        ? `Plugin "${inactiveHandler.pluginName}" is disabled`
        : `Embedded block "${childBlock.directive}" is unavailable`;
    header.appendChild(title);
    notice.appendChild(header);

    const note = documentObject.createElement("div");
    note.className = "app-infobox-disabled-child-note";
    note.textContent = "Read-only preview. Original .nom data is preserved losslessly.";
    notice.appendChild(note);

    const previewFields = (childBlock.children ?? []).filter((member) => member.kind === "field");
    if (previewFields.length > 0) {
        const list = documentObject.createElement("dl");
        list.className = "app-infobox-disabled-child-fields";
        for (const field of previewFields.slice(0, 6)) {
            const dt = documentObject.createElement("dt");
            dt.textContent = field.name;
            const dd = documentObject.createElement("dd");
            dd.textContent = (field.arguments ?? []).map((arg) => String(arg.value ?? "")).join(" ");
            list.append(dt, dd);
        }
        notice.appendChild(list);
    }

    return notice;
}

/**
 * Emits a bounded, path-free performance trace span (escalating to `warn` when slow) for `app-infobox`.
 * @param {Readonly<PluginLogApi> | null | undefined} log Optional plugin logger.
 * @param {string} event Stable diagnostic event name.
 * @param {Record<string, unknown>} fields Redacted timing and directive metadata fields.
 * @param {string | null} [slowMessage] Optional warning summary when duration exceeds threshold.
 */
export function logInfoboxTrace(log, event, fields, slowMessage = null) {
    if (!log) {
        return;
    }
    const isSlow = typeof slowMessage === "string" && slowMessage.length > 0;
    const logFn = isSlow ? log.warn : log.trace;
    if (typeof logFn !== "function") {
        return;
    }
    try {
        const result = logFn.call(log, event, fields, isSlow ? slowMessage : null);
        if (result && typeof result.catch === "function") {
            void result.catch(() => undefined);
        }
    } catch {
        // Logging failures must never break infobox rendering or disposal.
    }
}

/**
 * Emits a safe, non-recursive warning diagnostic for `app-infobox` operational degradations.
 * @param {Readonly<PluginLogApi> | null | undefined} log Optional plugin logger.
 * @param {string} event Stable snake_case diagnostic event name.
 * @param {Record<string, unknown>} fields Redacted diagnostic fields.
 * @param {string} message Concise factual summary message.
 */
export function logInfoboxWarning(log, event, fields, message) {
    if (typeof log?.warn !== "function") {
        return;
    }
    try {
        const result = log.warn(event, fields, message);
        if (result && typeof result.catch === "function") {
            void result.catch(() => undefined);
        }
    } catch {
        // Logging failures must never break infobox rendering or disposal.
    }
}

/**
 * Computes elapsed milliseconds rounded to 1 decimal place from `nowInfoboxPerformanceMs`.
 * @param {number} startMs Monotonic start timestamp.
 * @returns {number}
 */
export function measureInfoboxDurationMs(startMs) {
    return Math.round(Math.max(0, nowInfoboxPerformanceMs() - startMs) * 10) / 10;
}

/**
 * Reads a monotonic millisecond timestamp for infobox performance trace spans.
 * @returns {number}
 */
export function nowInfoboxPerformanceMs() {
    if (typeof globalThis.performance?.now === "function") {
        return globalThis.performance.now();
    }
    return Date.now();
}

/**
 * Extracts a safe, URL/path-redacted error classification string without reading numeric DOM codes.
 * @param {unknown} error Caught exception.
 * @returns {string}
 */
export function classifyInfoboxError(error) {
    if (error && typeof error === "object") {
        const record = /** @type {{ code?: unknown, name?: unknown }} */ (error);
        if (typeof record.code === "string" && record.code.trim().length > 0) {
            return record.code.trim().slice(0, 64);
        }
        if (typeof record.name === "string" && record.name.trim().length > 0) {
            return record.name.trim().slice(0, 64);
        }
    }
    return "unexpected_error";
}

/**
 * Mounts the interactive `app-infobox::infobox` inline editor inside `container`.
 * @param {HTMLElement} container Mount slot inside `<stratomicon-infobox-block>`.
 * @param {{
 *   documentObject: Document,
 *   initialModel: InfoboxModel,
 *   log?: Readonly<PluginLogApi> | null,
 *   nom: Readonly<NomHandlerViewContext>,
 *   onModelChange: (nextModel: InfoboxModel) => void,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Editor configuration.
 * @returns {{
 *   dispose: () => void,
 *   syncExternalModel: (nextModel: InfoboxModel, nextNom: Readonly<NomHandlerViewContext>) => void,
 *   trimMemory: () => void,
 *   updateTheme: (nextTheme: string) => void,
 * }}
 */
export function mountInfoboxEditorView(container, options) {
    const { documentObject, log = null, onModelChange, ui = null } = options;
    let activeNom = options.nom;
    let model = options.initialModel;
    let disposed = false;
    let renderGeneration = 0;
    const editorAbortController = new AbortController();

    /** @type {Set<string>} */
    const autoSlugKeys = new Set();
    /** @type {Set<string>} */
    const revealedKeyRows = new Set();
    /** @type {string | null} */
    let activeEmbeddedKey = null;
    /** @type {HTMLInputElement | HTMLTextAreaElement | null} */
    let lastFocusedInlineInput = null;
    /** @type {Map<string, MountedEmbeddedChildBlockHandle>} */
    const mountedChildHandles = new Map();

    const root = documentObject.createElement("div");
    root.className = "app-infobox-editor";
    root.setAttribute("data-infobox-editor", "true");

    root.addEventListener(
        "keydown",
        (event) => {
            const keyboardEvent = /** @type {KeyboardEvent} */ (event);
            if (keyboardEvent.isComposing || keyboardEvent.keyCode === 229) {
                return;
            }
            if (keyboardEvent.key === "Escape" && activeEmbeddedKey !== null) {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                activeEmbeddedKey = null;
                renderEditor();
                return;
            }
            if ((keyboardEvent.ctrlKey || keyboardEvent.metaKey) && keyboardEvent.key === "Enter") {
                keyboardEvent.preventDefault();
                activeNom.onCommitInline?.();
            }
        },
        { signal: editorAbortController.signal }
    );

    const disposeMountedChildren = () => {
        for (const [childKey, handle] of mountedChildHandles.entries()) {
            try {
                handle.dispose();
            } catch (error) {
                logInfoboxWarning(
                    log,
                    "embedded_child_dispose_failed",
                    { childKey, reason: classifyInfoboxError(error) },
                    "Embedded infobox child disposal failed"
                );
            }
        }
        mountedChildHandles.clear();
    };

    const emitModelChange = () => {
        if (!disposed) {
            onModelChange(model);
        }
    };

    const registerInlineTarget = (inputElement, onValueChange) => {
        inputElement.addEventListener("focus", () => {
            lastFocusedInlineInput = inputElement;
        });
        activeNom.registerInlineField?.(inputElement, onValueChange);
    };

    activeNom.onRegisterFormatHandler?.((formatKind) => {
        if (lastFocusedInlineInput !== null) {
            activeNom.onApplyFormat?.(lastFocusedInlineInput, formatKind);
        }
    });

    /**
     * Collects embeddable Top-Level `BlockRule`s permitted in the active entity, excluding
     * `app-infobox::infobox` to prevent self-embedding, keyed by directive for O(1) lookup.
     * @returns {Map<string, BlockRule>}
     */
    const getEmbeddableBlockRulesMap = () => {
        const schema = activeNom.activeSchema;
        if (!schema || !Array.isArray(schema.blockRules)) {
            return new Map();
        }
        const entityDirective = activeNom.file?.entity?.directive ?? "document";
        /** @type {Map<string, BlockRule>} */
        const byDirective = new Map();
        for (const rule of schema.blockRules) {
            if (!rule || rule.directive === APP_INFOBOX_BLOCK_DIRECTIVE) {
                continue;
            }
            const explicitDirectives =
                rule.appliesTo?.kind === "explicit" && Array.isArray(rule.appliesTo.directives)
                    ? new Set(rule.appliesTo.directives)
                    : null;
            const matchesExplicit = explicitDirectives !== null && explicitDirectives.has(entityDirective);
            const matchesWildcard = rule.appliesTo?.kind === "wildcard";
            if (!matchesExplicit && !matchesWildcard) {
                continue;
            }
            if (!byDirective.has(rule.directive) || matchesExplicit) {
                byDirective.set(rule.directive, rule);
            }
        }
        const sortedEntries = Array.from(byDirective.entries()).sort(([left], [right]) =>
            left.localeCompare(right)
        );
        return new Map(sortedEntries);
    };

    const addSlotWithDirective = (blockRule, placement = "hero") => {
        const counts = countModelItems(model);
        if (counts.slots >= MAX_INFOBOX_SLOTS) {
            return;
        }
        const usedIds = collectModelSubBlockIds(model);
        const slotId = allocateSubBlockId(usedIds, "sl");
        const childId = allocateSubBlockId(usedIds, "em");
        const embeddedChild = scaffoldEmbeddedBlockFromRule(blockRule, childId);
        /** @type {InfoboxSlotItem} */
        const nextSlot = {
            caption: "",
            embeddedBlocks: [embeddedChild],
            extraChildren: [],
            id: slotId,
            kind: "slot",
            placement: /** @type {InfoboxSlotPlacement} */ (placement),
        };
        if (placement === "body") {
            model.items.push(nextSlot);
        } else {
            model.items.unshift(nextSlot);
        }
        activeEmbeddedKey = `${slotId}:${childId}`;
        emitModelChange();
        renderEditor();
    };

    const buildHeaderEditorSection = () => {
        const section = documentObject.createElement("div");
        section.className = "app-infobox-editor-section";

        const heading = documentObject.createElement("div");
        heading.className = "app-infobox-editor-section-title";
        heading.textContent = "Header and layout";
        section.appendChild(heading);

        const primaryGrid = documentObject.createElement("div");
        primaryGrid.className = "app-infobox-editor-grid";

        const titleInput = buildLabeledInput(documentObject, {
            ariaLabel: "Infobox title",
            label: "Title",
            placeholder: "Card title (optional)",
            value: model.header.title,
        });
        const onTitleInput = (nextValue) => {
            model.header.title = nextValue;
            emitModelChange();
        };
        titleInput.input.addEventListener("input", () => onTitleInput(titleInput.input.value));
        registerInlineTarget(titleInput.input, onTitleInput);

        const subtitleInput = buildLabeledInput(documentObject, {
            ariaLabel: "Infobox subtitle",
            label: "Subtitle",
            placeholder: "Role, category, or region",
            value: model.header.subtitle,
        });
        const onSubtitleInput = (nextValue) => {
            model.header.subtitle = nextValue;
            emitModelChange();
        };
        subtitleInput.input.addEventListener("input", () =>
            onSubtitleInput(subtitleInput.input.value)
        );
        registerInlineTarget(subtitleInput.input, onSubtitleInput);

        const badgeInput = buildLabeledInput(documentObject, {
            ariaLabel: "Status badge",
            label: "Badge",
            placeholder: "Active, Canon, Draft...",
            value: model.header.badge,
        });
        badgeInput.input.addEventListener("input", () => {
            model.header.badge = badgeInput.input.value;
            emitModelChange();
        });

        primaryGrid.append(titleInput.group, subtitleInput.group, badgeInput.group);

        const styleGrid = documentObject.createElement("div");
        styleGrid.className = "app-infobox-editor-grid";

        const layoutSelect = buildLabeledSelect(documentObject, {
            label: "Layout",
            options: LAYOUT_VALUES.map((value) => ({
                label: formatLayoutOptionLabel(value),
                value,
            })),
            value: model.header.layout,
        });
        layoutSelect.select.addEventListener("change", () => {
            model.header.layout = /** @type {InfoboxLayout} */ (layoutSelect.select.value);
            emitModelChange();
        });

        const badgeToneSelect = buildLabeledSelect(documentObject, {
            label: "Badge tone",
            options: BADGE_TONE_VALUES.map((value) => ({
                label: capitalizeFirst(value),
                value,
            })),
            value: model.header.badgeTone,
        });
        badgeToneSelect.select.addEventListener("change", () => {
            model.header.badgeTone = /** @type {InfoboxBadgeTone} */ (badgeToneSelect.select.value);
            emitModelChange();
        });

        const accentSelect = buildLabeledSelect(documentObject, {
            label: "Accent bar",
            options: ACCENT_VALUES.map((value) => ({
                label: capitalizeFirst(value),
                value,
            })),
            value: model.header.accent,
        });
        accentSelect.select.addEventListener("change", () => {
            model.header.accent = /** @type {InfoboxAccent} */ (accentSelect.select.value);
            emitModelChange();
        });

        styleGrid.append(layoutSelect.group, badgeToneSelect.group, accentSelect.group);
        section.append(primaryGrid, styleGrid);
        return { focusTarget: titleInput.input, section };
    };

    const buildSlotItemEditor = (slotItem, itemIndex, currentGen) => {
        const card = documentObject.createElement("div");
        card.className = "app-infobox-editor-slot";
        card.setAttribute("data-slot-id", slotItem.id);

        const topBar = documentObject.createElement("div");
        topBar.className = "app-infobox-editor-item-header";

        const pill = documentObject.createElement("span");
        pill.className = "pill";
        pill.textContent = "Embedded slot";
        topBar.appendChild(pill);

        const placementSelect = documentObject.createElement("select");
        placementSelect.className = "select-input app-infobox-editor-compact-select";
        placementSelect.setAttribute("aria-label", "Slot placement");
        for (const placement of SLOT_PLACEMENT_VALUES) {
            const opt = documentObject.createElement("option");
            opt.value = placement;
            opt.textContent = capitalizeFirst(placement);
            placementSelect.appendChild(opt);
        }
        placementSelect.value = slotItem.placement;
        placementSelect.addEventListener("change", () => {
            slotItem.placement = /** @type {InfoboxSlotPlacement} */ (placementSelect.value);
            emitModelChange();
        });
        topBar.appendChild(placementSelect);

        const captionInput = documentObject.createElement("input");
        captionInput.type = "text";
        captionInput.className = "text-input app-infobox-editor-inline-input";
        captionInput.placeholder = "Optional slot caption";
        captionInput.setAttribute("aria-label", "Slot caption");
        captionInput.value = slotItem.caption;
        captionInput.addEventListener("input", () => {
            slotItem.caption = captionInput.value;
            emitModelChange();
        });
        topBar.appendChild(captionInput);

        topBar.appendChild(buildItemOrderButtons(itemIndex));
        card.appendChild(topBar);

        const childrenWrap = documentObject.createElement("div");
        childrenWrap.className = "app-infobox-editor-slot-children";
        for (let childIndex = 0; childIndex < slotItem.embeddedBlocks.length; childIndex += 1) {
            const childBlock = slotItem.embeddedBlocks[childIndex];
            const childKey = `${slotItem.id}:${childBlock.id}`;
            const isChildEditing = activeEmbeddedKey === childKey;

            const childBox = documentObject.createElement("div");
            childBox.className = isChildEditing
                ? "app-infobox-editor-embedded is-editing"
                : "app-infobox-editor-embedded";
            childBox.setAttribute("data-embedded-directive", childBlock.directive);

            const childBar = documentObject.createElement("div");
            childBar.className = "app-infobox-editor-embedded-bar";
            const directiveTag = documentObject.createElement("span");
            directiveTag.className = "app-infobox-editor-key-badge";
            directiveTag.textContent = childBlock.directive;
            childBar.appendChild(directiveTag);

            const editToggle = documentObject.createElement("button");
            editToggle.type = "button";
            editToggle.className = "btn btn-xs btn-ghost";
            editToggle.textContent = isChildEditing ? "Done editing" : "Edit block";
            preventMouseDownFocusLoss(editToggle);
            editToggle.addEventListener("click", (event) => {
                event.stopPropagation();
                activeEmbeddedKey = isChildEditing ? null : childKey;
                renderEditor();
            });

            const removeChildBtn = documentObject.createElement("button");
            removeChildBtn.type = "button";
            removeChildBtn.className = "btn btn-xs btn-ghost btn-ghost-danger";
            removeChildBtn.textContent = "Remove";
            preventMouseDownFocusLoss(removeChildBtn);
            removeChildBtn.addEventListener("click", (event) => {
                event.stopPropagation();
                if (activeEmbeddedKey === childKey) {
                    activeEmbeddedKey = null;
                }
                slotItem.embeddedBlocks.splice(childIndex, 1);
                if (slotItem.embeddedBlocks.length === 0) {
                    model.items.splice(itemIndex, 1);
                }
                emitModelChange();
                renderEditor();
            });

            childBar.append(editToggle, removeChildBtn);
            childBox.appendChild(childBar);

            const mountHost = documentObject.createElement("div");
            mountHost.className = "app-infobox-editor-embedded-host";
            childBox.appendChild(mountHost);
            childrenWrap.appendChild(childBox);

            const entityId = activeNom.file?.entity?.id ?? "";
            const parentId = activeNom.block?.id ?? "";
            const diagnosticsAddress =
                entityId && parentId ? `${entityId}:${parentId}:${slotItem.id}:${childBlock.id}` : null;

            if (typeof activeNom.mountChildBlock === "function") {
                const mountStartMs = nowInfoboxPerformanceMs();
                void activeNom
                    .mountChildBlock(mountHost, childBlock, {
                        diagnosticsAddress,
                        isEditing: isChildEditing,
                        onCancelInline: () => {
                            if (activeEmbeddedKey === childKey) {
                                activeEmbeddedKey = null;
                                renderEditor();
                            }
                        },
                        onCommitInline: () => {
                            if (activeEmbeddedKey === childKey) {
                                activeEmbeddedKey = null;
                                emitModelChange();
                                renderEditor();
                            }
                            return true;
                        },
                        onDirtyChange: () => emitModelChange(),
                        onInputBlock: (updatedChild) => {
                            slotItem.embeddedBlocks[childIndex] =
                                /** @type {NomBlock & { kind: "sub_block" }} */ (updatedChild);
                            emitModelChange();
                        },
                        onMutateBlock: (updatedChild) => {
                            slotItem.embeddedBlocks[childIndex] =
                                /** @type {NomBlock & { kind: "sub_block" }} */ (updatedChild);
                            emitModelChange();
                            return true;
                        },
                        onStartEdit: () => {
                            activeEmbeddedKey = childKey;
                            renderEditor();
                        },
                        readOnly: false,
                    })
                    .then((handle) => {
                        if (disposed || renderGeneration !== currentGen) {
                            handle?.dispose();
                            return;
                        }
                        const durationMs = measureInfoboxDurationMs(mountStartMs);
                        logInfoboxTrace(
                            log,
                            "infobox.embedded_child_mount",
                            {
                                directive: childBlock.directive,
                                duration_ms: durationMs,
                                mode: "edit",
                                status: handle !== null ? "ok" : "disabled",
                            },
                            durationMs >= SLOW_EMBEDDED_MOUNT_WARN_MS
                                ? "Slow edit embedded infobox child mount"
                                : null
                        );
                        if (handle !== null) {
                            const existingHandle = mountedChildHandles.get(childKey);
                            if (existingHandle && existingHandle !== handle) {
                                try {
                                    existingHandle.dispose();
                                } catch (error) {
                                    logInfoboxWarning(
                                        log,
                                        "embedded_child_dispose_failed",
                                        { childKey, reason: classifyInfoboxError(error) },
                                        "Embedded infobox child disposal failed before overwrite"
                                    );
                                }
                            }
                            mountedChildHandles.set(childKey, handle);
                        } else {
                            editToggle.disabled = true;
                            const inactive =
                                activeNom.resolveInactiveChildBlockHandler?.(
                                    childBlock.directive
                                ) ?? null;
                            mountHost.replaceChildren(
                                buildDisabledEmbeddedNotice(documentObject, childBlock, inactive)
                            );
                        }
                    })
                    .catch((error) => {
                        if (disposed || renderGeneration !== currentGen) {
                            return;
                        }
                        logInfoboxWarning(
                            log,
                            "embedded_child_mount_failed",
                            {
                                directive: childBlock.directive,
                                duration_ms: measureInfoboxDurationMs(mountStartMs),
                                mode: "edit",
                                reason: classifyInfoboxError(error),
                            },
                            "Failed to mount embedded child block in infobox editor"
                        );
                        editToggle.disabled = true;
                        const inactive =
                            activeNom.resolveInactiveChildBlockHandler?.(childBlock.directive) ??
                            null;
                        mountHost.replaceChildren(
                            buildDisabledEmbeddedNotice(documentObject, childBlock, inactive)
                        );
                    });
            }
        }
        card.appendChild(childrenWrap);
        return card;
    };

    const buildSectionItemEditor = (sectionItem, itemIndex) => {
        const row = documentObject.createElement("div");
        row.className = "app-infobox-editor-section-row";

        const badge = documentObject.createElement("span");
        badge.className = "pill";
        badge.textContent = "Section";

        const titleInput = documentObject.createElement("input");
        titleInput.type = "text";
        titleInput.className = "text-input app-infobox-editor-inline-input";
        titleInput.placeholder = "Section heading";
        titleInput.setAttribute("aria-label", "Section title");
        titleInput.value = sectionItem.title;
        titleInput.addEventListener("input", () => {
            sectionItem.title = titleInput.value;
            emitModelChange();
        });

        const collapseToggle = buildSectionCollapseToggle(documentObject, ui, {
            checked: Boolean(sectionItem.collapsed),
            onChange: (checked) => {
                sectionItem.collapsed = checked;
                emitModelChange();
            },
            signal: editorAbortController.signal,
        });

        row.append(badge, titleInput, collapseToggle.root, buildItemOrderButtons(itemIndex));
        return row;
    };

    const buildFieldItemEditor = (rowItem, itemIndex) => {
        const card = documentObject.createElement("div");
        card.className = "app-infobox-editor-row";
        card.setAttribute("data-field-key", rowItem.key);

        const topRow = documentObject.createElement("div");
        topRow.className = "app-infobox-editor-row-header";

        const labelInput = documentObject.createElement("input");
        labelInput.type = "text";
        labelInput.className = "text-input app-infobox-editor-label-input";
        labelInput.placeholder = "Label (e.g. Region, Ruler)";
        labelInput.setAttribute("aria-label", "Field label");
        labelInput.value = rowItem.label;

        const keyBadgeBtn = documentObject.createElement("button");
        keyBadgeBtn.type = "button";
        keyBadgeBtn.className = "btn btn-xs btn-ghost app-infobox-editor-key-toggle";
        keyBadgeBtn.textContent = `Key: ${rowItem.key}`;
        keyBadgeBtn.title = "Show or edit the .nom query key";
        preventMouseDownFocusLoss(keyBadgeBtn);
        keyBadgeBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            if (revealedKeyRows.has(rowItem.key)) {
                revealedKeyRows.delete(rowItem.key);
            } else {
                revealedKeyRows.add(rowItem.key);
            }
            renderEditor();
        });

        labelInput.addEventListener("input", () => {
            rowItem.label = labelInput.value;
            if (autoSlugKeys.has(rowItem.key) && labelInput.value.trim().length > 0) {
                const otherKeys = collectRowKeys(model, itemIndex);
                const nextKey = slugifyFieldKey(labelInput.value, otherKeys);
                if (nextKey !== rowItem.key) {
                    autoSlugKeys.delete(rowItem.key);
                    autoSlugKeys.add(nextKey);
                    if (revealedKeyRows.delete(rowItem.key)) {
                        revealedKeyRows.add(nextKey);
                    }
                    rowItem.key = nextKey;
                    keyBadgeBtn.textContent = `Key: ${rowItem.key}`;
                    card.setAttribute("data-field-key", rowItem.key);
                }
            }
            emitModelChange();
        });

        topRow.append(labelInput, keyBadgeBtn, buildItemOrderButtons(itemIndex));
        card.appendChild(topRow);

        if (revealedKeyRows.has(rowItem.key)) {
            const keyRow = documentObject.createElement("div");
            keyRow.className = "app-infobox-editor-key-row";
            const keyInput = documentObject.createElement("input");
            keyInput.type = "text";
            keyInput.className = "text-input app-infobox-editor-key-input";
            keyInput.value = rowItem.key;
            keyInput.setAttribute("aria-label", "Query field key");
            const keyError = documentObject.createElement("span");
            keyError.className = "app-infobox-editor-inline-error";
            keyError.hidden = true;

            keyInput.addEventListener("input", () => {
                const candidate = keyInput.value.trim();
                const otherKeys = collectRowKeys(model, itemIndex);
                if (!isValidNomFieldKey(candidate)) {
                    keyError.textContent = "Use ASCII letters, digits, _ or - (start with letter/_).";
                    keyError.hidden = false;
                    return;
                }
                if (otherKeys.has(candidate)) {
                    keyError.textContent = `Duplicate key "${candidate}".`;
                    keyError.hidden = false;
                    return;
                }
                keyError.hidden = true;
                autoSlugKeys.delete(rowItem.key);
                revealedKeyRows.delete(rowItem.key);
                revealedKeyRows.add(candidate);
                rowItem.key = candidate;
                keyBadgeBtn.textContent = `Key: ${candidate}`;
                card.setAttribute("data-field-key", candidate);
                emitModelChange();
            });
            keyRow.append(keyInput, keyError);
            card.appendChild(keyRow);
        }

        const valuesWrap = documentObject.createElement("div");
        valuesWrap.className = "app-infobox-editor-values";
        for (let valIndex = 0; valIndex < rowItem.values.length; valIndex += 1) {
            const valRow = documentObject.createElement("div");
            valRow.className = "app-infobox-editor-value-row";

            const valInput = documentObject.createElement("input");
            valInput.type = "text";
            valInput.className = "text-input app-infobox-editor-value-input";
            valInput.placeholder = "Value (supports [[links]] and **formatting**)";
            valInput.setAttribute(
                "aria-label",
                `${rowItem.label || rowItem.key} value ${valIndex + 1}`
            );
            valInput.value = rowItem.values[valIndex] ?? "";
            const onValChange = (nextValue) => {
                rowItem.values[valIndex] = nextValue;
                if (nextValue.trim().length > 0) {
                    autoSlugKeys.delete(rowItem.key);
                }
                emitModelChange();
            };
            valInput.addEventListener("input", () => onValChange(valInput.value));
            registerInlineTarget(valInput, onValChange);
            valRow.appendChild(valInput);

            if (rowItem.values.length > 1) {
                const delValBtn = documentObject.createElement("button");
                delValBtn.type = "button";
                delValBtn.className = "btn btn-xs btn-ghost btn-ghost-danger";
                delValBtn.textContent = "Remove";
                delValBtn.setAttribute("aria-label", "Remove value");
                preventMouseDownFocusLoss(delValBtn);
                delValBtn.addEventListener("click", (event) => {
                    event.stopPropagation();
                    rowItem.values.splice(valIndex, 1);
                    emitModelChange();
                    renderEditor();
                });
                valRow.appendChild(delValBtn);
            }
            valuesWrap.appendChild(valRow);
        }

        if (rowItem.values.length < MAX_ROW_VALUES) {
            const addValBtn = documentObject.createElement("button");
            addValBtn.type = "button";
            addValBtn.className = "btn btn-xs btn-ghost app-infobox-editor-add-val-btn";
            addValBtn.textContent = "+ Add value";
            preventMouseDownFocusLoss(addValBtn);
            addValBtn.addEventListener("click", (event) => {
                event.stopPropagation();
                rowItem.values.push("");
                emitModelChange();
                renderEditor();
            });
            valuesWrap.appendChild(addValBtn);
        }

        card.appendChild(valuesWrap);
        return card;
    };

    const buildItemOrderButtons = (itemIndex) => {
        const group = documentObject.createElement("div");
        group.className = "app-infobox-editor-order-group";

        const upBtn = documentObject.createElement("button");
        upBtn.type = "button";
        upBtn.className = "btn btn-xs btn-ghost";
        upBtn.textContent = "Up";
        upBtn.disabled = itemIndex <= 0;
        preventMouseDownFocusLoss(upBtn);
        upBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            if (itemIndex > 0) {
                const moved = model.items[itemIndex];
                model.items[itemIndex] = model.items[itemIndex - 1];
                model.items[itemIndex - 1] = moved;
                emitModelChange();
                renderEditor();
            }
        });

        const downBtn = documentObject.createElement("button");
        downBtn.type = "button";
        downBtn.className = "btn btn-xs btn-ghost";
        downBtn.textContent = "Down";
        downBtn.disabled = itemIndex >= model.items.length - 1;
        preventMouseDownFocusLoss(downBtn);
        downBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            if (itemIndex < model.items.length - 1) {
                const moved = model.items[itemIndex];
                model.items[itemIndex] = model.items[itemIndex + 1];
                model.items[itemIndex + 1] = moved;
                emitModelChange();
                renderEditor();
            }
        });

        const removeBtn = documentObject.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "btn btn-xs btn-ghost btn-ghost-danger";
        removeBtn.textContent = "Remove";
        preventMouseDownFocusLoss(removeBtn);
        removeBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            const removed = model.items.splice(itemIndex, 1)[0];
            if (removed?.kind === "row") {
                autoSlugKeys.delete(removed.key);
                revealedKeyRows.delete(removed.key);
            } else if (
                removed?.kind === "slot" &&
                activeEmbeddedKey !== null &&
                activeEmbeddedKey.startsWith(`${removed.id}:`)
            ) {
                activeEmbeddedKey = null;
            }
            emitModelChange();
            renderEditor();
        });

        group.append(upBtn, downBtn, removeBtn);
        return group;
    };

    const buildAddControlsBar = () => {
        const bar = documentObject.createElement("div");
        bar.className = "app-infobox-editor-add-bar";
        const counts = countModelItems(model);

        const addRowBtn = documentObject.createElement("button");
        addRowBtn.type = "button";
        addRowBtn.className = "btn btn-xs";
        addRowBtn.textContent = "+ Add field";
        addRowBtn.disabled = counts.rows >= MAX_INFOBOX_ROWS;
        preventMouseDownFocusLoss(addRowBtn);
        addRowBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            const existingKeys = collectRowKeys(model);
            const newKey = slugifyFieldKey("field", existingKeys);
            autoSlugKeys.add(newKey);
            model.items.push({
                key: newKey,
                kind: "row",
                label: "",
                values: [""],
            });
            emitModelChange();
            renderEditor();
        });
        bar.appendChild(addRowBtn);

        const addSectionBtn = documentObject.createElement("button");
        addSectionBtn.type = "button";
        addSectionBtn.className = "btn btn-xs";
        addSectionBtn.textContent = "+ Add section";
        addSectionBtn.disabled = counts.sections >= MAX_INFOBOX_SECTIONS;
        preventMouseDownFocusLoss(addSectionBtn);
        addSectionBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            const usedIds = collectModelSubBlockIds(model);
            model.items.push({
                collapsed: false,
                extraChildren: [],
                id: allocateSubBlockId(usedIds, "sec"),
                kind: "section",
                title: "Details",
            });
            emitModelChange();
            renderEditor();
        });
        bar.appendChild(addSectionBtn);

        const embeddableByDirective = getEmbeddableBlockRulesMap();
        const imageRule = embeddableByDirective.get("app-media::image") ?? null;
        if (imageRule && counts.slots < MAX_INFOBOX_SLOTS) {
            const addImageBtn = documentObject.createElement("button");
            addImageBtn.type = "button";
            addImageBtn.className = "btn btn-xs";
            addImageBtn.textContent = "+ Add image";
            addImageBtn.setAttribute("data-infobox-action", "add-image-slot");
            preventMouseDownFocusLoss(addImageBtn);
            addImageBtn.addEventListener("click", (event) => {
                event.stopPropagation();
                addSlotWithDirective(imageRule, "hero");
            });
            bar.appendChild(addImageBtn);
        }

        if (embeddableByDirective.size > 0 && counts.slots < MAX_INFOBOX_SLOTS) {
            const embedSelect = documentObject.createElement("select");
            embedSelect.className = "select-input app-infobox-editor-embed-select";
            embedSelect.setAttribute("aria-label", "Embed block in slot");
            embedSelect.setAttribute("data-infobox-action", "embed-block-picker");

            const placeholderOpt = documentObject.createElement("option");
            placeholderOpt.value = "";
            placeholderOpt.textContent = "+ Embed block...";
            embedSelect.appendChild(placeholderOpt);

            for (const rule of embeddableByDirective.values()) {
                const option = documentObject.createElement("option");
                option.value = rule.directive;
                option.textContent = rule.directive;
                embedSelect.appendChild(option);
            }
            embedSelect.value = "";
            embedSelect.addEventListener("change", (event) => {
                event.stopPropagation();
                const selectedDirective = embedSelect.value;
                embedSelect.value = "";
                const matched = embeddableByDirective.get(selectedDirective) ?? null;
                if (matched) {
                    const preferredPlacement =
                        selectedDirective === "app-media::image" ||
                        selectedDirective === "app-media::video"
                            ? "hero"
                            : "body";
                    addSlotWithDirective(matched, preferredPlacement);
                }
            });
            bar.appendChild(embedSelect);
        }

        return bar;
    };

    const renderEditor = () => {
        if (disposed) {
            return;
        }
        renderGeneration += 1;
        const currentGen = renderGeneration;
        disposeMountedChildren();
        lastFocusedInlineInput = null;
        if (activeEmbeddedKey !== null && !hasEmbeddedChildKey(model, activeEmbeddedKey)) {
            activeEmbeddedKey = null;
        }

        const fragment = documentObject.createDocumentFragment();
        const headerBundle = buildHeaderEditorSection();
        fragment.appendChild(headerBundle.section);

        const itemsSection = documentObject.createElement("div");
        itemsSection.className = "app-infobox-editor-section";
        const itemsHeading = documentObject.createElement("div");
        itemsHeading.className = "app-infobox-editor-section-title";
        itemsHeading.textContent = "Fields, sections, and embedded slots";
        itemsSection.appendChild(itemsHeading);

        const itemsList = documentObject.createElement("div");
        itemsList.className = "app-infobox-editor-items";
        for (let index = 0; index < model.items.length; index += 1) {
            const item = model.items[index];
            if (item.kind === "slot") {
                itemsList.appendChild(buildSlotItemEditor(item, index, currentGen));
            } else if (item.kind === "section") {
                itemsList.appendChild(buildSectionItemEditor(item, index));
            } else {
                itemsList.appendChild(buildFieldItemEditor(item, index));
            }
        }
        itemsSection.appendChild(itemsList);
        itemsSection.appendChild(buildAddControlsBar());
        fragment.appendChild(itemsSection);

        if (typeof ui?.dom?.preserveScrollPosition === "function") {
            ui.dom.preserveScrollPosition(root, () => {
                root.replaceChildren(fragment);
            });
        } else {
            root.replaceChildren(fragment);
        }
        activeNom.onRegisterFocusTarget?.(headerBundle.focusTarget);
    };

    container.replaceChildren(root);
    renderEditor();

    return {
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            renderGeneration += 1;
            editorAbortController.abort();
            disposeMountedChildren();
            lastFocusedInlineInput = null;
            root.replaceChildren();
        },
        syncExternalModel(nextModel, nextNom) {
            if (disposed) {
                return;
            }
            activeNom = nextNom;
            model = nextModel;
            renderEditor();
        },
        trimMemory() {
            for (const handle of mountedChildHandles.values()) {
                handle.trimMemory();
            }
        },
        updateTheme(nextTheme) {
            for (const handle of mountedChildHandles.values()) {
                handle.update({ theme: nextTheme });
            }
        },
    };
}

/**
 * Builds one labeled text input group inside the infobox editor.
 * @param {Document} documentObject DOM document factory.
 * @param {{ ariaLabel: string, label: string, placeholder: string, value: string }} spec Input metadata.
 * @returns {{ group: HTMLDivElement, input: HTMLInputElement }}
 */
function buildLabeledInput(documentObject, spec) {
    const group = documentObject.createElement("div");
    group.className = "app-infobox-editor-field";
    const labelEl = documentObject.createElement("label");
    labelEl.className = "app-infobox-editor-field-label";
    labelEl.textContent = spec.label;
    const input = documentObject.createElement("input");
    input.type = "text";
    input.className = "text-input";
    input.placeholder = spec.placeholder;
    input.value = spec.value;
    input.setAttribute("aria-label", spec.ariaLabel);
    group.append(labelEl, input);
    return { group, input };
}

/**
 * Builds one labeled `<select>` group inside the infobox editor.
 * @param {Document} documentObject DOM document factory.
 * @param {{ label: string, options: Array<{ label: string, value: string }>, value: string }} spec Select metadata.
 * @returns {{ group: HTMLDivElement, select: HTMLSelectElement }}
 */
function buildLabeledSelect(documentObject, spec) {
    const group = documentObject.createElement("div");
    group.className = "app-infobox-editor-field";
    const labelEl = documentObject.createElement("label");
    labelEl.className = "app-infobox-editor-field-label";
    labelEl.textContent = spec.label;
    const select = documentObject.createElement("select");
    select.className = "select-input";
    select.setAttribute("aria-label", spec.label);
    for (const opt of spec.options) {
        const optionEl = documentObject.createElement("option");
        optionEl.value = opt.value;
        optionEl.textContent = opt.label;
        select.appendChild(optionEl);
    }
    select.value = spec.value;
    group.append(labelEl, select);
    return { group, select };
}

/**
 * Builds a `STRAT-UI` bubble switch (`role="switch"`, `.skit-toggle`) for the infobox section
 * collapsed setting with identical fallback markup when `ui` is unavailable.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host `STRAT-UI` kit.
 * @param {{ checked: boolean, onChange: (checked: boolean) => void, signal?: AbortSignal }} spec Toggle metadata.
 * @returns {{ button: HTMLButtonElement & { checked: boolean }, root: HTMLElement }}
 */
function buildSectionCollapseToggle(documentObject, ui, spec) {
    /** @type {UiToggleHandle} */
    let handle;
    if (typeof ui?.components?.createToggle === "function") {
        handle = ui.components.createToggle(documentObject, {
            ariaLabel: "Start section collapsed",
            checked: spec.checked,
            className: "app-infobox-editor-checkbox",
            label: "Collapsed",
            onChange: (checked) => spec.onChange(checked),
            signal: spec.signal,
        });
    } else {
        let checked = Boolean(spec.checked);
        const root = documentObject.createElement("div");
        root.className = "skit-toggle-row app-infobox-editor-checkbox";
        const info = documentObject.createElement("div");
        info.className = "skit-toggle-info";
        const labelSpan = documentObject.createElement("span");
        labelSpan.className = "skit-toggle-label";
        labelSpan.textContent = "Collapsed";
        info.appendChild(labelSpan);
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "skit-toggle";
        button.setAttribute("role", "switch");
        button.setAttribute("aria-label", "Start section collapsed");
        button.setAttribute("aria-checked", String(checked));
        const thumb = documentObject.createElement("span");
        thumb.className = "skit-toggle-thumb";
        button.appendChild(thumb);
        const setChecked = (nextChecked) => {
            checked = Boolean(nextChecked);
            button.setAttribute("aria-checked", String(checked));
        };
        const setDisabled = (nextDisabled) => {
            button.disabled = Boolean(nextDisabled);
            if (button.disabled) {
                button.setAttribute("aria-disabled", "true");
            } else {
                button.removeAttribute("aria-disabled");
            }
        };
        button.addEventListener(
            "click",
            () => {
                if (button.disabled) {
                    return;
                }
                setChecked(!checked);
                spec.onChange(checked);
            },
            spec.signal ? { signal: spec.signal } : undefined
        );
        root.append(info, button);
        handle = {
            button,
            isChecked: () => checked,
            root,
            setChecked,
            setDisabled,
        };
    }
    const button = /** @type {HTMLButtonElement & { checked: boolean }} */ (handle.button);
    Object.defineProperty(button, "checked", {
        configurable: true,
        enumerable: true,
        get() {
            return handle.isChecked();
        },
        set(nextValue) {
            handle.setChecked(Boolean(nextValue));
        },
    });
    preventMouseDownFocusLoss(button);
    return { button, root: handle.root };
}

/**
 * Capitalizes the first ASCII character of a lowercase enum token.
 * @param {string} value Raw enum value.
 * @returns {string}
 */
function capitalizeFirst(value) {
    return value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : "";
}

/**
 * Returns true when `embeddedKey` (`<slotId>:<childId>`) still matches a live slot child in `model`.
 * @param {InfoboxModel} model Active infobox model.
 * @param {string} embeddedKey Composite key `${slotId}:${childId}`.
 * @returns {boolean}
 */
function hasEmbeddedChildKey(model, embeddedKey) {
    for (const item of model.items) {
        if (item.kind !== "slot") {
            continue;
        }
        for (const child of item.embeddedBlocks) {
            if (`${item.id}:${child.id}` === embeddedKey) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Formats a layout enum value into a Sentence-case option label.
 * @param {string} layout Layout enum token.
 * @returns {string}
 */
function formatLayoutOptionLabel(layout) {
    if (layout === "split-right") {
        return "Split right";
    }
    if (layout === "split-left") {
        return "Split left";
    }
    return "Full";
}

/**
 * Prevents button mousedown from stealing focus and triggering premature inline `focusout`.
 * @param {HTMLElement} element Interactive button element.
 */
function preventMouseDownFocusLoss(element) {
    element.addEventListener("mousedown", (event) => {
        event.preventDefault();
    });
}
