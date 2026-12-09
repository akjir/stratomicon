// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Entity-blind Display and Edit mode frame for `.nom` entities.
 * Delegates entity and Top-Level Block rendering to `STRAT-PLUGIN 0.3.0` Web Components via
 * `shell.nomViews`, falling back cleanly to `schema_form_view.js` for ruleset-only or unknown entities.
 */

import { buildBlockReorderHandle } from "./block_drag.js";
import { preventMouseDownFocusLoss } from "./block_ui_helpers.js";
import {
    MAX_HEADING_LEVEL,
    MIN_HEADING_LEVEL,
    computeHeadingNumbers,
    extractTitleFromRelativePath,
} from "./editor_model.js";
import { hasSelectedText } from "./inline.js";
import {
    findBlockRule,
    findEntityRule,
    getBlockFieldInt,
    getBlockFieldString,
} from "./nom_ast_helpers.js";
import {
    renderGenericBlockView,
    renderGenericEntityView,
} from "./schema_form_view.js";
import {
    createFormattingToolbar,
    formatBlockTypeLabel,
    syncAutoSizeTextareas,
} from "./views.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseDisplayCallbacks} AppBaseDisplayCallbacks
 * @typedef {import("./workspace_model.js").AppBaseInlineTarget} AppBaseInlineTarget
 */

/**
 * Renders the entity title, optional Layer 2 validation banner, entity view, and Top-Level Block
 * stack via `shell.nomViews` (with generic `ActiveSchema` fallback).
 * @param {{ blocksContainer: HTMLElement, headerMetaContainer?: HTMLElement | null, titleContainer: HTMLElement, validationContainer?: HTMLElement | null }} containers Display DOM targets.
 * @param {EntityDetail} detail Persisted `.nom` entity detail payload from core.
 * @param {NomFile} draftFile Mutable working draft `.nom` file AST.
 * @param {{ activeSchema?: ActiveSchema | null, createIcon?: ShellPluginApi["createIcon"] | null, draftTitle?: string | null, editingTarget: AppBaseInlineTarget | null, globalObject?: StratomiconGlobalObject | null, highlightedBlockId: string | null, isStale?: () => boolean, nomViews?: Readonly<ShellNomViewsApi> | null, onOpenPluginSettings?: (() => void) | null, readOnly?: boolean, theme?: string, vaultEpoch?: number | null }} viewState Active display UI state.
 * @param {Map<string, EntitySummary>} entityLookup Indexed entity lookup map.
 * @param {AppBaseDisplayCallbacks} callbacks Interactive inline-edit and persistence callbacks.
 * @returns {{ dispose: () => void, focusTarget: HTMLElement | null, ready: Promise<HTMLElement | null>, updateTheme: (nextTheme: string) => void }}
 */
