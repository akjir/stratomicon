// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Building block card shell, expanded inline edit frame, and plugin/generic mount orchestration
 * for `display_view.js`.
 */

import { buildBlockReorderHandle } from "./block_drag.js";
import { buildBlockInsertHandle, buildInlineBlockPickerCard } from "./block_insert_picker.js";
import { preventMouseDownFocusLoss } from "./block_ui_helpers.js";
import { MAX_HEADING_LEVEL, MIN_HEADING_LEVEL } from "./editor_model.js";
import { createEmbeddedChildBlockApi } from "./embedded_child_block_mount.js";
import {
    computeFixedBlockPolicy,
    formatBlockFixedLabel,
    getBlockActionCapabilities,
} from "./fixed_blocks_model.js";
import {
    hasSelectedText,
    inlineToDisplayText,
    renderInlineFragment,
} from "./inline.js";
import {
    findBlockRuleForEntityNode,
    getBlockFieldInt,
    getBlockFieldString,
} from "./nom_ast_helpers.js";
import { renderGenericBlockView } from "./schema_form_view.js";
import { createFormattingToolbar, formatBlockTypeLabel, syncAutoSizeTextareas } from "./views.js";

const EMPTY_DIAGNOSTICS = Object.freeze([]);

/**
 * @typedef {import("./fixed_blocks_model.js").BlockActionCapabilities} BlockActionCapabilities
 * @typedef {import("./fixed_blocks_model.js").FixedBlockPolicy} FixedBlockPolicy
 * @typedef {import("./workspace_model.js").AppBaseDisplayCallbacks} AppBaseDisplayCallbacks
 * @typedef {import("./workspace_model.js").AppBaseInlineTarget} AppBaseInlineTarget
 */

/**
 * Builds and mounts one `.block-card` inside `slotContainer`, resolving its body through
 * `shell.nomViews.mountBlockView` or falling back to `renderGenericBlockView`.
 * @param {{
 *   activeEntity: NomEntity,
 *   activeFile: NomFile,
 *   allowedBlockRules?: Array<BlockRule> | null,
 *   block: NomBlock,
 *   blockIndex: number,
 *   callbacks: AppBaseDisplayCallbacks,
 *   detail: EntityDetail,
 *   diagnosticsByBlockId?: Map<string, Array<ValidationDiagnostic>> | null,
 *   documentObject: Document,
 *   editingTarget: AppBaseInlineTarget | null,
 *   entities?: Array<EntitySummary> | null,
 *   entityLookup: Map<string, EntitySummary>,
 *   fixedPolicy?: FixedBlockPolicy | null,
 *   getCurrentTheme: () => string,
 *   headingNumberMap: Map<string, string | null>,
 *   highlightedBlockId?: string | null,
 *   isRenderStale: () => boolean,
 *   mountedHandles: Array<{ handle: MountedNomPluginViewHandle, nomContext: NomHandlerViewContext }>,
 *   onMountHandle?: (entry: { handle: MountedNomPluginViewHandle, nomContext: NomHandlerViewContext }) => void,
 *   readOnly: boolean,
 *   registerEditingBlockRerender?: (handler: (nextFocusHint: { entryIndex?: number, field?: string } | null) => { focusTarget: HTMLElement | null, handled: boolean }) => void,
 *   registerFocusTarget: (element: HTMLElement | null) => void,
 *   registerMountedBlock?: (controller: { setReadOnly: (nextReadOnly: boolean, nextAllowedBlockRules: Array<BlockRule>, nextHighlightedBlockId: string | null) => void }) => void,
 *   slotContainer: HTMLElement,
 *   viewState: Record<string, any>,
 * }} parameters Block mount context.
 * @returns {Promise<void>}
 */
