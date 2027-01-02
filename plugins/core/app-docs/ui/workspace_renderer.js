// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-window viewport rendering for `.nom` Display/Raw views, document header chrome, and vault file panes.
 */

import {
    DEFAULT_WORD_COUNT_DEBOUNCE_MS,
    cancelRuntimeTimer,
    scheduleRuntimeTimer,
} from "./app_docs_runtime.js";
import { copyOrCutBlock, syncCutDimmingForContainer } from "./clipboard_actions.js";
import { renderDisplayWorkspace } from "./display_view.js";
import { DOCUMENT_EVENTS } from "./document_state_machine.js";
import {
    computeFixedBlockPolicy,
    getBlockActionCapabilities,
} from "./fixed_blocks_model.js";
import { findBlockRulesForEntityNode, formatDirectiveLabel } from "./nom_ast_helpers.js";
import { isRawModeLocked } from "./raw_editor.js";
import { syncStubTemplateBar } from "./template_apply_flow.js";
import {
    countDocumentWords,
    formatWordCountLabel,
    formatWordCountTooltip,
    invalidateBlockWordStats,
} from "./wiki_aids_model.js";
import { syncAddBlockBar } from "./workspace_dom.js";
import {
    focusAndPlaceCaret,
    focusInlineTargetPreservingScroll,
    formatErrorMessage,
    syncWorkspaceScrollFill,
    updateModeButtons,
} from "./workspace_helpers.js";
import { getActiveWindowView } from "./workspace_model.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_model.js").AppBaseDisplayCallbacks} AppBaseDisplayCallbacks
 * @typedef {import("./workspace_pane_state.js").AppBasePaneRuntimeExtended} AppBasePaneRuntime
 * @typedef {import("./workspace_model.js").AppBaseRendererController} AppBaseRendererController
 * @typedef {import("./workspace_model.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Creates the viewport and file-pane renderer controller for an active `app-base` workspace instance.
 * @param {AppBaseRuntime} runtime Shared workspace runtime state and host handles.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseRendererController}
 */
export function createWorkspaceRenderer(runtime, controllers) {
    return {
        disposeActiveDisplayView: (paneId) => disposeActiveDisplayView(runtime, paneId),
        disposeActivePluginHost: (paneId) => disposeActivePluginHost(runtime, paneId),
        renderActiveVaultFilePane: (paneId) => renderActiveVaultFilePane(runtime, controllers, paneId),
        renderActiveWorkspace: (paneId, optionsObject = {}) =>
            renderActiveWorkspace(runtime, controllers, paneId, optionsObject),
        syncEntityChrome: (paneId, syncRawText) =>
            syncEntityChrome(runtime, controllers, paneId, syncRawText),
        syncStubTemplateBar: (paneId) => {
            const pane = runtime.getPane(paneId);
            if (pane !== null) {
                syncStubTemplateBar(runtime, controllers, pane);
            }
        },
        syncWordCount: (paneId, syncOptions = {}) => {
            const pane = runtime.getPane(paneId);
            if (pane !== null) {
                if (syncOptions?.debounced) {
                    schedulePaneWordCountSync(runtime, pane);
                } else {
                    syncPaneWordCount(runtime, pane);
                }
            }
        },
        updateActiveWorkspaceTheme: (paneId, nextTheme) =>
            updateActiveWorkspaceTheme(runtime, paneId, nextTheme),
    };
}

/**
 * Builds the callback bag passed to `renderDisplayWorkspace` bound to `pane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {EntityDetail} detail Active entity detail record.
 * @returns {AppBaseDisplayCallbacks}
 */
function buildDisplayWorkspaceCallbacks(runtime, controllers, pane, detail) {
    const { autocomplete } = runtime;
    const paneId = pane.paneId;
    return {
        onApplyFormat: (inputElement, formatKind) => {
            autocomplete.applyFormatToField(inputElement, formatKind);
        },
        onCancelInline: () => {
            controllers.inline.cancelInlineEdit(paneId);
        },
        onCommitInline: () => controllers.inline.commitInlineEdit(paneId),
        onCommitInlineAliases: (rawAlias, fromBlur = false) => {
            void controllers.inline.commitInlineAliases(rawAlias, fromBlur, paneId);
        },
        onCommitInlineTags: (rawTags, fromBlur = false) => {
            void controllers.inline.commitInlineTags(rawTags, fromBlur, paneId);
        },
        onCopyDeepLink: (blockId) => {
            void controllers.explorer.copyInterlinkToken(
                `[[${detail.file.entity.id}:${blockId}]]`
            );
        },
        onCopyText: (text, label = "text") => controllers.explorer.copyPlainText(text, label),
        onCreateFromTemplate: (templateDetail) => {
            void controllers.explorer.createFromTemplate(templateDetail, paneId);
        },
        onDirtyChange: () => {
            if (pane.inlineTarget?.kind === "block" && pane.draftFile?.entity?.blocks) {
                const activeBlock = pane.draftFile.entity.blocks.find(
                    (candidate) => candidate.id === pane.inlineTarget?.blockId
                );
                if (activeBlock) {
                    invalidateBlockWordStats(activeBlock);
                }
            }
            pane.document?.transition({
                draftFile: pane.draftFile,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.LOCAL_EDIT,
                vaultGeneration: runtime.state.vaultGeneration,
            });
            controllers.save.scheduleAutoSave(paneId);
            controllers.navigation.syncWindowShellMeta(paneId);
            schedulePaneWordCountSync(runtime, pane);
        },
        onDraftTitleChange: (nextValue) => {
            pane.draftTitle = nextValue;
            if (pane.document !== null) {
                pane.document.transition({
                    sourceViewId: pane.viewId,
                    type: DOCUMENT_EVENTS.LOCAL_EDIT,
                    vaultGeneration: runtime.state.vaultGeneration,
                });
            }
        },
        onInlineFocusOut: (editorRoot, event, commitAction) => {
            controllers.inline.handleInlineFocusOut(editorRoot, event, commitAction, paneId);
        },
        onInputBlock: (blockIndex, updatedBlock, expectedBlockId = null) => {
            controllers.inline.handleInputBlock(blockIndex, updatedBlock, paneId, expectedBlockId);
        },
        onInputFile: (updatedFile) => {
            controllers.inline.handleInputFile(updatedFile, paneId);
        },
        onMutateBlock: (blockIndex, updatedBlock, expectedBlockId = null) =>
            controllers.inline.handleMutateBlock(blockIndex, updatedBlock, paneId, expectedBlockId),
        onMutateFile: (updatedFile) => controllers.inline.handleMutateFile(updatedFile, paneId),
        onNavigateLink: (targetId, blockId) => {
            controllers.navigation.handleNavigateLink(targetId, blockId, paneId);
        },
        onOpenExternalLink: (kind, target, openOptions = {}) =>
            typeof runtime.shell.openExternalLink === "function"
                ? runtime.shell.openExternalLink(kind, target, {
                      ...openOptions,
                      targetWindowId: paneId,
                  })
                : false,
        onOpenInlineBlockPicker: (
            blockId,
            blockIndex,
            insertPosition = "above",
            pickerOptions = {}
        ) => {
            void controllers.inline.handleOpenInlineBlockPicker(
                blockId,
                blockIndex,
                insertPosition,
                paneId,
                pickerOptions
            );
        },
        onQuickCopyBlock: (blockIndex) => {
            void copyOrCutBlock(runtime, controllers, blockIndex, "copy", paneId);
        },
        onQuickCutBlock: (blockIndex) => {
            void copyOrCutBlock(runtime, controllers, blockIndex, "cut", paneId);
        },
        onQuickMoveBlock: (blockIndex, delta) => {
            void controllers.inline.handleQuickMoveBlock(blockIndex, delta, paneId);
        },
        onQuickRemoveAlias: (aliasToRemove) => {
            void controllers.inline.handleQuickRemoveAlias(aliasToRemove, paneId);
        },
        onQuickRemoveBlock: (blockIndex) => {
            void controllers.inline.handleQuickRemoveBlock(blockIndex, paneId);
        },
        onQuickRemoveTag: (tagToRemove) => {
            void controllers.inline.handleQuickRemoveTag(tagToRemove, paneId);
        },
        onRerender: (nextFocusHint = null) => {
            runtime.autocomplete.close();
            controllers.inline?.clearPendingInlineBlur?.(paneId);
            if (pane.inlineTarget?.kind === "block") {
                pane.inlineTarget = {
                    ...pane.inlineTarget,
                    focusHint: nextFocusHint,
                };
                const inPlaceResult = pane.activeDisplayView?.rerenderEditingBlock?.(nextFocusHint);
                if (inPlaceResult?.handled) {
                    if (inPlaceResult.focusTarget !== null) {
                        focusInlineTargetPreservingScroll(
                            inPlaceResult.focusTarget,
                            pane.viewport?.workspaceScroll ?? null
                        );
                    }
                    return;
                }
            }
            renderActiveWorkspace(runtime, controllers, paneId, { focusInlineTarget: true });
        },
        onSelectInlineBlockPicker: (blockDirective) => {
            void controllers.inline.handleSelectInlineBlockPicker(blockDirective, paneId);
        },
        onSelectTag: (tag) => {
            controllers.bookmarksTags?.openTagInSearch(tag, paneId);
        },
        onSetBlockFixedMode: (blockIndex, nextMode) => {
            void controllers.inline.handleSetBlockFixedMode(blockIndex, nextMode, paneId);
        },
        onShowBacklinks: () => {
            pane.windowShell?.setDrawerOpen("right", true);
            pane.windowShell?.activateDrawerView("right", "backlinks");
            controllers.explorer.syncRightPanelViews(paneId);
        },
        onStartBlockDrag: (event, cardElement, sourceIndex) => {
            const activeEntity = pane.draftFile?.entity ?? pane.activeDetail?.file.entity ?? null;
            const dragPolicy = computeFixedBlockPolicy(activeEntity);
            if (
                !dragPolicy.hasAllowedGap ||
                !getBlockActionCapabilities(activeEntity, sourceIndex, dragPolicy).canDrag
            ) {
                return;
            }
            pane.blockDragController?.beginDrag(event, {
                allowedGapRange: dragPolicy.allowedGapRange,
                blockIndex: sourceIndex,
                cardElement,
                containerElement: pane.viewport.displayBlocks,
                onReorder: (fromIndex, toIndex) => {
                    void controllers.inline.handleQuickMoveBlock(
                        fromIndex,
                        toIndex - fromIndex,
                        paneId
                    );
                },
            });
        },
        onStartInlineAliases: () => {
            void controllers.inline.startInlineEdit({ kind: "aliases" }, paneId);
        },
        onStartInlineBlock: (blockId, focusHint) => {
            void controllers.inline.startInlineEdit({ blockId, focusHint, kind: "block" }, paneId);
        },
        onStartInlineTags: () => {
            void controllers.inline.startInlineEdit({ kind: "tags" }, paneId);
        },
        onStartInlineTitle: () => {
            void controllers.inline.startInlineEdit({ kind: "title" }, paneId);
        },
        registerInlineField: (inputElement, onValueChange) => {
            autocomplete.registerField(inputElement, onValueChange);
        },
    };
}

/**
 * Disposes any mounted `STRAT-PLUGIN` Display Web Component tree for `paneId` (or `"all"`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string | "all"} [paneId] Target window ID or `"all"`.
 * @param {{ preserveBlocksMinHeight?: boolean }} [options] Optional scroll-lock preservation flags.
 */
function disposeActiveDisplayView(runtime, paneId, options = {}) {
    const preserveBlocksMinHeight = Boolean(options.preserveBlocksMinHeight);
    const resetPaneDisplay = (targetPane) => {
        targetPane.displayRenderSeq += 1;
        targetPane.displayRenderPromise = null;
        targetPane.renderedDisplayEntityId = null;
        if (!preserveBlocksMinHeight) {
            targetPane.isPreservingDisplayScroll = false;
            if (targetPane.viewport?.displayBlocks?.style) {
                targetPane.viewport.displayBlocks.style.minHeight = "";
            }
        }
        if (targetPane.activeDisplayView !== null) {
            targetPane.activeDisplayView.dispose();
            targetPane.activeDisplayView = null;
        }
    };
    if (paneId === "all") {
        for (const pane of runtime.getVisiblePanes()) {
            resetPaneDisplay(pane);
        }
        return;
    }
    const pane = runtime.getPane(paneId);
    if (pane !== null) {
        resetPaneDisplay(pane);
    }
}

/**
 * Disposes any mounted third-party or core file-handler plugin view host for `paneId` (or `"all"`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string | "all"} [paneId] Target window ID or `"all"`.
 */
function disposeActivePluginHost(runtime, paneId) {
    if (paneId === "all") {
        for (const pane of runtime.getVisiblePanes()) {
            const extendedPane = /** @type {AppBasePaneRuntime} */ (pane);
            extendedPane.pluginHostRenderSeq = (extendedPane.pluginHostRenderSeq ?? 0) + 1;
            if (pane.activePluginHost !== null) {
                pane.activePluginHost.dispose();
                pane.activePluginHost = null;
            }
        }
        return;
    }
    const pane = /** @type {AppBasePaneRuntime | null} */ (runtime.getPane(paneId));
    if (pane === null) {
        return;
    }
    pane.pluginHostRenderSeq = (pane.pluginHostRenderSeq ?? 0) + 1;
    if (pane.activePluginHost !== null) {
        pane.activePluginHost.dispose();
        pane.activePluginHost = null;
    }
}

/**
 * Mounts the appropriate renderer (`raw_text`, `binary_unsupported`, or `plugin_handled`) for `activeFile` inside `pane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {OpenedVaultFile & { alwaysOpenExternally?: boolean }} activeFile Active non-`.nom` vault file descriptor.
 */
function mountActiveVaultFileRenderer(runtime, controllers, pane, activeFile) {
    const { shell, transport } = runtime;
    const viewport = pane.viewport;
    const paneId = pane.paneId;

    if (activeFile.kind === "raw_text") {
        pane.rawTextEditor = shell.fileViews.renderRawTextFileView(
            viewport.rawTextFilePane,
            activeFile,
            {
                onBlur: () => {
                    if (pane.rawTextEditor?.isDirty()) {
                        void controllers.save.saveActiveRawTextFile({ fromAutoSave: true }, paneId);
                    }
                },
                onInput: () => {
                    pane.document?.transition({
                        draftRawText: pane.rawTextEditor?.getContent() ?? "",
                        sourceViewId: pane.viewId,
                        type: DOCUMENT_EVENTS.LOCAL_EDIT,
                        vaultGeneration: runtime.state.vaultGeneration,
                    });
                    controllers.save.scheduleAutoSave(paneId);
                    controllers.navigation.syncWindowShellMeta(paneId);
                },
                onOpenExternally: (filePath) => {
                    void controllers.navigation.openExternalVaultFile(filePath);
                },
            }
        );
        return;
    }
    if (activeFile.kind === "binary_unsupported") {
        const binaryCallbacks = {
            onOpenExternally: (filePath) => {
                void controllers.navigation.openExternalVaultFile(filePath);
            },
        };
        if (typeof shell.fileViews.setAlwaysOpenExternally === "function") {
            binaryCallbacks.onToggleAlwaysOpenExternally = (
                extension,
                enabled,
                checkboxElement
            ) => {
                void controllers.navigation.handleToggleAlwaysOpenExternally(
                    extension,
                    enabled,
                    checkboxElement,
                    paneId
                );
            };
        }
        shell.fileViews.renderBinaryUnsupportedView(
            viewport.binaryFallbackPane,
            activeFile,
            binaryCallbacks
        );
        return;
    }
    if (activeFile.kind === "plugin_handled") {
        const renderSeq = (pane.pluginHostRenderSeq ?? 0) + 1;
        pane.pluginHostRenderSeq = renderSeq;
        const capturedGeneration = runtime.state.vaultGeneration;
        const isCurrentMount = () =>
            !runtime.disposed &&
            runtime.state.vaultGeneration === capturedGeneration &&
            runtime.windows.get(paneId) === pane &&
            pane.pluginHostRenderSeq === renderSeq &&
            pane.activeVaultFile === activeFile &&
            pane.viewport !== null;
        void shell.fileViews
            .mountPluginHostView(viewport.pluginHostPane, activeFile, {
                importModule: runtime.importPluginModule,
                onOpenExternally: (filePath) => {
                    void controllers.navigation.openExternalVaultFile(filePath);
                },
                transport,
            })
            .then((hostHandle) => {
                if (!isCurrentMount()) {
                    hostHandle?.dispose?.();
                    return;
                }
                if (pane.activePluginHost !== null && pane.activePluginHost !== hostHandle) {
                    pane.activePluginHost.dispose();
                }
                pane.activePluginHost = hostHandle;
            })
            .catch((error) => {
                if (isCurrentMount()) {
                    controllers.save?.setNotice?.(formatErrorMessage(error), "error");
                }
            });
    }
}

/**
 * Renders the non-`.nom` vault file pane (raw text, binary fallback, or plugin host) in `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
function renderActiveVaultFilePane(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    const activeFile = pane.activeVaultFile;
    disposeActiveDisplayView(runtime, pane.paneId);
    disposeActivePluginHost(runtime, pane.paneId);
    pane.rawTextEditor = null;

    const viewport = pane.viewport;
    if (!viewport) {
        return;
    }

    if (activeFile === null) {
        viewport.vaultFilePane.hidden = true;
        viewport.rawTextFilePane.hidden = true;
        viewport.binaryFallbackPane.hidden = true;
        viewport.pluginHostPane.hidden = true;
        syncWorkspaceScrollFill(viewport, false);
        return;
    }

    viewport.emptyState.hidden = true;
    viewport.workspaceBody.hidden = true;
    viewport.vaultFilePane.hidden = false;
    syncWorkspaceScrollFill(viewport, activeFile.kind === "raw_text");
    viewport.viewHeaderEmptyTitle.hidden = false;
    viewport.viewHeaderEmptyTitle.textContent = activeFile.relativePath;
    viewport.viewHeaderDocMeta.hidden = true;
    viewport.viewHeaderActions.hidden = true;
    if (viewport.workspaceActions) {
        viewport.workspaceActions.hidden = true;
    }
    if (viewport.deleteConfirmGroup) {
        viewport.deleteConfirmGroup.hidden = true;
    }
    if (viewport.docMoreButton) {
        viewport.docMoreButton.hidden = true;
        viewport.docMoreButton.setAttribute("aria-expanded", "false");
    }
    if (viewport.docMorePopover) {
        viewport.docMorePopover.hidden = true;
    }
    viewport.moveFileForm.hidden = true;
    syncPaneWordCount(runtime, pane);

    viewport.rawTextFilePane.hidden = activeFile.kind !== "raw_text";
    viewport.binaryFallbackPane.hidden = activeFile.kind !== "binary_unsupported";
    viewport.pluginHostPane.hidden = activeFile.kind !== "plugin_handled";

    mountActiveVaultFileRenderer(runtime, controllers, pane, activeFile);
    controllers.explorer.syncRightPanelViews(pane.paneId);
    controllers.explorer.renderFileTree(pane.paneId);
    controllers.bookmarksTags?.syncHeaderBookmarkButton(pane.paneId);
    controllers.bookmarksTags?.renderBookmarksDrawers(pane.paneId);
    controllers.bookmarksTags?.renderTagsDrawers(pane.paneId);
    controllers.navigation.syncWindowShellMeta(pane.paneId);
    controllers.navigation.refreshHistoryButtons(pane.paneId);
}

/**
 * Renders the active `.nom` workspace pane, right-drawer views, explorer selection, and window shell chrome for `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @param {{ focusInlineTarget?: boolean, modeToggleOnly?: boolean, preserveScroll?: boolean, restoreActiveViewScroll?: boolean, scrollToError?: boolean, syncRawText?: boolean }} [optionsObject] Render options.
 */
function renderActiveWorkspace(runtime, controllers, paneId, optionsObject = {}) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    const { documentObject, state } = runtime;
    pane.blockDragController?.cancel();
    controllers.inline?.clearPendingInlineBlur?.(pane.paneId);
    const viewport = pane.viewport;
    if (!viewport) {
        disposeActiveDisplayView(runtime, pane.paneId);
        controllers.explorer.syncRightPanelViews(pane.paneId);
        controllers.explorer.renderFileTree(pane.paneId);
        return;
    }

    const detail = pane.activeDetail;
    const invalidNom = pane.activeInvalidNom;
    const rawLocked =
        (detail !== null || invalidNom !== null) &&
        isRawModeLocked(pane, controllers.save.isRawDirty(pane.paneId));
    const willRenderDisplay =
        !rawLocked && !pane.rawMode && detail !== null && pane.draftFile !== null;
    if (
        optionsObject.modeToggleOnly &&
        willRenderDisplay &&
        pane.renderedDisplayEntityId === detail.file.entity.id &&
        typeof pane.activeDisplayView?.updateReadOnly === "function" &&
        pane.activeDisplayView.updateReadOnly(!pane.editMode, {
            detail,
            draftFile: pane.draftFile,
            highlightedBlockId: pane.highlightedBlockId,
        })
    ) {
        syncInPlaceDisplayModeChrome(runtime, controllers, pane, viewport, detail, rawLocked);
        return;
    }

    if (
        willRenderDisplay &&
        pane.renderedDisplayEntityId === detail.file.entity.id &&
        !optionsObject.restoreActiveViewScroll &&
        tryApplyInPlaceDisplayTransition(
            runtime,
            controllers,
            pane,
            viewport,
            detail,
            rawLocked,
            optionsObject
        )
    ) {
        return;
    }
    const isSameEntityDisplay =
        optionsObject.preserveScroll !== false &&
        willRenderDisplay &&
        pane.renderedDisplayEntityId === detail.file.entity.id;
    const isSameEntityToRaw =
        !willRenderDisplay &&
        detail !== null &&
        (pane.rawMode || rawLocked) &&
        pane.renderedDisplayEntityId === detail.file.entity.id;
    const restoreViewScroll = Boolean(optionsObject.restoreActiveViewScroll) && willRenderDisplay;
    const scrollElement = viewport.workspaceScroll ?? null;
    /** @type {number | null} */
    let savedScrollTop = null;
    let lockedMinHeight = false;

    if (isSameEntityDisplay || isSameEntityToRaw) {
        if (isSameEntityDisplay && scrollElement !== null && Number.isFinite(scrollElement.scrollTop)) {
            savedScrollTop = Math.max(0, scrollElement.scrollTop);
        }
        const previousBlocksHeight = measureElementHeightPx(viewport.displayBlocks);
        if (previousBlocksHeight > 0 && viewport.displayBlocks?.style) {
            viewport.displayBlocks.style.minHeight = `${previousBlocksHeight}px`;
            lockedMinHeight = true;
        }
        if (isSameEntityDisplay) {
            pane.isPreservingDisplayScroll = true;
        }
    } else if (restoreViewScroll) {
        const activeView = getActiveWindowView(state.workspace, pane.paneId);
        if (activeView !== null && Number.isFinite(activeView.scrollTop) && activeView.scrollTop > 0) {
            savedScrollTop = Math.round(activeView.scrollTop);
            pane.isPreservingDisplayScroll = true;
        }
    }

    const withRetainedStylesheets =
        typeof runtime.shell.nomViews?.withRetainedStylesheets === "function"
            ? runtime.shell.nomViews.withRetainedStylesheets
            : (callback) => callback();

    withRetainedStylesheets(() => {
        disposeActiveDisplayView(runtime, pane.paneId, {
            preserveBlocksMinHeight: lockedMinHeight || isSameEntityDisplay || restoreViewScroll,
        });
        const syncRawText = optionsObject.syncRawText ?? false;
        syncEntityChrome(runtime, controllers, pane.paneId, syncRawText, {
            skipRawChrome: true,
            skipShellMetaSync: true,
        });

        if (detail === null && invalidNom === null) {
            pane.isPreservingDisplayScroll = false;
            if (viewport.displayBlocks?.style) {
                viewport.displayBlocks.style.minHeight = "";
            }
            if (viewport.structureLockedNote) {
                viewport.structureLockedNote.hidden = true;
            }
            syncStubTemplateBar(runtime, controllers, pane);
            controllers.explorer.syncRightPanelViews(pane.paneId);
            controllers.explorer.renderFileTree(pane.paneId);
            controllers.bookmarksTags?.renderBookmarksDrawers(pane.paneId);
            controllers.bookmarksTags?.renderTagsDrawers(pane.paneId);
            controllers.navigation.syncWindowShellMeta(pane.paneId);
            return;
        }

        if (rawLocked && !pane.rawMode) {
            pane.rawMode = true;
        }

        viewport.displayPane.hidden = pane.rawMode;
        viewport.rawPane.hidden = !pane.rawMode;
        viewport.displayPane.classList.toggle("display-pane-readonly", !pane.editMode);
        viewport.displayPane.dataset.mode = pane.editMode ? "edit" : "display";
        viewport.rawPane.dataset.mode = pane.editMode ? "edit" : "display";

        const activeEntity = detail !== null ? (pane.draftFile?.entity ?? detail.file.entity) : null;
        const allowedBlockRules =
            activeEntity !== null
                ? findBlockRulesForEntityNode(state.activeSchema, activeEntity)
                : [];
        syncBottomBlockBar(
            documentObject,
            viewport,
            pane,
            detail,
            activeEntity,
            allowedBlockRules,
            controllers
        );
        syncStubTemplateBar(runtime, controllers, pane);

        syncRawPaneMode(viewport, pane.editMode, rawLocked, countLayer2Diagnostics(pane));
        if (pane.rawMode || syncRawText) {
            controllers.save.syncRawEditorVisuals(
                { scrollToError: Boolean(optionsObject.scrollToError) },
                pane.paneId
            );
        } else {
            updateModeButtons(viewport, pane.editMode, pane.rawMode, rawLocked);
        }

        if (!pane.rawMode && detail !== null && pane.draftFile !== null) {
            const renderSeq = pane.displayRenderSeq;
            const isStale = () => runtime.disposed || pane.displayRenderSeq !== renderSeq;
            const displayHandle = renderDisplayWorkspace(
                {
                    blocksContainer: viewport.displayBlocks,
                    headerMetaContainer: viewport.displayHeaderMetaSlot,
                    titleContainer: viewport.displayTitleSlot,
                    validationContainer: viewport.displayValidationBanner,
                },
                detail,
                pane.draftFile,
                {
                    activeSchema: state.activeSchema,
                    catalogRevision: state.catalogRevision ?? 0,
                    createIcon:
                        typeof runtime.shell.createIcon === "function"
                            ? runtime.shell.createIcon
                            : null,
                    draftTitle: pane.draftTitle,
                    editingTarget: pane.editMode ? pane.inlineTarget : null,
                    globalObject: runtime.globalObject,
                    highlightedBlockId: pane.highlightedBlockId,
                    isStale,
                    nomViews: runtime.shell.nomViews ?? null,
                    onOpenPluginSettings:
                        typeof runtime.shell.openSettings === "function"
                            ? () => runtime.shell.openSettings("plugins")
                            : null,
                    readOnly: !pane.editMode,
                    theme:
                        typeof runtime.shell.getTheme === "function"
                            ? runtime.shell.getTheme()
                            : "dark",
                    ui: runtime.ui ?? null,
                    vaultEpoch:
                        typeof runtime.shell.getVaultEpoch === "function"
                            ? runtime.shell.getVaultEpoch()
                            : null,
                },
                state.entityLookup,
                buildDisplayWorkspaceCallbacks(runtime, controllers, pane, detail)
            );
            pane.activeDisplayView = displayHandle;
            pane.displayRenderPromise = displayHandle.ready;
            pane.renderedDisplayEntityId = detail.file.entity.id;
            syncCutDimmingForContainer(runtime, viewport.displayBlocks);
            if (optionsObject.focusInlineTarget && displayHandle.focusTarget !== null) {
                focusAndPlaceCaret(displayHandle.focusTarget, { preventScroll: true });
            }
            const finalizeDisplayRender = (resolvedTarget) => {
                if (isStale()) {
                    return;
                }
                syncCutDimmingForContainer(runtime, viewport.displayBlocks);
                if (viewport.displayBlocks?.style && viewport.displayBlocks.style.minHeight) {
                    viewport.displayBlocks.style.minHeight = "";
                }
                const canScroll =
                    scrollElement !== null && pane.viewport?.workspaceScroll === scrollElement;
                const shouldRestoreScroll =
                    (isSameEntityDisplay || restoreViewScroll) && savedScrollTop !== null && canScroll;
                if (shouldRestoreScroll) {
                    scrollElement.scrollTop = savedScrollTop;
                }
                const targetToFocus = optionsObject.focusInlineTarget
                    ? (displayHandle.focusTarget ?? resolvedTarget)
                    : null;
                if (targetToFocus !== null && targetToFocus.isConnected !== false) {
                    focusInlineTargetPreservingScroll(targetToFocus, scrollElement);
                }
                if (
                    canScroll &&
                    (shouldRestoreScroll || targetToFocus !== null) &&
                    Number.isFinite(scrollElement.scrollTop)
                ) {
                    const activeView = getActiveWindowView(state.workspace, pane.paneId);
                    if (activeView !== null) {
                        activeView.scrollTop = Math.max(0, Math.round(scrollElement.scrollTop));
                    }
                }
                pane.isPreservingDisplayScroll = false;
            };
            void displayHandle.ready.then(finalizeDisplayRender, () => {
                if (!isStale()) {
                    if (viewport.displayBlocks?.style && viewport.displayBlocks.style.minHeight) {
                        viewport.displayBlocks.style.minHeight = "";
                    }
                    pane.isPreservingDisplayScroll = false;
                }
            });
        } else {
            pane.isPreservingDisplayScroll = false;
            if (viewport.displayBlocks?.style) {
                viewport.displayBlocks.style.minHeight = "";
            }
        }

        controllers.explorer.syncRightPanelViews(pane.paneId);
        controllers.explorer.renderFileTree(pane.paneId);
        controllers.bookmarksTags?.syncHeaderBookmarkButton(pane.paneId);
        controllers.bookmarksTags?.renderBookmarksDrawers(pane.paneId);
        controllers.bookmarksTags?.renderTagsDrawers(pane.paneId);
        controllers.navigation.syncWindowShellMeta(pane.paneId);
    });
}

