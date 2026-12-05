// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Viewport rendering for `.nom` Display/Raw views, document header chrome, and non-`.nom` vault file panes.
 */

import { renderDisplayWorkspace } from "./display_view.js";
import { isRawModeLocked } from "./raw_editor.js";
import {
    focusAndPlaceCaret,
    syncWorkspaceScrollFill,
    updateModeButtons,
} from "./workspace_helpers.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_model.js").AppBaseDisplayCallbacks} AppBaseDisplayCallbacks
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
        disposeActivePluginHost: () => disposeActivePluginHost(runtime),
        renderActiveVaultFilePane: () => renderActiveVaultFilePane(runtime, controllers),
        renderActiveWorkspace: (optionsObject = {}) =>
            renderActiveWorkspace(runtime, controllers, optionsObject),
        syncDocumentChrome: (syncRawText) => syncDocumentChrome(runtime, controllers, syncRawText),
    };
}

/**
 * Builds the callback bag passed to `renderDisplayWorkspace`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {DocumentDetail} detail Active document detail record.
 * @returns {AppBaseDisplayCallbacks}
 */
function buildDisplayWorkspaceCallbacks(runtime, controllers, detail) {
    const { autocomplete, elements, state } = runtime;
    return {
        onApplyFormat: (inputElement, formatKind) => {
            autocomplete.applyFormatToField(inputElement, formatKind);
        },
        onCancelInline: () => {
            controllers.inline.cancelInlineEdit();
        },
        onCommitInline: () => {
            void controllers.inline.commitInlineEdit();
        },
        onCommitInlineTags: (rawTags, fromBlur = false) => {
            void controllers.inline.commitInlineTags(rawTags, fromBlur);
        },
        onCopyDeepLink: (blockId) => {
            void controllers.explorer.copyInterlinkToken(`[[${detail.document.id}#${blockId}]]`);
        },
        onDirtyChange: () => {
            controllers.save.scheduleAutoSave();
        },
        onDraftTitleChange: (nextValue) => {
            state.draftTitle = nextValue;
        },
        onInlineFocusOut: (editorRoot, event, commitAction) => {
            controllers.inline.handleInlineFocusOut(editorRoot, event, commitAction);
        },
        onNavigateLink: (targetId, blockId) => {
            controllers.navigation.handleNavigateLink(targetId, blockId);
        },
        onQuickDuplicateBlock: (blockIndex) => {
            void controllers.inline.handleQuickDuplicateBlock(blockIndex);
        },
        onQuickMoveBlock: (blockIndex, delta) => {
            void controllers.inline.handleQuickMoveBlock(blockIndex, delta);
        },
        onQuickRemoveBlock: (blockIndex) => {
            void controllers.inline.handleQuickRemoveBlock(blockIndex);
        },
        onQuickRemoveTag: (tagToRemove) => {
            void controllers.inline.handleQuickRemoveTag(tagToRemove);
        },
        onRerender: (nextFocusHint = null) => {
            if (state.inlineTarget?.kind === "block") {
                state.inlineTarget = {
                    ...state.inlineTarget,
                    focusHint: nextFocusHint,
                };
            }
            renderActiveWorkspace(runtime, controllers, { focusInlineTarget: true });
        },
        onStartBlockDrag: (event, cardElement, sourceIndex) => {
            runtime.blockDragController?.beginDrag(event, {
                blockIndex: sourceIndex,
                cardElement,
                containerElement: elements.viewport.displayBlocks,
                onReorder: (fromIndex, toIndex) => {
                    void controllers.inline.handleQuickMoveBlock(fromIndex, toIndex - fromIndex);
                },
            });
        },
        onStartInlineBlock: (blockId, focusHint) => {
            void controllers.inline.startInlineEdit({ blockId, focusHint, kind: "block" });
        },
        onStartInlineTags: () => {
            void controllers.inline.startInlineEdit({ kind: "tags" });
        },
        onStartInlineTitle: () => {
            void controllers.inline.startInlineEdit({ kind: "title" });
        },
        onToggleChecklist: (blockIndex, itemIndex) => {
            void controllers.inline.handleToggleChecklist(blockIndex, itemIndex);
        },
        registerInlineField: (inputElement, onValueChange) => {
            autocomplete.registerField(inputElement, onValueChange);
        },
    };
}

/**
 * Disposes any mounted third-party or core file-handler plugin view host.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function disposeActivePluginHost(runtime) {
    if (runtime.state.activePluginHost !== null) {
        runtime.state.activePluginHost.dispose();
        runtime.state.activePluginHost = null;
    }
}

/**
 * Mounts the appropriate renderer (`raw_text`, `binary_unsupported`, or `plugin_handled`) for `activeFile`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {OpenedVaultFile & { alwaysOpenExternally?: boolean }} activeFile Active non-`.nom` vault file descriptor.
 */