export async function mountDisplayBlockCard(parameters) {
    const {
        activeEntity,
        activeFile,
        allowedBlockRules = null,
        block,
        blockIndex,
        callbacks,
        detail,
        diagnosticsByBlockId = null,
        documentObject,
        editingTarget,
        entities = null,
        entityLookup,
        fixedPolicy = null,
        getCurrentTheme,
        headingNumberMap,
        highlightedBlockId = undefined,
        isRenderStale,
        mountedHandles,
        onMountHandle = null,
        readOnly,
        registerEditingBlockRerender = null,
        registerFocusTarget,
        registerMountedBlock = null,
        slotContainer,
        viewState,
    } = parameters;

    const blockRule = findBlockRuleForEntityNode(
        viewState.activeSchema,
        activeEntity,
        block.directive
    );
    const hasBlockHandler = Boolean(
        viewState.nomViews?.resolveBlockHandler?.(activeEntity.directive, block.directive)
    );
    const isUnsupportedBlock = !hasBlockHandler && blockRule === null;
    const isBlockEditing =
        !readOnly &&
        !isUnsupportedBlock &&
        editingTarget?.kind === "block" &&
        editingTarget.blockId === block.id;
    const resolvedPolicy = fixedPolicy ?? computeFixedBlockPolicy(activeEntity);
    const capabilities = getBlockActionCapabilities(activeEntity, blockIndex, resolvedPolicy);
    const resolvedAllowedBlockRules = Array.isArray(allowedBlockRules) ? allowedBlockRules : [];
    const canInsertOnAnySide = capabilities.canInsertAbove || capabilities.canInsertBelow;
    const isInsertPickerHost =
        !readOnly &&
        canInsertOnAnySide &&
        resolvedAllowedBlockRules.length > 0 &&
        editingTarget?.kind === "insert_block" &&
        (typeof editingTarget.anchorBlockId === "string" && editingTarget.anchorBlockId.length > 0
            ? editingTarget.anchorBlockId === block.id
            : editingTarget.insertAfterIndex === blockIndex);
    const canInsertBlocks =
        !readOnly &&
        canInsertOnAnySide &&
        resolvedAllowedBlockRules.length > 0 &&
        typeof callbacks.onOpenInlineBlockPicker === "function";
    const effectiveHighlightedBlockId =
        highlightedBlockId !== undefined ? highlightedBlockId : viewState.highlightedBlockId;
    const isHighlighted = effectiveHighlightedBlockId === block.id;
    let currentReadOnly = readOnly;
    const card = createBlockCardShell(
        documentObject,
        block,
        blockIndex,
        isBlockEditing,
        isHighlighted,
        readOnly,
        callbacks,
        canInsertBlocks,
        isInsertPickerHost,
        capabilities
    );
    if (isUnsupportedBlock) {
        card.classList.add("block-card-unsupported");
        card.setAttribute("data-unsupported-block", "true");
    }

    const bodySlot = documentObject.createElement("div");
    bodySlot.className = "block-card-body-slot";

    /** @type {HTMLButtonElement | null} */
    let doneButton = null;
    /** @type {HTMLDivElement | null} */
    let formatSlot = null;
    let isRerenderingBlock = false;
    if (isBlockEditing) {
        attachBlockEditFrame(
            documentObject,
            card,
            block,
            blockRule,
            blockIndex,
            activeEntity.id,
            callbacks,
            () => isRerenderingBlock,
            capabilities,
            resolvedPolicy
        );
        card.appendChild(bodySlot);
        const footerBundle = buildInlineEditorFooter(documentObject, block.directive, callbacks);
        doneButton = footerBundle.doneButton;
        formatSlot = footerBundle.formatSlot;
        card.appendChild(footerBundle.footer);
    } else {
        if (!isUnsupportedBlock) {
            card.addEventListener("click", () => {
                if (currentReadOnly) {
                    return;
                }
                if (hasSelectedText(documentObject, viewState.globalObject ?? null)) {
                    return;
                }
                callbacks.onStartInlineBlock(block.id, null);
            });
        }
        card.appendChild(bodySlot);
    }

    const blockDiagnostics =
        diagnosticsByBlockId instanceof Map
            ? (diagnosticsByBlockId.get(block.id) ?? EMPTY_DIAGNOSTICS)
            : filterBlockDiagnostics(detail.validation?.diagnostics ?? [], activeEntity.id, block.id);
    const resolvedEntities = Array.isArray(entities)
        ? entities
        : Array.from(entityLookup.values());
    const embeddedChildApi = createEmbeddedChildBlockApi({
        activeEntity,
        activeFile,
        callbacks,
        detail,
        documentObject,
        entities: resolvedEntities,
        entityLookup,
        getCurrentTheme,
        isRenderStale,
        parentBlock: block,
        parentDiagnostics: blockDiagnostics,
        readOnly,
        viewState,
    });
    /** @type {NomHandlerViewContext} */
    const blockNomContext = {
        activeSchema: viewState.activeSchema ?? null,
        block,
        blockIndex,
        blockRule,
        createIcon: viewState.createIcon ?? null,
        detail,
        diagnostics: /** @type {Array<ValidationDiagnostic>} */ (blockDiagnostics),
        embedded: false,
        entities: resolvedEntities,
        entityLookup,
        file: activeFile,
        focusHint: isBlockEditing ? editingTarget?.focusHint ?? null : null,
        globalObject: viewState.globalObject ?? null,
        hasSelectedText: () => hasSelectedText(documentObject, viewState.globalObject ?? null),
        headingNumberLabel: headingNumberMap.get(block.id) ?? null,
        inlineToDisplayText: (input) => inlineToDisplayText(input, entityLookup),
        isEditing: isBlockEditing,
        mountChildBlock: embeddedChildApi.mountChildBlock,
        onApplyFormat: callbacks.onApplyFormat,
        onCancelInline: callbacks.onCancelInline,
        onCommitInline: callbacks.onCommitInline,
        onCopyText: callbacks.onCopyText,
        onDirtyChange: callbacks.onDirtyChange,
        onInputBlock: (updatedBlock) => callbacks.onInputBlock?.(blockIndex, updatedBlock, block.id),
        onMutateBlock: (updatedBlock) => callbacks.onMutateBlock(blockIndex, updatedBlock, block.id),
        onNavigateEntity: callbacks.onNavigateLink,
        onOpenExternalLink: callbacks.onOpenExternalLink,
        onRegisterCardChrome: (chrome) => {
            card.classList.toggle("block-card-framed", !isBlockEditing && chrome === "framed");
        },
        onRegisterCommitMode: (mode) => {
            if (doneButton !== null) {
                doneButton.title = mode === "ctrl-enter" ? "Done (Ctrl+Enter)" : "Done (Enter)";
            }
        },
        onRegisterFocusTarget: registerFocusTarget,
        onRegisterFormatHandler: (applyFormat) => {
            if (formatSlot !== null && typeof applyFormat === "function") {
                formatSlot.replaceChildren(createFormattingToolbar(documentObject, applyFormat));
            }
        },
        onRerender: callbacks.onRerender,
        onStartEdit: (focusHint) => callbacks.onStartInlineBlock(block.id, focusHint ?? null),
        readOnly,
        registerInlineField: callbacks.registerInlineField,
        renderInline: (input) =>
            renderInlineFragment(
                documentObject,
                input,
                entityLookup,
                callbacks.onNavigateLink,
                {
                    globalObject: viewState.globalObject ?? null,
                    onOpenExternalLink: callbacks.onOpenExternalLink,
                }
            ),
        rerenderSeq: 0,
        resolveChildBlockHandler: embeddedChildApi.resolveChildBlockHandler,
        resolveInactiveChildBlockHandler: embeddedChildApi.resolveInactiveChildBlockHandler,
        theme: getCurrentTheme(),
        ui: viewState.ui ?? null,
        vaultEpoch: viewState.vaultEpoch ?? null,
    };

    if (isInsertPickerHost) {
        const requestedPosition = editingTarget?.insertPosition === "below" ? "below" : "above";
        const insertPosition =
            requestedPosition === "above"
                ? capabilities.canInsertAbove
                    ? "above"
                    : "below"
                : capabilities.canInsertBelow
                  ? "below"
                  : "above";
        const pickerBundle = buildInlineBlockPickerCard(documentObject, {
            allowAbove: capabilities.canInsertAbove,
            allowBelow: capabilities.canInsertBelow,
            blockRules: resolvedAllowedBlockRules,
            insertPosition,
            onCancel: () => callbacks.onCancelInline(),
            onChangePosition: (nextPosition) =>
                callbacks.onOpenInlineBlockPicker?.(block.id, blockIndex, nextPosition, {
                    allowToggleClose: false,
                }),
            onFocusOut: (pickerRoot, event) => {
                callbacks.onInlineFocusOut(pickerRoot, event, () => callbacks.onCancelInline());
            },
            onSelectBlock: (blockDirective) => {
                callbacks.onSelectInlineBlockPicker?.(blockDirective);
            },
        });
        registerFocusTarget(pickerBundle.focusTarget);
        if (insertPosition === "above") {
            slotContainer.replaceChildren(pickerBundle.card, card);
        } else {
            slotContainer.replaceChildren(card, pickerBundle.card);
        }
    } else {
        slotContainer.replaceChildren(card);
    }

    const syncCardChromeForReadOnly = (
        nextReadOnly,
        nextAllowedBlockRules,
        nextHighlightedBlockId
    ) => {
        currentReadOnly = Boolean(nextReadOnly);
        card.classList.toggle("block-card-readonly", currentReadOnly);
        card.classList.toggle("block-card-resting", !currentReadOnly);
        card.classList.toggle("block-card-highlighted", nextHighlightedBlockId === block.id);
        card.classList.toggle(
            "block-card-fixed",
            !currentReadOnly && capabilities.fixedMode !== null
        );
        const nextCanInsert =
            !currentReadOnly &&
            (capabilities.canInsertAbove || capabilities.canInsertBelow) &&
            Array.isArray(nextAllowedBlockRules) &&
            nextAllowedBlockRules.length > 0 &&
            typeof callbacks.onOpenInlineBlockPicker === "function";
        syncBlockCardGutters(
            documentObject,
            card,
            bodySlot,
            block,
            blockIndex,
            currentReadOnly,
            nextCanInsert,
            false,
            callbacks,
            capabilities
        );
    };

    if (hasBlockHandler && typeof viewState.nomViews?.mountBlockView === "function") {
        const handle = await viewState.nomViews.mountBlockView(
            bodySlot,
            activeEntity.directive,
            block.directive,
            blockNomContext,
            { isCurrentEpoch: () => !isRenderStale() }
        );
        if (isRenderStale()) {
            embeddedChildApi.disposeAll();
            handle?.dispose();
            return;
        }
        if (handle !== null) {
            let lastHandledTheme = blockNomContext.theme;
            /** @type {MountedNomPluginViewHandle} */
            const wrappedHandle = {
                directive: handle.directive,
                dispose() {
                    embeddedChildApi.disposeAll();
                    handle.dispose();
                },
                get element() {
                    return handle.element;
                },
                pluginId: handle.pluginId,
                tagName: handle.tagName,
                trimMemory() {
                    embeddedChildApi.trimAll();
                    handle.trimMemory?.();
                },
                update(nextContext) {
                    handle.update?.(nextContext);
                    if (
                        typeof nextContext?.theme === "string" &&
                        nextContext.theme.length > 0 &&
                        nextContext.theme !== lastHandledTheme
                    ) {
                        lastHandledTheme = nextContext.theme;
                        embeddedChildApi.updateThemeAll(nextContext.theme);
                    }
                },
            };
            const entry = { handle: wrappedHandle, nomContext: blockNomContext };
            mountedHandles.push(entry);
            onMountHandle?.(entry);
            const latestTheme = getCurrentTheme();
            if (latestTheme !== blockNomContext.theme) {
                entry.nomContext = { ...entry.nomContext, theme: latestTheme };
                wrappedHandle.update(entry.nomContext);
            }
            if (!isBlockEditing && typeof registerMountedBlock === "function") {
                registerMountedBlock({
                    setReadOnly: (nextReadOnly, nextAllowedBlockRules, nextHighlightedBlockId) => {
                        if (isRenderStale() || card.isConnected === false) {
                            return;
                        }
                        syncCardChromeForReadOnly(
                            nextReadOnly,
                            nextAllowedBlockRules,
                            nextHighlightedBlockId
                        );
                        entry.nomContext = {
                            ...entry.nomContext,
                            readOnly: Boolean(nextReadOnly),
                            theme: getCurrentTheme(),
                        };
                        wrappedHandle.update(entry.nomContext);
                    },
                });
            }
            if (
                isBlockEditing &&
                typeof registerEditingBlockRerender === "function" &&
                typeof handle.update === "function" &&
                handle.element?.tagName !== "IFRAME"
            ) {
                registerEditingBlockRerender(
                    createInPlaceBlockRerender({
                        card,
                        isRenderStale,
                        rerenderBody: (nextFocusHint, scopedRegisterFocusTarget) => {
                            const nextSeq = (Number(entry.nomContext.rerenderSeq) || 0) + 1;
                            const updatedContext = {
                                ...entry.nomContext,
                                focusHint: nextFocusHint,
                                onRegisterFocusTarget: scopedRegisterFocusTarget,
                                rerenderSeq: nextSeq,
                                theme: getCurrentTheme(),
                            };
                            entry.nomContext = updatedContext;
                            try {
                                wrappedHandle.update(updatedContext);
                            } finally {
                                entry.nomContext = {
                                    ...entry.nomContext,
                                    onRegisterFocusTarget: blockNomContext.onRegisterFocusTarget,
                                };
                            }
                        },
                        setRerendering: (active) => {
                            isRerenderingBlock = active;
                        },
                    })
                );
            }
            return;
        }
    }
    if (!isRenderStale()) {
        if (blockRule === null) {
            card.classList.add("block-card-unsupported");
        }
        const inactiveHandler =
            blockRule === null
                ? viewState.nomViews?.resolveInactiveBlockHandler?.(
                      activeEntity.directive,
                      block.directive
                  ) ?? null
                : null;
        renderGenericBlockView(bodySlot, {
            ...blockNomContext,
            inactiveHandler,
            onOpenPluginSettings: viewState.onOpenPluginSettings ?? null,
        });
        if (!isBlockEditing && typeof registerMountedBlock === "function") {
            registerMountedBlock({
                setReadOnly: (nextReadOnly, nextAllowedBlockRules, nextHighlightedBlockId) => {
                    if (isRenderStale() || card.isConnected === false) {
                        return;
                    }
                    syncCardChromeForReadOnly(
                        nextReadOnly,
                        nextAllowedBlockRules,
                        nextHighlightedBlockId
                    );
                    renderGenericBlockView(bodySlot, {
                        ...blockNomContext,
                        inactiveHandler,
                        onOpenPluginSettings: viewState.onOpenPluginSettings ?? null,
                        readOnly: Boolean(nextReadOnly),
                        theme: getCurrentTheme(),
                    });
                },
            });
        }
        if (isBlockEditing && typeof registerEditingBlockRerender === "function") {
            registerEditingBlockRerender(
                createInPlaceBlockRerender({
                    card,
                    isRenderStale,
                    rerenderBody: (nextFocusHint, scopedRegisterFocusTarget) => {
                        renderGenericBlockView(bodySlot, {
                            ...blockNomContext,
                            focusHint: nextFocusHint,
                            inactiveHandler,
                            onOpenPluginSettings: viewState.onOpenPluginSettings ?? null,
                            onRegisterFocusTarget: scopedRegisterFocusTarget,
                            theme: getCurrentTheme(),
                        });
                    },
                    setRerendering: (active) => {
                        isRerenderingBlock = active;
                    },
                })
            );
        }
    }
}