/**
 * Propagates a color theme change in place to mounted `.nom` plugin handlers inside `paneId`
 * without tearing down the workspace DOM or disrupting active inline editors.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string | undefined} paneId Target window ID (defaults to focused window).
 * @param {string} nextTheme Resolved color theme (`"dark"` or `"light"`).
 */
function updateActiveWorkspaceTheme(runtime, paneId, nextTheme) {
    const pane = runtime.getPane(paneId);
    if (pane !== null && !pane.rawMode && pane.activeDetail !== null) {
        pane.activeDisplayView?.updateTheme?.(nextTheme);
    }
}

/**
 * Synchronizes viewport header metadata, empty-state visibility, and optional raw `.nom` text buffer for `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @param {boolean} [syncRawText] Whether to overwrite the Raw `.nom` textarea with persisted source.
 * @param {{ skipRawChrome?: boolean, skipShellMetaSync?: boolean }} [options] Internal deduplication options.
 */
function syncEntityChrome(runtime, controllers, paneId, syncRawText = false, options = {}) {
    const pane = runtime.getPane(paneId);
    const viewport = pane?.viewport;
    if (!pane || !viewport) {
        return;
    }

    const detail = pane.activeDetail;
    const invalidNom = pane.activeInvalidNom;
    const hasEntity = detail !== null || invalidNom !== null;
    const rawLocked = hasEntity && isRawModeLocked(pane, controllers.save.isRawDirty(pane.paneId));
    if (rawLocked && !pane.rawMode) {
        pane.rawMode = true;
    }

    viewport.vaultFilePane.hidden = true;
    viewport.viewHeaderEmptyTitle.textContent = "No file open";
    viewport.emptyState.hidden = hasEntity;
    viewport.workspaceBody.hidden = !hasEntity;
    syncWorkspaceScrollFill(viewport, hasEntity && pane.rawMode);
    viewport.viewHeaderEmptyTitle.hidden = hasEntity;
    viewport.viewHeaderDocMeta.hidden = !hasEntity;
    viewport.viewHeaderActions.hidden = !hasEntity;
    controllers.bookmarksTags?.syncHeaderBookmarkButton(pane.paneId);
    controllers.navigation.refreshHistoryButtons(pane.paneId);

    if (!hasEntity) {
        viewport.moveFileForm.hidden = true;
        if (viewport.workspaceActions) {
            viewport.workspaceActions.hidden = true;
        }
        if (viewport.deleteConfirmGroup) {
            viewport.deleteConfirmGroup.hidden = true;
        }
        if (viewport.docMoreButton) {
            viewport.docMoreButton.hidden = true;
            viewport.docMoreButton.setAttribute("aria-expanded", "false");
        }
        if (viewport.docMorePopover) {
            viewport.docMorePopover.hidden = true;
        }
        syncPaneWordCount(runtime, pane);
        if (!options.skipShellMetaSync) {
            controllers.navigation.syncWindowShellMeta(pane.paneId);
        }
        return;
    }

    if (detail !== null) {
        const effectiveDirective = pane.draftFile?.entity.directive ?? detail.file.entity.directive;
        viewport.docIdBadge.hidden = false;
        viewport.docIdBadge.textContent = detail.file.entity.id;
        viewport.docKindBadge.textContent = formatDirectiveLabel(effectiveDirective);
        viewport.docKindBadge.className =
            effectiveDirective === "template" ? "pill pill-template" : "pill";
        viewport.docPathButton.textContent = detail.relativePath;
        viewport.docPathButton.disabled = !pane.editMode;
        if (viewport.renameDocButton) {
            viewport.renameDocButton.disabled = !pane.editMode;
        }
        viewport.docPathButton.classList.toggle("path-chip-readonly", !pane.editMode);
        viewport.docPathButton.title = pane.editMode
            ? "Move or rename .nom file"
            : detail.relativePath;
        viewport.movePathInput.value = detail.relativePath;
        if (viewport.workspaceActions) {
            viewport.workspaceActions.hidden = Boolean(viewport.deleteConfirmGroup?.hidden ?? true);
        }
        if (viewport.docMoreButton) {
            viewport.docMoreButton.hidden = false;
        }
        if (!pane.editMode) {
            viewport.moveFileForm.hidden = true;
        }
        if (syncRawText) {
            viewport.rawNomEditor.value = detail.rawNom;
            pane.lastSavedRawSource = detail.rawNom;
            pane.activeNomDiagnostic = null;
            pane.activeLayer2Validation = detail.validation ?? null;
            pane.activeRulesetErrors = detail.rulesetErrors ?? [];
            controllers.save.refreshRawMetrics(pane.paneId);
            if (!options.skipRawChrome) {
                controllers.save.syncRawEditorVisuals({ skipLineNumbers: true }, pane.paneId);
            }
        }
    } else if (invalidNom !== null) {
        viewport.docIdBadge.hidden = true;
        viewport.docKindBadge.textContent = "Invalid .nom";
        viewport.docKindBadge.className = "pill pill-error";
        viewport.docPathButton.textContent = invalidNom.relativePath;
        viewport.docPathButton.disabled = true;
        if (viewport.renameDocButton) {
            viewport.renameDocButton.disabled = true;
        }
        viewport.docPathButton.classList.add("path-chip-readonly");
        viewport.docPathButton.title = invalidNom.relativePath;
        viewport.moveFileForm.hidden = true;
        if (viewport.workspaceActions) {
            viewport.workspaceActions.hidden = true;
        }
        if (viewport.deleteConfirmGroup) {
            viewport.deleteConfirmGroup.hidden = true;
        }
        if (viewport.docMoreButton) {
            viewport.docMoreButton.hidden = true;
            viewport.docMoreButton.setAttribute("aria-expanded", "false");
        }
        if (viewport.docMorePopover) {
            viewport.docMorePopover.hidden = true;
        }
        if (syncRawText) {
            viewport.rawNomEditor.value = invalidNom.rawNom;
            pane.lastSavedRawSource = invalidNom.rawNom;
            pane.activeNomDiagnostic = invalidNom.diagnostic;
            pane.activeLayer2Validation = null;
            pane.activeRulesetErrors = [];
            controllers.save.refreshRawMetrics(pane.paneId);
            if (!options.skipRawChrome) {
                controllers.save.syncRawEditorVisuals({ skipLineNumbers: true }, pane.paneId);
            }
        }
    }

    if (!options.skipRawChrome) {
        const updatedLocked = isRawModeLocked(pane, controllers.save.isRawDirty(pane.paneId));
        syncRawPaneMode(viewport, pane.editMode, updatedLocked, countLayer2Diagnostics(pane));
        updateModeButtons(viewport, pane.editMode, pane.rawMode, updatedLocked);
    }
    syncPaneWordCount(runtime, pane);
    if (!options.skipShellMetaSync) {
        controllers.navigation.syncWindowShellMeta(pane.paneId);
    }
}