export function renderDisplayWorkspace(
    containers,
    detail,
    draftFile,
    viewState,
    entityLookup,
    callbacks
) {
    const documentObject = containers.blocksContainer.ownerDocument;
    const headerMetaContainer = containers.headerMetaContainer ?? null;
    const readOnly = Boolean(viewState.readOnly);
    const editingTarget = readOnly ? null : viewState.editingTarget;
    const activeFile = !readOnly && draftFile ? draftFile : detail.file;
    const activeEntity = activeFile.entity;
    let currentTheme = viewState.theme ?? "dark";

    if (headerMetaContainer !== null) {
        headerMetaContainer.hidden = true;
        headerMetaContainer.replaceChildren();
    }

    let focusTarget = renderInlineTitle(
        documentObject,
        containers.titleContainer,
        detail,
        viewState.draftTitle ?? null,
        editingTarget,
        readOnly,
        callbacks
    );

    renderValidationBanner(documentObject, containers.validationContainer ?? null, detail);

    let disposed = false;
    /** @type {Array<{ handle: MountedNomPluginViewHandle, nomContext: NomHandlerViewContext }>} */
    const mountedHandles = [];
    /** @type {Array<Promise<void>>} */
    const pendingMounts = [];
    const headingNumberMap = computeHeadingNumbers(activeEntity.blocks);

    const isRenderStale = () =>
        disposed || (typeof viewState.isStale === "function" && viewState.isStale());

    const registerFocusTarget = (element) => {
        if (focusTarget === null && element) {
            focusTarget = element;
        }
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        for (const entry of mountedHandles) {
            entry.handle.dispose();
        }
        mountedHandles.length = 0;
        if (headerMetaContainer !== null) {
            headerMetaContainer.hidden = true;
            headerMetaContainer.replaceChildren();
        }
    };

    const updateTheme = (nextTheme) => {
        if (
            disposed ||
            typeof nextTheme !== "string" ||
            nextTheme.length === 0 ||
            nextTheme === currentTheme
        ) {
            return;
        }
        currentTheme = nextTheme;
        for (const entry of [...mountedHandles]) {
            entry.nomContext = {
                ...entry.nomContext,
                theme: nextTheme,
            };
            entry.handle.update?.(entry.nomContext);
        }
    };

    const mountBlock = (slotContainer, block, blockIndex) => {
        const mountTask = mountDisplayBlockCard({
            activeEntity,
            activeFile,
            block,
            blockIndex,
            callbacks,
            detail,
            documentObject,
            editingTarget,
            entityLookup,
            getCurrentTheme: () => currentTheme,
            headingNumberMap,
            isRenderStale,
            mountedHandles,
            readOnly,
            registerFocusTarget,
            slotContainer,
            viewState,
        });
        pendingMounts.push(mountTask);
        return mountTask.then(() => null);
    };

    const entityRule = findEntityRule(viewState.activeSchema, activeEntity.directive);
    /** @type {NomHandlerViewContext} */
    const entityNomContext = {
        activeSchema: viewState.activeSchema ?? null,
        createIcon: viewState.createIcon ?? null,
        detail,
        diagnostics: detail.validation?.diagnostics ?? [],
        editingTarget,
        entities: Array.from(entityLookup.values()),
        entityLookup,
        entityRule,
        file: activeFile,
        globalObject: viewState.globalObject ?? null,
        headerMetaContainer,
        mountBlock,
        onCancelInline: callbacks.onCancelInline,
        onCommitInlineTags: callbacks.onCommitInlineTags,
        onCreateFromTemplate: callbacks.onCreateFromTemplate,
        onDirtyChange: callbacks.onDirtyChange,
        onInlineFocusOut: callbacks.onInlineFocusOut,
        onInputFile: callbacks.onInputFile,
        onMutateFile: callbacks.onMutateFile,
        onNavigateEntity: callbacks.onNavigateLink,
        onQuickRemoveTag: callbacks.onQuickRemoveTag,
        onRegisterFocusTarget: registerFocusTarget,
        onRerender: callbacks.onRerender,
        onStartInlineTags: callbacks.onStartInlineTags,
        readOnly,
        registerInlineField: callbacks.registerInlineField,
        theme: viewState.theme ?? "dark",
        vaultEpoch: viewState.vaultEpoch ?? null,
    };

    const renderGenericEntityFallback = () => {
        const inactiveHandler =
            entityRule === null
                ? viewState.nomViews?.resolveInactiveEntityHandler?.(activeEntity.directive) ?? null
                : null;
        renderGenericEntityView(containers.blocksContainer, {
            ...entityNomContext,
            inactiveHandler,
            onOpenPluginSettings: viewState.onOpenPluginSettings ?? null,
        });
    };

    const hasEntityHandler = Boolean(
        viewState.nomViews?.resolveEntityHandler?.(activeEntity.directive)
    );
    if (hasEntityHandler && typeof viewState.nomViews?.mountEntityView === "function") {
        const entityMountPromise = viewState.nomViews
            .mountEntityView(containers.blocksContainer, activeEntity.directive, entityNomContext, {
                isCurrentEpoch: () => !isRenderStale(),
            })
            .then((handle) => {
                if (isRenderStale()) {
                    handle?.dispose();
                    return;
                }
                if (handle !== null) {
                    const entry = { handle, nomContext: entityNomContext };
                    mountedHandles.push(entry);
                    if (currentTheme !== entityNomContext.theme) {
                        entry.nomContext = { ...entry.nomContext, theme: currentTheme };
                        handle.update?.(entry.nomContext);
                    }
                    return;
                }
                renderGenericEntityFallback();
            });
        pendingMounts.push(entityMountPromise);
    } else {
        renderGenericEntityFallback();
    }

    const ready = awaitAllMounts(pendingMounts).then(() => {
        if (!isRenderStale()) {
            syncAutoSizeTextareas(containers.blocksContainer);
        }
        return focusTarget;
    });

    return {
        dispose,
        focusTarget,
        ready,
        updateTheme,
    };
}

/**
 * Awaits all dynamically spawned mount promises including nested block mounts appended during entity mount.
 * @param {Array<Promise<void>>} pendingMounts Mutable queue of active mount promises.
 * @returns {Promise<void>}
 */
async function awaitAllMounts(pendingMounts) {
    let cursor = 0;
    while (cursor < pendingMounts.length) {
        const batch = pendingMounts.slice(cursor);
        cursor = pendingMounts.length;
        await Promise.all(batch);
    }
}