/**
 * Attaches focusout, Escape, and top editor header controls onto an expanded `.block-card`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} card Block card element.
 * @param {NomBlock} block Block AST node.
 * @param {BlockRule | null} blockRule Active compiled rule for `block`.
 * @param {number} blockIndex Zero-based block index.
 * @param {string} entityId Active entity ID.
 * @param {AppBaseDisplayCallbacks} callbacks Display callbacks.
 * @param {() => boolean} isRerenderingBlock Returns true while in-place body replacement is running.
 * @param {BlockActionCapabilities} capabilities Fixed-block action capabilities.
 * @param {FixedBlockPolicy} fixedPolicy Active entity fixed-block policy.
 */
function attachBlockEditFrame(
    documentObject,
    card,
    block,
    blockRule,
    blockIndex,
    entityId,
    callbacks,
    isRerenderingBlock,
    capabilities,
    fixedPolicy
) {
    card.dataset.inlineEditorRoot = "block";
    card.addEventListener("focusout", (event) => {
        if (isRerenderingBlock()) {
            return;
        }
        callbacks.onInlineFocusOut(card, event, () => callbacks.onCommitInline());
    });
    card.addEventListener("keydown", (event) => {
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (!event.defaultPrevented && event.key === "Escape") {
            event.preventDefault();
            callbacks.onCancelInline();
        }
    });
    card.appendChild(
        buildBlockEditorHeader(
            documentObject,
            block,
            blockRule,
            blockIndex,
            entityId,
            callbacks,
            capabilities,
            fixedPolicy
        )
    );
}