/**
 * Schedules a leading-plus-trailing debounced document word-count update on `pane` so the first
 * keystroke feels immediate while rapid typing bursts coalesce into a single trailing DOM update.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 */
function schedulePaneWordCountSync(runtime, pane) {
    const delayMs =
        Number.isFinite(runtime.wordCountDebounceMs) && runtime.wordCountDebounceMs >= 0
            ? runtime.wordCountDebounceMs
            : DEFAULT_WORD_COUNT_DEBOUNCE_MS;
    if (delayMs === 0) {
        syncPaneWordCount(runtime, pane);
        return;
    }
    const scheduleWindowEnd = () => {
        pane.wordCountTimerId = scheduleRuntimeTimer(
            runtime,
            () => {
                pane.wordCountTimerId = null;
                if (runtime.disposed || (runtime.windows && runtime.windows.get(pane.paneId) !== pane)) {
                    pane.wordCountPending = false;
                    return;
                }
                if (pane.wordCountPending) {
                    pane.wordCountPending = false;
                    syncPaneWordCount(runtime, pane);
                }
            },
            delayMs
        );
    };
    if (pane.wordCountTimerId === null || pane.wordCountTimerId === undefined) {
        pane.wordCountPending = false;
        syncPaneWordCount(runtime, pane);
        scheduleWindowEnd();
        return;
    }
    pane.wordCountPending = true;
    cancelRuntimeTimer(runtime, pane.wordCountTimerId);
    scheduleWindowEnd();
}

