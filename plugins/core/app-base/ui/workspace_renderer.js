// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-pane viewport rendering for `.nom` Display/Raw views, document header chrome, and vault file panes.
 */

import { renderDisplayWorkspace } from "./display_view.js";
import { isRawModeLocked } from "./raw_editor.js";
import {
    focusAndPlaceCaret,
    syncWorkspaceScrollFill,
    updateModeButtons,
} from "./workspace_helpers.js";
import { syncPaneHeaderSplitButtons } from "./workspace_pane_state.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_model.js").AppBaseDisplayCallbacks} AppBaseDisplayCallbacks
 * @typedef {import("./workspace_model.js").AppBasePaneRuntime} AppBasePaneRuntime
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
        disposeActivePluginHost: (paneId) => disposeActivePluginHost(runtime, paneId),
        renderActiveVaultFilePane: (paneId) => renderActiveVaultFilePane(runtime, controllers, paneId),
        renderActiveWorkspace: (paneId, optionsObject = {}) =>
            renderActiveWorkspace(runtime, controllers, paneId, optionsObject),
        syncDocumentChrome: (paneId, syncRawText) =>
            syncDocumentChrome(runtime, controllers, paneId, syncRawText),
    };
}

/**
 * Builds the callback bag passed to `renderDisplayWorkspace` bound to `pane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {DocumentDetail} detail Active document detail record.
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
        onCommitInline: () => {
            void controllers.inline.commitInlineEdit(paneId);
        },
        onCommitInlineTags: (rawTags, fromBlur = false) => {
            void controllers.inline.commitInlineTags(rawTags, fromBlur, paneId);
        },
        onCopyDeepLink: (blockId) => {
            void controllers.explorer.copyInterlinkToken(`[[${detail.document.id}#${blockId}]]`);
        },
        onDirtyChange: () => {
            controllers.save.scheduleAutoSave(paneId);
        },
        onDraftTitleChange: (nextValue) => {
            pane.draftTitle = nextValue;
        },
        onInlineFocusOut: (editorRoot, event, commitAction) => {
            controllers.inline.handleInlineFocusOut(editorRoot, event, commitAction, paneId);
        },
        onNavigateLink: (targetId, blockId) => {
            controllers.navigation.handleNavigateLink(targetId, blockId, paneId);
        },
        onQuickDuplicateBlock: (blockIndex) => {
            void controllers.inline.handleQuickDuplicateBlock(blockIndex, paneId);
        },
        onQuickMoveBlock: (blockIndex, delta) => {
            void controllers.inline.handleQuickMoveBlock(blockIndex, delta, paneId);
        },
        onQuickRemoveBlock: (blockIndex) => {
            void controllers.inline.handleQuickRemoveBlock(blockIndex, paneId);
        },
        onQuickRemoveTag: (tagToRemove) => {
            void controllers.inline.handleQuickRemoveTag(tagToRemove, paneId);
        },
        onRerender: (nextFocusHint = null) => {
            if (pane.inlineTarget?.kind === "block") {
                pane.inlineTarget = {
                    ...pane.inlineTarget,
                    focusHint: nextFocusHint,
                };
            }
            renderActiveWorkspace(runtime, controllers, paneId, { focusInlineTarget: true });
        },
        onStartBlockDrag: (event, cardElement, sourceIndex) => {
            pane.blockDragController?.beginDrag(event, {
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
        onStartInlineBlock: (blockId, focusHint) => {
            void controllers.inline.startInlineEdit({ blockId, focusHint, kind: "block" }, paneId);
        },
        onStartInlineTags: () => {
            void controllers.inline.startInlineEdit({ kind: "tags" }, paneId);
        },
        onStartInlineTitle: () => {
            void controllers.inline.startInlineEdit({ kind: "title" }, paneId);
        },
        onToggleChecklist: (blockIndex, itemIndex) => {
            void controllers.inline.handleToggleChecklist(blockIndex, itemIndex, paneId);
        },
        registerInlineField: (inputElement, onValueChange) => {
            autocomplete.registerField(inputElement, onValueChange);
        },
    };
}

/**
 * Disposes any mounted third-party or core file-handler plugin view host for `paneId` (or both panes when `"all"`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId | "all"} [paneId] Target pane ID or `"all"`.
 */