/**
 * Builds the compact top metadata and structural action bar shown when a block is in expanded edit mode.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Building block AST node.
 * @param {BlockRule | null} blockRule Active compiled rule for `block`.
 * @param {number} blockIndex Position in entity.
 * @param {string} entityId Active entity ID.
 * @param {AppBaseDisplayCallbacks} callbacks Interaction callbacks.
 * @param {BlockActionCapabilities} capabilities Fixed-block action capabilities.
 * @param {FixedBlockPolicy} fixedPolicy Active entity fixed-block policy.
 * @returns {HTMLDivElement}
 */
function buildBlockEditorHeader(
    documentObject,
    block,
    blockRule,
    blockIndex,
    entityId,
    callbacks,
    capabilities,
    fixedPolicy
) {
    const header = documentObject.createElement("div");
    header.className = "block-card-header block-editor-header";

    const identityGroup = documentObject.createElement("div");
    identityGroup.className = "inline-group";

    const typeBadge = documentObject.createElement("span");
    typeBadge.className = "pill";
    typeBadge.textContent = formatBlockTypeLabel(block, blockRule);
    identityGroup.appendChild(typeBadge);

    const idButton = documentObject.createElement("button");
    idButton.type = "button";
    idButton.className = "block-id-chip block-id-button";
    idButton.textContent = `:${block.id}`;
    idButton.title = `Copy [[${entityId}:${block.id}]]`;
    preventMouseDownFocusLoss(idButton);
    idButton.addEventListener("click", (event) => {
        event.stopPropagation();
        callbacks.onCopyDeepLink(block.id);
    });
    identityGroup.appendChild(idButton);

    if (capabilities.isTemplate && typeof callbacks.onSetBlockFixedMode === "function") {
        const fixedSelect = documentObject.createElement("select");
        fixedSelect.className = "select-input block-fixed-select";
        fixedSelect.setAttribute("aria-label", "Fixed block position");
        fixedSelect.title = "Configure fixed position for documents instantiated from this template";
        const options = [
            { label: "Free", value: "" },
            { label: "Pin top", value: "top" },
            { label: "Pin bottom", value: "bottom" },
            { label: "Lock", value: "lock" },
        ];
        const currentFixed = capabilities.fixedMode ?? "";
        for (const option of options) {
            const optionElement = documentObject.createElement("option");
            optionElement.value = option.value;
            optionElement.textContent = option.label;
            optionElement.selected = option.value === currentFixed;
            fixedSelect.appendChild(optionElement);
        }
        fixedSelect.value = currentFixed;
        fixedSelect.addEventListener("click", (event) => event.stopPropagation());
        fixedSelect.addEventListener("mousedown", (event) => event.stopPropagation());
        fixedSelect.addEventListener("change", (event) => {
            event.stopPropagation();
            const rawValue = fixedSelect.value;
            const nextMode =
                rawValue === "top" || rawValue === "bottom" || rawValue === "lock"
                    ? rawValue
                    : null;
            callbacks.onSetBlockFixedMode?.(blockIndex, nextMode);
        });
        identityGroup.appendChild(fixedSelect);
    } else if (!capabilities.isTemplate && capabilities.fixedMode !== null) {
        const fixedBadge = documentObject.createElement("span");
        fixedBadge.className = "pill pill-fixed";
        fixedBadge.dataset.blockFixedBadge = capabilities.fixedMode;
        fixedBadge.textContent = formatBlockFixedLabel(capabilities.fixedMode);
        fixedBadge.title = `Fixed block (fixed=${capabilities.fixedMode}). Switch to Raw .nom mode to unlock.`;
        identityGroup.appendChild(fixedBadge);
    } else if (!capabilities.isTemplate && fixedPolicy.entityFixedAll) {
        const lockedBadge = documentObject.createElement("span");
        lockedBadge.className = "pill pill-fixed";
        lockedBadge.dataset.blockFixedBadge = "all";
        lockedBadge.textContent = "Structure locked";
        lockedBadge.title =
            "Document structure is locked (fixed=all). Switch to Raw .nom mode to unlock.";
        identityGroup.appendChild(lockedBadge);
    }
    header.appendChild(identityGroup);

    const actions = documentObject.createElement("div");
    actions.className = "block-editor-tools";

    const upButton = buildHeaderToolButton(documentObject, "Up", !capabilities.canMoveUp, () =>
        callbacks.onQuickMoveBlock(blockIndex, -1)
    );
    const downButton = buildHeaderToolButton(
        documentObject,
        "Down",
        !capabilities.canMoveDown,
        () => callbacks.onQuickMoveBlock(blockIndex, 1)
    );
    const cutButton = buildHeaderToolButton(documentObject, "Cut", !capabilities.canCut, () =>
        callbacks.onQuickCutBlock?.(blockIndex)
    );
    const copyButton = buildHeaderToolButton(documentObject, "Copy", false, () =>
        callbacks.onQuickCopyBlock?.(blockIndex)
    );
    const removeButton = buildHeaderToolButton(
        documentObject,
        "Remove",
        !capabilities.canDelete,
        () => callbacks.onQuickRemoveBlock(blockIndex),
        true
    );

    actions.append(upButton, downButton, cutButton, copyButton, removeButton);
    header.appendChild(actions);
    return header;
}