/**
 * Updates the subtle document word count indicator inside `pane.viewport.docWordCount` immediately,
 * cancelling any pending debounced word-count timer on `pane`.
 * Hides cleanly when no valid `.nom` entity detail is active.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 */
function syncPaneWordCount(runtime, pane) {
    if (pane.wordCountTimerId !== null && pane.wordCountTimerId !== undefined) {
        cancelRuntimeTimer(runtime, pane.wordCountTimerId);
        pane.wordCountTimerId = null;
    }
    pane.wordCountPending = false;
    const wordCountNode = pane.viewport?.docWordCount ?? null;
    if (!wordCountNode) {
        return;
    }
    if (pane.activeDetail === null) {
        wordCountNode.hidden = true;
        wordCountNode.textContent = "";
        wordCountNode.title = "";
        if (wordCountNode.dataset) {
            delete wordCountNode.dataset.wordCount;
        }
        return;
    }
    const activeFile = pane.draftFile ?? pane.activeDetail.file;
    const stats = countDocumentWords(activeFile, runtime.state.entityLookup);
    wordCountNode.hidden = false;
    wordCountNode.textContent = formatWordCountLabel(stats.wordCount);
    wordCountNode.title = formatWordCountTooltip(stats);
    if (wordCountNode.dataset) {
        wordCountNode.dataset.wordCount = String(stats.wordCount);
    }
}