function disposeActivePluginHost(runtime, paneId) {
    if (paneId === "all") {
        for (const pane of [runtime.panes.left, runtime.panes.right]) {
            if (pane.activePluginHost !== null) {
                pane.activePluginHost.dispose();
                pane.activePluginHost = null;
            }
        }
        return;
    }
    const pane = runtime.getPane(paneId);
    if (pane.activePluginHost !== null) {
        pane.activePluginHost.dispose();
        pane.activePluginHost = null;
    }
}

/**
 * Mounts the appropriate renderer (`raw_text`, `binary_unsupported`, or `plugin_handled`) for `activeFile` inside `pane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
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
                    controllers.save.scheduleAutoSave(paneId);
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
        void shell.fileViews
            .mountPluginHostView(viewport.pluginHostPane, activeFile, {
                importModule: runtime.importPluginModule,
                onOpenExternally: (filePath) => {
                    void controllers.navigation.openExternalVaultFile(filePath);
                },
                transport,
            })
            .then((hostHandle) => {
                if (runtime.disposed || pane.activeVaultFile !== activeFile || pane.viewport === null) {
                    hostHandle.dispose();
                    return;
                }
                pane.activePluginHost = hostHandle;
            });
    }
}

/**
 * Renders the non-`.nom` vault file pane (raw text, binary fallback, or plugin host) in `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
function renderActiveVaultFilePane(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    const activeFile = pane.activeVaultFile;
    disposeActivePluginHost(runtime, pane.paneId);
    pane.rawTextEditor = null;

    const viewport = pane.viewport;
    if (!viewport) {
        return;
    }
    syncPaneHeaderSplitButtons(runtime);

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

    mountActiveVaultFileRenderer(runtime, controllers, pane, activeFile);
    controllers.explorer.syncRightPanelViews();
    controllers.explorer.renderFileTree();
    controllers.navigation.pushTabsToShell();
    controllers.navigation.refreshHistoryButtons(pane.paneId);
}

/**
 * Renders the active `.nom` workspace pane, right-panel views, explorer selection, and tab chrome for `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @param {{ focusInlineTarget?: boolean, scrollToError?: boolean, syncRawText?: boolean }} [optionsObject] Render options.
 */