function mountActiveVaultFileRenderer(runtime, controllers, activeFile) {
    const { elements, shell, state, transport } = runtime;
    const viewport = elements.viewport;
    if (activeFile.kind === "raw_text") {
        state.rawTextEditor = shell.fileViews.renderRawTextFileView(
            viewport.rawTextFilePane,
            activeFile,
            {
                onBlur: () => {
                    if (state.rawTextEditor?.isDirty()) {
                        void controllers.save.saveActiveRawTextFile({ fromAutoSave: true });
                    }
                },
                onInput: () => {
                    controllers.save.scheduleAutoSave();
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
                    checkboxElement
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
        void shell.fileViews
            .mountPluginHostView(viewport.pluginHostPane, activeFile, {
                importModule: runtime.importPluginModule,
                onOpenExternally: (filePath) => {
                    void controllers.navigation.openExternalVaultFile(filePath);
                },
                transport,
            })
            .then((hostHandle) => {
                if (state.activeVaultFile !== activeFile) {
                    hostHandle.dispose();
                    return;
                }
                state.activePluginHost = hostHandle;
            });
    }
}

/**
 * Renders the non-`.nom` vault file pane (raw text, binary fallback, or plugin host) in the viewport.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function renderActiveVaultFilePane(runtime, controllers) {
    const { elements, state } = runtime;
    const activeFile = state.activeVaultFile;
    disposeActivePluginHost(runtime);
    state.rawTextEditor = null;

    const viewport = elements.viewport;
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
    viewport.moveFileForm.hidden = true;

    viewport.rawTextFilePane.hidden = activeFile.kind !== "raw_text";
    viewport.binaryFallbackPane.hidden = activeFile.kind !== "binary_unsupported";
    viewport.pluginHostPane.hidden = activeFile.kind !== "plugin_handled";

    mountActiveVaultFileRenderer(runtime, controllers, activeFile);
    controllers.explorer.syncRightPanelViews();
    controllers.explorer.renderFileTree();
    controllers.navigation.pushTabsToShell();
    controllers.navigation.refreshHistoryButtons();
}

/**
 * Renders the active `.nom` workspace pane, right-panel views, explorer selection, and tab chrome.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ focusInlineTarget?: boolean, scrollToError?: boolean, syncRawText?: boolean }} optionsObject Render options.
 */
function renderActiveWorkspace(runtime, controllers, optionsObject = {}) {
    const { elements, state } = runtime;
    runtime.blockDragController?.cancel();
    const viewport = elements.viewport;
    if (!viewport) {
        controllers.explorer.syncRightPanelViews();
        controllers.explorer.renderFileTree();
        return;
    }
    const syncRawText = optionsObject.syncRawText ?? false;
    syncDocumentChrome(runtime, controllers, syncRawText);

    const detail = state.activeDetail;
    const invalidNom = state.activeInvalidNom;
    if (detail === null && invalidNom === null) {
        controllers.explorer.syncRightPanelViews();
        controllers.explorer.renderFileTree();
        return;
    }

    const rawLocked = isRawModeLocked(state, controllers.save.isRawDirty());
    if (rawLocked && !state.rawMode) {
        state.rawMode = true;
    }

    viewport.displayPane.hidden = state.rawMode;
    viewport.rawPane.hidden = !state.rawMode;
    viewport.displayPane.classList.toggle("display-pane-readonly", !state.editMode);
    viewport.displayPane.dataset.mode = state.editMode ? "edit" : "display";
    viewport.rawPane.dataset.mode = state.editMode ? "edit" : "display";
    viewport.addBlockBar.hidden = !state.editMode || detail === null;
    syncRawPaneMode(viewport, state.editMode, rawLocked);
    updateModeButtons(viewport, state.editMode, state.rawMode, rawLocked);
    if (state.rawMode) {
        controllers.save.syncRawEditorVisuals({
            scrollToError: Boolean(optionsObject.scrollToError),
        });
    }

    let focusTarget = null;
    if (!state.rawMode && detail !== null && state.draftDocument !== null) {
        const templates = state.allDocuments.filter((summary) => summary.kind === "template");
        focusTarget = renderDisplayWorkspace(
            {
                blocksContainer: viewport.displayBlocks,
                tagsContainer: viewport.displayTagsSlot,
                titleContainer: viewport.displayTitleSlot,
            },
            detail,
            state.draftDocument,
            {
                draftTitle: state.draftTitle,
                editingTarget: state.editMode ? state.inlineTarget : null,
                globalObject: runtime.globalObject,
                highlightedBlockId: state.highlightedBlockId,
                readOnly: !state.editMode,
                templates,
            },
            state.documentLookup,
            buildDisplayWorkspaceCallbacks(runtime, controllers, detail)
        );
    }

    controllers.explorer.syncRightPanelViews();
    controllers.explorer.renderFileTree();
    if (optionsObject.focusInlineTarget && focusTarget !== null) {
        focusAndPlaceCaret(focusTarget);
    }
    controllers.navigation.pushTabsToShell();
}

/**
 * Synchronizes viewport header metadata, empty-state visibility, and optional raw `.nom` text buffer.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {boolean} syncRawText Whether to overwrite the Raw `.nom` textarea with persisted source.
 */
function syncDocumentChrome(runtime, controllers, syncRawText) {
    const { elements, state } = runtime;
    const viewport = elements.viewport;
    if (!viewport) {
        return;
    }
    const detail = state.activeDetail;
    const invalidNom = state.activeInvalidNom;
    const hasDocument = detail !== null || invalidNom !== null;
    const rawLocked = hasDocument && isRawModeLocked(state, controllers.save.isRawDirty());
    if (rawLocked && !state.rawMode) {
        state.rawMode = true;
    }

    viewport.vaultFilePane.hidden = true;
    viewport.viewHeaderEmptyTitle.textContent = "New tab";
    viewport.emptyState.hidden = hasDocument;
    viewport.workspaceBody.hidden = !hasDocument;
    syncWorkspaceScrollFill(viewport, hasDocument && state.rawMode);
    viewport.viewHeaderEmptyTitle.hidden = hasDocument;
    viewport.viewHeaderDocMeta.hidden = !hasDocument;
    viewport.viewHeaderActions.hidden = !hasDocument;
    controllers.navigation.refreshHistoryButtons();

    if (!hasDocument) {
        viewport.moveFileForm.hidden = true;
        controllers.navigation.pushTabsToShell();
        return;
    }

    if (detail !== null) {
        const effectiveKind = state.draftDocument?.kind ?? detail.document.kind;
        viewport.docIdBadge.hidden = false;
        viewport.docIdBadge.textContent = detail.document.id;
        viewport.docKindBadge.textContent = effectiveKind === "template" ? "Template" : "Note";
        viewport.docKindBadge.className =
            effectiveKind === "template" ? "pill pill-template" : "pill";
        viewport.docPathButton.textContent = detail.relativePath;
        viewport.docPathButton.disabled = !state.editMode;
        viewport.docPathButton.classList.toggle("path-chip-readonly", !state.editMode);
        viewport.docPathButton.title = state.editMode
            ? "Move or rename .nom file"
            : detail.relativePath;
        viewport.movePathInput.value = detail.relativePath;
        viewport.workspaceActions.hidden = false;
        if (!state.editMode) {
            viewport.moveFileForm.hidden = true;
        }
        if (syncRawText) {
            viewport.rawNomEditor.value = detail.rawNom;
            state.lastSavedRawSource = detail.rawNom;
            state.activeNomDiagnostic = null;
            controllers.save.clearRawError();
            controllers.save.refreshRawMetrics();
            controllers.save.syncRawEditorVisuals();
        }
    } else if (invalidNom !== null) {
        viewport.docIdBadge.hidden = true;
        viewport.docKindBadge.textContent = "Invalid .nom";
        viewport.docKindBadge.className = "pill pill-error";
        viewport.docPathButton.textContent = invalidNom.relativePath;
        viewport.docPathButton.disabled = true;
        viewport.docPathButton.classList.add("path-chip-readonly");
        viewport.docPathButton.title = invalidNom.relativePath;
        viewport.moveFileForm.hidden = true;
        viewport.workspaceActions.hidden = true;
        if (syncRawText) {
            viewport.rawNomEditor.value = invalidNom.rawNom;
            state.lastSavedRawSource = invalidNom.rawNom;
            state.activeNomDiagnostic = invalidNom.diagnostic;
            controllers.save.refreshRawMetrics();
            controllers.save.syncRawEditorVisuals();
        }
    }

    const updatedLocked = isRawModeLocked(state, controllers.save.isRawDirty());
    syncRawPaneMode(viewport, state.editMode, updatedLocked);
    updateModeButtons(viewport, state.editMode, state.rawMode, updatedLocked);
    controllers.navigation.pushTabsToShell();
}

/**
 * Synchronizes the Raw `.nom` textarea read-only attributes and toolbar hint for Display or Edit mode.
 * @param {Record<string, any>} viewport Viewport DOM references.
 * @param {boolean} editMode Whether Edit mode is active.
 * @param {boolean} [rawLocked] Whether Raw mode is locked due to an active `.nom` error.
 */
function syncRawPaneMode(viewport, editMode, rawLocked = false) {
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
        } else {
            viewport.rawNote.textContent = readOnly
                ? "Read-only .nom source. Switch to Edit mode to make changes."
                : "Valid .nom source. Press Save (Ctrl+S) to format and write changes.";
        }
    }
}