/**
 * Attempts a keyed in-place Display transition (`setInlineTarget` or `patchBlocks`) on an already
 * mounted `activeDisplayView`, keeping untouched sibling block cards and plugin Web Components
 * alive and skipping unchanged side-drawer rebuilds.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {Record<string, any>} viewport Viewport DOM references.
 * @param {EntityDetail} detail Active entity detail.
 * @param {boolean} rawLocked True when Layer 1 `.nom` syntax errors lock Raw mode.
 * @param {{ focusInlineTarget?: boolean, inlineTransitionOnly?: boolean, preserveScroll?: boolean, scrollToError?: boolean, syncRawText?: boolean }} optionsObject Render options.
 * @returns {boolean}
 */
function tryApplyInPlaceDisplayTransition(
    runtime,
    controllers,
    pane,
    viewport,
    detail,
    rawLocked,
    optionsObject
) {
    const activeView = pane.activeDisplayView;
    if (!activeView) {
        return false;
    }
    const inlineTransitionOnly = Boolean(optionsObject.inlineTransitionOnly);
    const nextEditingTarget = pane.editMode ? pane.inlineTarget : null;
    const transitionResult = inlineTransitionOnly
        ? typeof activeView.setInlineTarget === "function"
            ? activeView.setInlineTarget(nextEditingTarget, {
                  catalogRevision: runtime.state.catalogRevision ?? 0,
                  detail,
                  draftFile: pane.draftFile,
                  draftTitle: pane.draftTitle,
                  entityLookup: runtime.state.entityLookup,
                  highlightedBlockId: pane.highlightedBlockId,
                  readOnly: !pane.editMode,
              })
            : null
        : typeof activeView.patchBlocks === "function"
          ? activeView.patchBlocks({
                catalogRevision: runtime.state.catalogRevision ?? 0,
                detail,
                draftFile: pane.draftFile,
                draftTitle: pane.draftTitle,
                editingTarget: nextEditingTarget,
                entityLookup: runtime.state.entityLookup,
                highlightedBlockId: pane.highlightedBlockId,
                readOnly: !pane.editMode,
            })
          : null;
    if (!transitionResult?.handled) {
        return false;
    }

    const scrollElement = viewport.workspaceScroll ?? null;
    const savedScrollTop =
        optionsObject.preserveScroll !== false &&
        scrollElement !== null &&
        Number.isFinite(scrollElement.scrollTop)
            ? Math.max(0, scrollElement.scrollTop)
            : null;
    const displayRenderSeq = pane.displayRenderSeq;
    const transitionSeq = (pane.displayTransitionSeq ?? 0) + 1;
    pane.displayTransitionSeq = transitionSeq;
    pane.displayRenderPromise = transitionResult.ready;
    const isTransitionStale = () =>
        runtime.disposed ||
        pane.displayRenderSeq !== displayRenderSeq ||
        pane.displayTransitionSeq !== transitionSeq;

    syncCutDimmingForContainer(runtime, viewport.displayBlocks);
    if (optionsObject.focusInlineTarget && transitionResult.focusTarget !== null) {
        focusAndPlaceCaret(transitionResult.focusTarget, { preventScroll: true });
    }
    if (transitionResult.ready !== null) {
        void transitionResult.ready.then(
            (resolvedTarget) => {
                if (isTransitionStale()) {
                    return;
                }
                syncCutDimmingForContainer(runtime, viewport.displayBlocks);
                const canScroll =
                    scrollElement !== null && pane.viewport?.workspaceScroll === scrollElement;
                if (savedScrollTop !== null && canScroll) {
                    scrollElement.scrollTop = savedScrollTop;
                }
                const targetToFocus = optionsObject.focusInlineTarget
                    ? (transitionResult.focusTarget ?? resolvedTarget)
                    : null;
                if (targetToFocus !== null && targetToFocus.isConnected !== false) {
                    focusInlineTargetPreservingScroll(targetToFocus, scrollElement);
                }
                if (canScroll && Number.isFinite(scrollElement.scrollTop)) {
                    const activeViewState = getActiveWindowView(runtime.state.workspace, pane.paneId);
                    if (activeViewState !== null) {
                        activeViewState.scrollTop = Math.max(0, Math.round(scrollElement.scrollTop));
                    }
                }
            },
            () => {}
        );
    }

    if (inlineTransitionOnly) {
        syncPaneWordCount(runtime, pane);
        controllers.navigation.syncWindowShellMeta(pane.paneId);
        return true;
    }

    const syncRawText = Boolean(optionsObject.syncRawText);
    syncEntityChrome(runtime, controllers, pane.paneId, syncRawText, {
        skipRawChrome: true,
        skipShellMetaSync: true,
    });
    const activeEntity = pane.draftFile?.entity ?? detail.file.entity;
    const allowedBlockRules = findBlockRulesForEntityNode(runtime.state.activeSchema, activeEntity);
    syncBottomBlockBar(
        runtime.documentObject,
        viewport,
        pane,
        detail,
        activeEntity,
        allowedBlockRules,
        controllers
    );
    syncStubTemplateBar(runtime, controllers, pane);
    syncRawPaneMode(viewport, pane.editMode, rawLocked, countLayer2Diagnostics(pane));
    if (syncRawText) {
        controllers.save.syncRawEditorVisuals(
            { scrollToError: Boolean(optionsObject.scrollToError) },
            pane.paneId
        );
    } else {
        updateModeButtons(viewport, pane.editMode, pane.rawMode, rawLocked);
    }
    controllers.explorer.syncRightPanelViews(pane.paneId);
    controllers.navigation.syncWindowShellMeta(pane.paneId);
    return true;
}