/**
 * Builds one compact button inside the expanded block editor header toolbar.
 * @param {Document} documentObject DOM document factory.
 * @param {string} label Button text label.
 * @param {boolean} disabled Whether the action is disabled.
 * @param {() => void} onClick Click handler.
 * @param {boolean} [isDanger] True for destructive styling.
 * @returns {HTMLButtonElement}
 */
function buildHeaderToolButton(documentObject, label, disabled, onClick, isDanger = false) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = isDanger ? "btn btn-xs btn-ghost btn-ghost-danger" : "btn btn-xs btn-ghost";
    button.textContent = label;
    button.disabled = disabled;
    preventMouseDownFocusLoss(button);
    button.addEventListener("click", onClick);
    return button;
}

/**
 * Builds the bottom control row for an expanded inline block editor, with a dynamic slot for an
 * optional inline formatting toolbar registered by the mounted block Web Component.
 * @param {Document} documentObject DOM document factory.
 * @param {string} blockDirective Target block directive.
 * @param {AppBaseDisplayCallbacks} callbacks Inline commit and cancel callbacks.
 * @returns {{ doneButton: HTMLButtonElement, footer: HTMLDivElement, formatSlot: HTMLDivElement }}
 */
function buildInlineEditorFooter(documentObject, blockDirective, callbacks) {
    const footer = documentObject.createElement("div");
    footer.className = "inline-editor-footer";

    const formatSlot = documentObject.createElement("div");
    formatSlot.className = "inline-editor-format-slot";
    footer.appendChild(formatSlot);

    const buttons = documentObject.createElement("div");
    buttons.className = "inline-group";

    const cancelButton = documentObject.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "btn btn-xs";
    cancelButton.textContent = "Cancel";
    cancelButton.title = "Cancel (Esc)";
    preventMouseDownFocusLoss(cancelButton);
    cancelButton.addEventListener("click", () => callbacks.onCancelInline());
    buttons.appendChild(cancelButton);

    const doneButton = documentObject.createElement("button");
    doneButton.type = "button";
    doneButton.className = "btn btn-xs btn-primary";
    doneButton.textContent = "Done";
    doneButton.title =
        blockDirective === "text" || blockDirective === "callout" || blockDirective === "code"
            ? "Done (Ctrl+Enter)"
            : "Done (Enter)";
    preventMouseDownFocusLoss(doneButton);
    doneButton.addEventListener("click", () => callbacks.onCommitInline());
    buttons.appendChild(doneButton);

    footer.appendChild(buttons);
    return { doneButton, footer, formatSlot };
}