/**
 * Builds the compact top metadata and structural action bar shown when a block is in expanded edit mode.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Building block AST node.
 * @param {number} blockIndex Position in entity.
 * @param {number} totalBlocks Total blocks in entity.
 * @param {string} entityId Active entity ID.
 * @param {AppBaseDisplayCallbacks} callbacks Interaction callbacks.
 * @returns {HTMLDivElement}
 */
function buildBlockEditorHeader(
    documentObject,
    block,
    blockIndex,
    totalBlocks,
    entityId,
    callbacks
) {
    const header = documentObject.createElement("div");
    header.className = "block-card-header block-editor-header";

    const identityGroup = documentObject.createElement("div");
    identityGroup.className = "inline-group";

    const typeBadge = documentObject.createElement("span");
    typeBadge.className = "pill";
    typeBadge.textContent = formatBlockTypeLabel(block);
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
    header.appendChild(identityGroup);

    const actions = documentObject.createElement("div");
    actions.className = "block-editor-tools";

    const upButton = buildHeaderToolButton(documentObject, "Up", blockIndex === 0, () =>
        callbacks.onQuickMoveBlock(blockIndex, -1)
    );
    const downButton = buildHeaderToolButton(
        documentObject,
        "Down",
        blockIndex === totalBlocks - 1,
        () => callbacks.onQuickMoveBlock(blockIndex, 1)
    );
    const duplicateButton = buildHeaderToolButton(documentObject, "Duplicate", false, () =>
        callbacks.onQuickDuplicateBlock(blockIndex)
    );
    const removeButton = buildHeaderToolButton(
        documentObject,
        "Remove",
        false,
        () => callbacks.onQuickRemoveBlock(blockIndex),
        true
    );

    actions.append(upButton, downButton, duplicateButton, removeButton);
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
    cancelButton.className = "btn btn-xs btn-subtle";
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
 * Builds and mounts one `.block-card` inside `slotContainer`, resolving its body through
 * `shell.nomViews.mountBlockView` or falling back to `renderGenericBlockView`.
 * @param {{
 *   activeEntity: NomEntity,
 *   activeFile: NomFile,
 *   block: NomBlock,
 *   blockIndex: number,
 *   callbacks: AppBaseDisplayCallbacks,
 *   detail: EntityDetail,
 *   documentObject: Document,
 *   editingTarget: AppBaseInlineTarget | null,
 *   entityLookup: Map<string, EntitySummary>,
 *   getCurrentTheme: () => string,
 *   headingNumberMap: Map<string, string | null>,
 *   isRenderStale: () => boolean,
 *   mountedHandles: Array<{ handle: MountedNomPluginViewHandle, nomContext: NomHandlerViewContext }>,
 *   readOnly: boolean,
 *   registerFocusTarget: (element: HTMLElement | null) => void,
 *   slotContainer: HTMLElement,
 *   viewState: Record<string, any>,
 * }} parameters Block mount context.
 * @returns {Promise<void>}
 */
async function mountDisplayBlockCard(parameters) {
    const {
        activeEntity,
        activeFile,
        block,
        blockIndex,
        callbacks,
        detail,
        documentObject,
        editingTarget,
        entityLookup,
        getCurrentTheme,
        headingNumberMap,
        isRenderStale,
        mountedHandles,
        readOnly,
        registerFocusTarget,
        slotContainer,
        viewState,
    } = parameters;

    const isBlockEditing =
        !readOnly && editingTarget?.kind === "block" && editingTarget.blockId === block.id;
    const isHighlighted = viewState.highlightedBlockId === block.id;
    const card = createBlockCardShell(
        documentObject,
        block,
        blockIndex,
        isBlockEditing,
        isHighlighted,
        readOnly,
        callbacks
    );

    const bodySlot = documentObject.createElement("div");
    bodySlot.className = "block-card-body-slot";

    /** @type {HTMLButtonElement | null} */
    let doneButton = null;
    /** @type {HTMLDivElement | null} */
    let formatSlot = null;
    if (isBlockEditing) {
        attachBlockEditFrame(
            documentObject,
            card,
            block,
            blockIndex,
            activeEntity.blocks.length,
            activeEntity.id,
            callbacks
        );
        card.appendChild(bodySlot);
        const footerBundle = buildInlineEditorFooter(documentObject, block.directive, callbacks);
        doneButton = footerBundle.doneButton;
        formatSlot = footerBundle.formatSlot;
        card.appendChild(footerBundle.footer);
    } else {
        if (!readOnly) {
            card.addEventListener("click", () => {
                if (hasSelectedText(documentObject, viewState.globalObject ?? null)) {
                    return;
                }
                callbacks.onStartInlineBlock(block.id, null);
            });
        }
        card.appendChild(bodySlot);
    }

    const blockRule = findBlockRule(viewState.activeSchema, activeEntity.directive, block.directive);
    const blockDiagnostics = filterBlockDiagnostics(
        detail.validation?.diagnostics ?? [],
        activeEntity.id,
        block.id
    );
    /** @type {NomHandlerViewContext} */
    const blockNomContext = {
        activeSchema: viewState.activeSchema ?? null,
        block,
        blockIndex,
        blockRule,
        createIcon: viewState.createIcon ?? null,
        detail,
        diagnostics: blockDiagnostics,
        entities: Array.from(entityLookup.values()),
        entityLookup,
        file: activeFile,
        focusHint: isBlockEditing ? editingTarget?.focusHint ?? null : null,
        globalObject: viewState.globalObject ?? null,
        headingNumberLabel: headingNumberMap.get(block.id) ?? null,
        isEditing: isBlockEditing,
        onApplyFormat: callbacks.onApplyFormat,
        onCancelInline: callbacks.onCancelInline,
        onCommitInline: callbacks.onCommitInline,
        onCopyText: callbacks.onCopyText,
        onDirtyChange: callbacks.onDirtyChange,
        onMutateBlock: (updatedBlock) => callbacks.onMutateBlock(blockIndex, updatedBlock),
        onNavigateEntity: callbacks.onNavigateLink,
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
        theme: getCurrentTheme(),
        vaultEpoch: viewState.vaultEpoch ?? null,
    };

    slotContainer.replaceChildren(card);

    const hasBlockHandler = Boolean(
        viewState.nomViews?.resolveBlockHandler?.(activeEntity.directive, block.directive)
    );
    if (hasBlockHandler && typeof viewState.nomViews?.mountBlockView === "function") {
        const handle = await viewState.nomViews.mountBlockView(
            bodySlot,
            activeEntity.directive,
            block.directive,
            blockNomContext,
            { isCurrentEpoch: () => !isRenderStale() }
        );
        if (isRenderStale()) {
            handle?.dispose();
            return;
        }
        if (handle !== null) {
            const entry = { handle, nomContext: blockNomContext };
            mountedHandles.push(entry);
            const latestTheme = getCurrentTheme();
            if (latestTheme !== blockNomContext.theme) {
                entry.nomContext = { ...entry.nomContext, theme: latestTheme };
                handle.update?.(entry.nomContext);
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
    }
}

/**
 * Attaches focusout, Escape, and top editor header controls onto an expanded `.block-card`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} card Block card element.
 * @param {NomBlock} block Block AST node.
 * @param {number} blockIndex Zero-based block index.
 * @param {number} totalBlocks Total Top-Level Blocks in entity.
 * @param {string} entityId Active entity ID.
 * @param {AppBaseDisplayCallbacks} callbacks Display callbacks.
 */
function attachBlockEditFrame(
    documentObject,
    card,
    block,
    blockIndex,
    totalBlocks,
    entityId,
    callbacks
) {
    card.dataset.inlineEditorRoot = "block";
    card.addEventListener("focusout", (event) => {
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
        buildBlockEditorHeader(documentObject, block, blockIndex, totalBlocks, entityId, callbacks)
    );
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
 * @returns {HTMLElement}
 */
function createBlockCardShell(
    documentObject,
    block,
    blockIndex,
    isBlockEditing,
    isHighlighted,
    readOnly,
    callbacks
) {
    const card = documentObject.createElement("section");
    const classNames = ["block-card"];
    if (isHighlighted) {
        classNames.push("block-card-highlighted");
    }
    if (isBlockEditing) {
        classNames.push("block-card-editing");
    } else {
        classNames.push(readOnly ? "block-card-readonly" : "block-card-resting");
        classNames.push(`block-card-${block.directive}`);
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

    if (!readOnly && typeof callbacks.onStartBlockDrag === "function") {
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
    return card;
}

/**
 * Renders the inline filename-stem title header (editable in Edit mode, plain `<h1>` in Display mode).
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} titleContainer Target title slot element.
 * @param {EntityDetail} detail Active entity detail.
 * @param {string | null} draftTitle Uncommitted title draft when editing.
 * @param {AppBaseInlineTarget | null} editingTarget Active inline target.
 * @param {boolean} readOnly True in Display mode.
 * @param {AppBaseDisplayCallbacks} callbacks Inline edit callbacks.
 * @returns {HTMLElement | null}
 */
function renderInlineTitle(
    documentObject,
    titleContainer,
    detail,
    draftTitle,
    editingTarget,
    readOnly,
    callbacks
) {
    const resolvedTitle =
        typeof detail.title === "string" && detail.title.length > 0
            ? detail.title
            : extractTitleFromRelativePath(detail.relativePath);
    const isEditingTitle = !readOnly && editingTarget?.kind === "title";

    if (isEditingTitle) {
        const wrapper = documentObject.createElement("div");
        wrapper.className = "inline-title-editor";
        wrapper.dataset.inlineEditorRoot = "title";

        const input = documentObject.createElement("input");
        input.type = "text";
        input.className = "text-input inline-title-input";
        input.placeholder = "File name";
        input.setAttribute("aria-label", "File name");
        input.value = draftTitle ?? resolvedTitle;
        input.addEventListener("input", () => {
            callbacks.onDraftTitleChange(input.value);
        });
        input.addEventListener("keydown", (event) => {
            if (event.isComposing || event.keyCode === 229) {
                return;
            }
            if (event.key === "Escape") {
                event.preventDefault();
                callbacks.onCancelInline();
            } else if (event.key === "Enter") {
                event.preventDefault();
                callbacks.onCommitInline();
            }
        });
        wrapper.addEventListener("focusout", (event) => {
            callbacks.onInlineFocusOut(wrapper, event, () => callbacks.onCommitInline());
        });
        wrapper.appendChild(input);

        const actions = documentObject.createElement("div");
        actions.className = "inline-group";
        const cancelButton = documentObject.createElement("button");
        cancelButton.type = "button";
        cancelButton.className = "btn btn-xs btn-subtle";
        cancelButton.textContent = "Cancel";
        preventMouseDownFocusLoss(cancelButton);
        cancelButton.addEventListener("click", () => callbacks.onCancelInline());
        const doneButton = documentObject.createElement("button");
        doneButton.type = "button";
        doneButton.className = "btn btn-xs btn-primary";
        doneButton.textContent = "Done";
        preventMouseDownFocusLoss(doneButton);
        doneButton.addEventListener("click", () => callbacks.onCommitInline());
        actions.append(cancelButton, doneButton);
        wrapper.appendChild(actions);

        titleContainer.replaceChildren(wrapper);
        return input;
    }

    const heading = documentObject.createElement("h1");
    heading.className = readOnly
        ? "doc-title doc-title-readonly"
        : "doc-title inline-editable-surface";
    heading.textContent = resolvedTitle || detail.file.entity.id;
    if (!readOnly) {
        heading.tabIndex = 0;
        heading.title = "Click to rename .nom file";
        heading.addEventListener("click", (event) => {
            event.stopPropagation();
            callbacks.onStartInlineTitle();
        });
        heading.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === "F2") {
                event.preventDefault();
                event.stopPropagation();
                callbacks.onStartInlineTitle();
            }
        });
    }
    titleContainer.replaceChildren(heading);
    return null;
}

/**
 * Renders a compact non-blocking Layer 2 validation or `ruleset` authoring error banner in Display view.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement | null} container Target banner container.
 * @param {EntityDetail} detail Active entity detail.
 */
function renderValidationBanner(documentObject, container, detail) {
    if (!container) {
        return;
    }
    const diagnostics = detail.validation?.diagnostics ?? [];
    const rulesetErrors = detail.rulesetErrors ?? [];
    if (diagnostics.length === 0 && rulesetErrors.length === 0) {
        container.hidden = true;
        container.replaceChildren();
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    const summary = documentObject.createElement("div");
    summary.className = detail.validation?.hasErrors || rulesetErrors.length > 0
        ? "validation-banner-summary validation-banner-error"
        : "validation-banner-summary validation-banner-warning";
    const totalCount = diagnostics.length + rulesetErrors.length;
    summary.textContent =
        rulesetErrors.length > 0
            ? `Ruleset authoring diagnostics (${totalCount})`
            : `Schema validation diagnostics (${totalCount})`;
    fragment.appendChild(summary);

    const list = documentObject.createElement("ul");
    list.className = "validation-banner-list";
    for (const diagnostic of diagnostics.slice(0, 8)) {
        const item = documentObject.createElement("li");
        item.textContent = `[${diagnostic.severity}] ${diagnostic.code} (${diagnostic.address}): ${diagnostic.message}`;
        list.appendChild(item);
    }
    for (const compileError of rulesetErrors.slice(0, 8)) {
        const item = documentObject.createElement("li");
        item.textContent = `[error] ${compileError.code} (line ${compileError.line}): ${compileError.message}`;
        list.appendChild(item);
    }
    fragment.appendChild(list);

    container.hidden = false;
    container.replaceChildren(fragment);
}