/**
 * Counts active Layer 2 validation diagnostics plus `ruleset` authoring compile errors on `pane`.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @returns {number}
 */
function countLayer2Diagnostics(pane) {
    const validationCount = pane.activeLayer2Validation?.diagnostics?.length ?? 0;
    const rulesetCount = pane.activeRulesetErrors?.length ?? 0;
    return validationCount + rulesetCount;
}

/**
 * Measures an element's rendered vertical pixel height using `offsetHeight` or `getBoundingClientRect`.
 * @param {HTMLElement | null | undefined} element Target DOM element.
 * @returns {number}
 */
function measureElementHeightPx(element) {
    if (!element) {
        return 0;
    }
    if (Number.isFinite(element.offsetHeight) && element.offsetHeight > 0) {
        return Math.ceil(element.offsetHeight);
    }
    if (typeof element.getBoundingClientRect === "function") {
        const rect = element.getBoundingClientRect();
        if (Number.isFinite(rect?.height) && rect.height > 0) {
            return Math.ceil(rect.height);
        }
    }
    return 0;
}

/**
 * Synchronizes viewport chrome controls after an in-place Display <-> Edit toggle without tearing
 * down the mounted entity tree or rebuilding unrelated side drawers.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {Record<string, any>} viewport Viewport DOM references.
 * @param {EntityDetail} detail Active entity detail.
 * @param {boolean} rawLocked True when Layer 1 `.nom` errors lock Raw mode.
 */