/**
 * Creates the outer `<section class="block-card">` shell with drag handle and visual styling hooks.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Block AST node.
 * @param {number} blockIndex Zero-based block position.
 * @param {boolean} isBlockEditing True when inline edit is open on this block.
 * @param {boolean} isHighlighted True when deep-linked or outline-selected.
 * @param {boolean} readOnly True in Display mode.
 * @param {AppBaseDisplayCallbacks} callbacks Display callbacks.
 * @param {boolean} canInsertBlocks True when the entity accepts inserting new blocks in Edit mode.
 * @param {boolean} isInsertPickerHost True when the inline block picker is anchored to this card.
 * @returns {HTMLElement}
 */
function createBlockCardShell(
    documentObject,
    block,
    blockIndex,
    isBlockEditing,
    isHighlighted,
    readOnly,
    callbacks,
    canInsertBlocks,
    isInsertPickerHost,
    capabilities
) {
    const card = documentObject.createElement("section");
    const classNames = ["block-card"];
    if (isHighlighted) {
        classNames.push("block-card-highlighted");
    }
    if (!readOnly && capabilities.fixedMode !== null) {
        classNames.push("block-card-fixed");
    }
    if (isBlockEditing) {
        classNames.push("block-card-editing");
    } else {
        classNames.push(readOnly ? "block-card-readonly" : "block-card-resting");
        classNames.push(`block-card-${block.directive.replace("::", "--")}`);
        if (block.directive === "callout") {
            classNames.push(`callout-${getBlockFieldString(block, "tone", "info")}`);
        } else if (block.directive === "heading") {
            const rawLevel = getBlockFieldInt(block, "level", 2);
            const headingLevel = Math.max(MIN_HEADING_LEVEL, Math.min(MAX_HEADING_LEVEL, rawLevel));
            classNames.push(`heading-level-${headingLevel}`);
            card.setAttribute("data-heading-level", String(headingLevel));
        }
    }
    card.className = classNames.join(" ");
    card.dataset.blockId = block.id;
    card.dataset.blockDirective = block.directive;
    if (capabilities.fixedMode !== null) {
        card.dataset.blockFixed = capabilities.fixedMode;
    }

    if (!readOnly && capabilities.canDrag && typeof callbacks.onStartBlockDrag === "function") {
        card.appendChild(
            buildBlockReorderHandle(documentObject, {
                blockId: block.id,
                blockIndex,
                cardElement: card,
                onKeyboardMove: (delta) => callbacks.onQuickMoveBlock(blockIndex, delta),
                onStartDrag: (event, cardElement, sourceIndex) =>
                    callbacks.onStartBlockDrag(event, cardElement, sourceIndex),
            })
        );
    }
    if (canInsertBlocks) {
        card.appendChild(
            buildBlockInsertHandle(documentObject, {
                allowAbove: capabilities.canInsertAbove,
                allowBelow: capabilities.canInsertBelow,
                blockId: block.id,
                blockIndex,
                isActive: isInsertPickerHost,
                onOpenPicker: (event) => {
                    const preferredSide = event?.shiftKey
                        ? capabilities.canInsertBelow
                            ? "below"
                            : "above"
                        : capabilities.canInsertAbove
                          ? "above"
                          : "below";
                    callbacks.onOpenInlineBlockPicker?.(block.id, blockIndex, preferredSide, {
                        allowToggleClose: true,
                    });
                },
            })
        );
    }
    return card;
}