function renderActiveWorkspace(runtime, controllers, paneId, optionsObject = {}) {
    const pane = runtime.getPane(paneId);
    const { state } = runtime;
    pane.blockDragController?.cancel();
    const viewport = pane.viewport;
    if (!viewport) {
        controllers.explorer.syncRightPanelViews();
        controllers.explorer.renderFileTree();
        return;
    }
    const syncRawText = optionsObject.syncRawText ?? false;
    syncDocumentChrome(runtime, controllers, pane.paneId, syncRawText);

    const detail = pane.activeDetail;
    const invalidNom = pane.activeInvalidNom;
    if (detail === null && invalidNom === null) {
        controllers.explorer.syncRightPanelViews();
        controllers.explorer.renderFileTree();
        return;
    }

    const rawLocked = isRawModeLocked(pane, controllers.save.isRawDirty(pane.paneId));
    if (rawLocked && !pane.rawMode) {
        pane.rawMode = true;
    }

    viewport.displayPane.hidden = pane.rawMode;
    viewport.rawPane.hidden = !pane.rawMode;
    viewport.displayPane.classList.toggle("display-pane-readonly", !pane.editMode);
    viewport.displayPane.dataset.mode = pane.editMode ? "edit" : "display";
    viewport.rawPane.dataset.mode = pane.editMode ? "edit" : "display";
    viewport.addBlockBar.hidden = !pane.editMode || detail === null;
    syncRawPaneMode(viewport, pane.editMode, rawLocked);
    updateModeButtons(viewport, pane.editMode, pane.rawMode, rawLocked);
    if (pane.rawMode) {
        controllers.save.syncRawEditorVisuals(
            { scrollToError: Boolean(optionsObject.scrollToError) },
            pane.paneId
        );
    }

    let focusTarget = null;
    if (!pane.rawMode && detail !== null && pane.draftDocument !== null) {
        const templates = state.allDocuments.filter((summary) => summary.kind === "template");
        focusTarget = renderDisplayWorkspace(
            {
                blocksContainer: viewport.displayBlocks,
                tagsContainer: viewport.displayTagsSlot,
                titleContainer: viewport.displayTitleSlot,
            },
            detail,
            pane.draftDocument,
            {
                draftTitle: pane.draftTitle,
                editingTarget: pane.editMode ? pane.inlineTarget : null,
                globalObject: runtime.globalObject,
                highlightedBlockId: pane.highlightedBlockId,
                readOnly: !pane.editMode,
                templates,
            },
            state.documentLookup,
            buildDisplayWorkspaceCallbacks(runtime, controllers, pane, detail)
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
 * Synchronizes viewport header metadata, empty-state visibility, and optional raw `.nom` text buffer for `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @param {boolean} [syncRawText] Whether to overwrite the Raw `.nom` textarea with persisted source.
 */
function syncDocumentChrome(runtime, controllers, paneId, syncRawText = false) {
    const pane = runtime.getPane(paneId);
    const viewport = pane.viewport;
    if (!viewport) {
        return;
    }
    syncPaneHeaderSplitButtons(runtime);

    const detail = pane.activeDetail;
    const invalidNom = pane.activeInvalidNom;
    const hasDocument = detail !== null || invalidNom !== null;
    const rawLocked = hasDocument && isRawModeLocked(pane, controllers.save.isRawDirty(pane.paneId));
    if (rawLocked && !pane.rawMode) {
        pane.rawMode = true;
    }

    viewport.vaultFilePane.hidden = true;
    viewport.viewHeaderEmptyTitle.textContent = "New tab";
    viewport.emptyState.hidden = hasDocument;
    viewport.workspaceBody.hidden = !hasDocument;
    syncWorkspaceScrollFill(viewport, hasDocument && pane.rawMode);
    viewport.viewHeaderEmptyTitle.hidden = hasDocument;
    viewport.viewHeaderDocMeta.hidden = !hasDocument;
    viewport.viewHeaderActions.hidden = !hasDocument;
    controllers.navigation.refreshHistoryButtons(pane.paneId);

    if (!hasDocument) {
        viewport.moveFileForm.hidden = true;
        controllers.navigation.pushTabsToShell();
        return;
    }

    if (detail !== null) {
        const effectiveKind = pane.draftDocument?.kind ?? detail.document.kind;
        viewport.docIdBadge.hidden = false;
        viewport.docIdBadge.textContent = detail.document.id;
        viewport.docKindBadge.textContent = effectiveKind === "template" ? "Template" : "Note";
        viewport.docKindBadge.className =
            effectiveKind === "template" ? "pill pill-template" : "pill";
        viewport.docPathButton.textContent = detail.relativePath;
        viewport.docPathButton.disabled = !pane.editMode;
        viewport.docPathButton.classList.toggle("path-chip-readonly", !pane.editMode);
        viewport.docPathButton.title = pane.editMode
            ? "Move or rename .nom file"
            : detail.relativePath;
        viewport.movePathInput.value = detail.relativePath;
        viewport.workspaceActions.hidden = false;
        if (!pane.editMode) {
            viewport.moveFileForm.hidden = true;
        }
        if (syncRawText) {
            viewport.rawNomEditor.value = detail.rawNom;
            pane.lastSavedRawSource = detail.rawNom;
            pane.activeNomDiagnostic = null;
            controllers.save.clearRawError(pane.paneId);
            controllers.save.refreshRawMetrics(pane.paneId);
            controllers.save.syncRawEditorVisuals({}, pane.paneId);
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
            pane.lastSavedRawSource = invalidNom.rawNom;
            pane.activeNomDiagnostic = invalidNom.diagnostic;
            controllers.save.refreshRawMetrics(pane.paneId);
            controllers.save.syncRawEditorVisuals({}, pane.paneId);
        }
    }

    const updatedLocked = isRawModeLocked(pane, controllers.save.isRawDirty(pane.paneId));
    syncRawPaneMode(viewport, pane.editMode, updatedLocked);
    updateModeButtons(viewport, pane.editMode, pane.rawMode, updatedLocked);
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