function syncInPlaceDisplayModeChrome(runtime, controllers, pane, viewport, detail, rawLocked) {
    const { documentObject, state } = runtime;
    viewport.displayPane.classList.toggle("display-pane-readonly", !pane.editMode);
    viewport.displayPane.dataset.mode = pane.editMode ? "edit" : "display";
    viewport.rawPane.dataset.mode = pane.editMode ? "edit" : "display";
    viewport.docPathButton.disabled = !pane.editMode;
    if (viewport.renameDocButton) {
        viewport.renameDocButton.disabled = !pane.editMode;
    }
    viewport.docPathButton.classList.toggle("path-chip-readonly", !pane.editMode);
    viewport.docPathButton.title = pane.editMode
        ? "Move or rename .nom file"
        : detail.relativePath;
    if (!pane.editMode) {
        viewport.moveFileForm.hidden = true;
    }

    const activeEntity = pane.draftFile?.entity ?? detail.file.entity;
    const allowedBlockRules = findBlockRulesForEntityNode(state.activeSchema, activeEntity);
    syncBottomBlockBar(
        documentObject,
        viewport,
        pane,
        detail,
        activeEntity,
        allowedBlockRules,
        controllers
    );
    syncStubTemplateBar(runtime, controllers, pane);
    syncRawPaneMode(viewport, pane.editMode, rawLocked, countLayer2Diagnostics(pane));
    updateModeButtons(viewport, pane.editMode, pane.rawMode, rawLocked);
    controllers.navigation.syncWindowShellMeta(pane.paneId);
}