/**
 * Creates a synchronous in-place re-render handler for an active inline block editor that
 * suppresses detach-triggered `focusout` events and preserves ancestor `.workspace-scroll` offset.
 * @param {{
 *   card: HTMLElement,
 *   isRenderStale: () => boolean,
 *   rerenderBody: (nextFocusHint: { entryIndex?: number, field?: string } | null, scopedRegisterFocusTarget: (element: HTMLElement | null) => void) => void,
 *   setRerendering: (active: boolean) => void,
 * }} options In-place re-render bindings.
 * @returns {(nextFocusHint: { entryIndex?: number, field?: string } | null) => { focusTarget: HTMLElement | null, handled: boolean }}
 */
function createInPlaceBlockRerender(options) {
    const { card, isRenderStale, rerenderBody, setRerendering } = options;
    return (nextFocusHint) => {
        if (isRenderStale() || card.isConnected === false) {
            return { focusTarget: null, handled: false };
        }
        const scrollContainer =
            typeof card.closest === "function"
                ? /** @type {HTMLElement | null} */ (card.closest(".workspace-scroll"))
                : null;
        const savedScrollTop =
            scrollContainer !== null && Number.isFinite(scrollContainer.scrollTop)
                ? Math.max(0, scrollContainer.scrollTop)
                : null;
        /** @type {HTMLElement | null} */
        let nextFocusTarget = null;
        const scopedRegisterFocusTarget = (element) => {
            if (nextFocusTarget === null && element) {
                nextFocusTarget = element;
            }
        };
        setRerendering(true);
        try {
            rerenderBody(nextFocusHint, scopedRegisterFocusTarget);
            syncAutoSizeTextareas(card);
            if (
                scrollContainer !== null &&
                savedScrollTop !== null &&
                scrollContainer.scrollTop !== savedScrollTop
            ) {
                scrollContainer.scrollTop = savedScrollTop;
            }
        } finally {
            setRerendering(false);
        }
        const resolvedFocusTarget = nextFocusTarget;
        nextFocusTarget = null;
        return { focusTarget: resolvedFocusTarget, handled: true };
    };
}