/**
 * Synchronizes the bottom `Add block:` bar and quiet locked-structure status note for `pane`
 * based on Edit mode, allowed schema rules, and `STRAT-DOC-013` fixed-block gap availability.
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any>} viewport Viewport DOM references.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {EntityDetail | null} detail Active entity detail.
 * @param {NomEntity | null} activeEntity Active root entity AST.
 * @param {Array<BlockRule>} allowedBlockRules Compiled allowed Top-Level Block rules.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function syncBottomBlockBar(
    documentObject,
    viewport,
    pane,
    detail,
    activeEntity,
    allowedBlockRules,
    controllers
) {
    const fixedPolicy = activeEntity !== null ? computeFixedBlockPolicy(activeEntity) : null;
    const canShowAddBar =
        pane.editMode &&
        detail !== null &&
        allowedBlockRules.length > 0 &&
        Boolean(fixedPolicy?.hasAllowedGap);
    viewport.addBlockBar.hidden = !canShowAddBar;
    if (canShowAddBar) {
        syncAddBlockBar(documentObject, viewport, allowedBlockRules, (blockDirective) => {
            void controllers.inline.handleDisplayAddBlock(blockDirective, null, pane.paneId);
        });
    }
    if (viewport.structureLockedNote) {
        const showLockedNote =
            pane.editMode &&
            detail !== null &&
            fixedPolicy !== null &&
            fixedPolicy.enforced &&
            !fixedPolicy.hasAllowedGap;
        viewport.structureLockedNote.hidden = !showLockedNote;
        if (showLockedNote) {
            viewport.structureLockedNote.textContent = fixedPolicy.entityFixedAll
                ? "Structure locked (fixed=all). Block content remains editable; switch to Raw .nom mode to change layout."
                : "No editable insertion position is available due to fixed block constraints. Switch to Raw .nom mode to change layout.";
        }
    }
}

/**
 * Synchronizes the Raw `.nom` textarea read-only attributes and toolbar hint for Display or Edit mode.
 * @param {Record<string, any>} viewport Viewport DOM references.
 * @param {boolean} editMode Whether Edit mode is active.
 * @param {boolean} [rawLocked] Whether Raw mode is locked due to an active Layer 1 `.nom` syntax error.
 * @param {number} [layer2DiagnosticCount] Non-blocking Layer 2 validation/ruleset diagnostic count.
 */
function syncRawPaneMode(viewport, editMode, rawLocked = false, layer2DiagnosticCount = 0) {
    const readOnly = !editMode;
    viewport.rawNomEditor.readOnly = readOnly;
    if (readOnly) {
        viewport.rawNomEditor.setAttribute("readonly", "");
    } else {
        viewport.rawNomEditor.removeAttribute("readonly");
    }
    viewport.rawNomEditor.setAttribute("aria-readonly", String(readOnly));
    viewport.rawNomEditor.setAttribute(
        "aria-label",
        readOnly ? "Read-only raw .nom source" : "Raw .nom source"
    );
    viewport.rawNomEditor.classList.toggle("raw-nom-editor-readonly", readOnly);
    viewport.rawEditorFrame?.classList?.toggle("raw-editor-frame-readonly", readOnly);
    if (viewport.rawEditActions) {
        viewport.rawEditActions.hidden = readOnly;
    }
    if (viewport.rawReadOnlyBadge) {
        viewport.rawReadOnlyBadge.hidden = !readOnly;
    }
    if (viewport.rawAutoFormatIndicator) {
        viewport.rawAutoFormatIndicator.hidden = readOnly;
    }
    if (viewport.rawNote) {
        if (rawLocked) {
            viewport.rawNote.textContent = readOnly
                ? "Invalid .nom syntax. Raw mode is locked until errors are fixed. Switch to Edit mode to repair."
                : "Invalid .nom syntax. Fix errors or press Save (Ctrl+S) to persist raw text.";
        } else if (layer2DiagnosticCount > 0) {
            viewport.rawNote.textContent = readOnly
                ? `Valid NOM Base syntax with ${layer2DiagnosticCount} schema diagnostic(s). Switch to Edit mode to update.`
                : `Valid NOM Base syntax with ${layer2DiagnosticCount} schema diagnostic(s). Press Save (Ctrl+S) to write changes.`;
        } else {
            viewport.rawNote.textContent = readOnly
                ? "Read-only .nom source. Switch to Edit mode to make changes."
                : "Valid .nom source. Press Save (Ctrl+S) to format and write changes.";
        }
    }
}