/**
 * Filters Layer 2 diagnostics belonging to `<entityId>:<blockId>` or its nested descendants.
 * @param {Array<ValidationDiagnostic>} diagnostics Entity-level validation diagnostics.
 * @param {string} entityId Root entity ID.
 * @param {string} blockId Target Top-Level Block ID.
 * @returns {Array<ValidationDiagnostic>}
 */
function filterBlockDiagnostics(diagnostics, entityId, blockId) {
    const exactPrefix = `${entityId}:${blockId}`;
    const nestedPrefix = `${exactPrefix}:`;
    /** @type {Array<ValidationDiagnostic>} */
    const matching = [];
    for (const diagnostic of diagnostics ?? []) {
        if (
            diagnostic.address === exactPrefix ||
            diagnostic.address.startsWith(nestedPrefix)
        ) {
            matching.push(diagnostic);
        }
    }
    return matching;
}

/**
 * Attaches or removes outer left-drag and right-insert gutters on `card` in place when toggling
 * Display <-> Edit mode without detaching `bodySlot` or its mounted block Web Component.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} card Enclosing `.block-card` shell.
 * @param {HTMLElement} bodySlot Mounted `.block-card-body-slot` child.
 * @param {NomBlock} block Block AST node.
 * @param {number} blockIndex Zero-based block position.
 * @param {boolean} readOnly True in Display mode.
 * @param {boolean} canInsertBlocks True when inline block insertion is permitted.
 * @param {boolean} isInsertPickerHost True when insert picker is active on this card.
 * @param {AppBaseDisplayCallbacks} callbacks Display callbacks.
 */
function syncBlockCardGutters(
    documentObject,
    card,
    bodySlot,
    block,
    blockIndex,
    readOnly,
    canInsertBlocks,
    isInsertPickerHost,
    callbacks,
    capabilities
) {
    const existingDrag = card.querySelector?.(".block-drag-gutter") ?? null;
    const existingInsert = card.querySelector?.(".block-insert-gutter") ?? null;
    const attachBeforeBody = (node) => {
        if (typeof card.insertBefore === "function" && bodySlot.parentNode === card) {
            card.insertBefore(node, bodySlot);
        } else {
            card.appendChild(node);
        }
    };

    const wantsDrag =
        !readOnly && capabilities.canDrag && typeof callbacks.onStartBlockDrag === "function";
    if (!wantsDrag && existingDrag !== null) {
        existingDrag.remove();
    } else if (wantsDrag && existingDrag === null) {
        attachBeforeBody(
            buildBlockReorderHandle(documentObject, {
                blockId: block.id,
                blockIndex,
                cardElement: card,
                onKeyboardMove: (delta) => callbacks.onQuickMoveBlock(blockIndex, delta),
                onStartDrag: (event, cardElement, sourceIndex) =>
                    callbacks.onStartBlockDrag(event, cardElement, sourceIndex),
            })
        );
    }

    if (!canInsertBlocks && existingInsert !== null) {
        existingInsert.remove();
    } else if (canInsertBlocks && existingInsert === null) {
        attachBeforeBody(
            buildBlockInsertHandle(documentObject, {
                allowAbove: capabilities.canInsertAbove,
                allowBelow: capabilities.canInsertBelow,
                blockId: block.id,
                blockIndex,
                isActive: isInsertPickerHost,
                onOpenPicker: (event) => {
                    const preferredSide = event?.shiftKey
                        ? capabilities.canInsertBelow
                            ? "below"
                            : "above"
                        : capabilities.canInsertAbove
                          ? "above"
                          : "below";
                    callbacks.onOpenInlineBlockPicker?.(block.id, blockIndex, preferredSide, {
                        allowToggleClose: true,
                    });
                },
            })
        );
    }
}
