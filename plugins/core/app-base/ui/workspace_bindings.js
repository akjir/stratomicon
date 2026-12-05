// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * DOM event listener wiring for the Files explorer, Search panel, and central Workspace viewport.
 */

import { RAW_EDITOR_LINE_HEIGHT_PX, syncRawEditorScroll } from "./raw_editor.js";
import {
    applyRawCloseBraceEdit,
    applyRawEnterEdit,
    applyRawTabEdit,
} from "./raw_editor_editing.js";
import { syncAutoSizeTextareas } from "./views.js";
import { computeCursorLineColumn, focusAndPlaceCaret } from "./workspace_helpers.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_model.js").AppBaseRuntime} AppBaseRuntime
 */

const SEARCH_DEBOUNCE_MS = 160;

/**
 * Attaches an event listener and appends its matching cleanup callback to `bucket`.
 * @param {EventTarget | StratomiconGlobalObject | null | undefined} target Target object supporting `addEventListener`.
 * @param {string} eventName DOM event name.
 * @param {(event: any) => void} handler Event handler function.
 * @param {Array<() => void>} bucket Disposer array that records removal.
 * @param {boolean} [useCapture] Optional capture phase flag.
 */
export function addListener(target, eventName, handler, bucket, useCapture = false) {
    if (target === null || target === undefined || typeof target.addEventListener !== "function") {
        return;
    }
    target.addEventListener(eventName, handler, useCapture);
    bucket.push(() => target.removeEventListener(eventName, handler, useCapture));
}

/**
 * Wires event listeners inside the left-panel Files explorer pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket.
 */
export function bindFilesPaneListeners(runtime, controllers, disposers) {
    const filesElements = runtime.elements.files;
    addListener(
        filesElements.explorerNewEmptyFileButton,
        "click",
        () => void controllers.explorer.createEmptyFileInFolder(""),
        disposers
    );
    addListener(
        filesElements.explorerNewFolderButton,
        "click",
        () => {
            if (!filesElements.createFolderDrawer.hidden) {
                filesElements.createFolderDrawer.hidden = true;
                filesElements.explorerNewFolderButton.setAttribute("aria-expanded", "false");
            } else {
                controllers.explorer.openFolderDrawer("");
            }
        },
        disposers
    );
    addListener(
        filesElements.cancelFolderButton,
        "click",
        () => {
            filesElements.createFolderDrawer.hidden = true;
            filesElements.explorerNewFolderButton.setAttribute("aria-expanded", "false");
        },
        disposers
    );
    addListener(
        filesElements.createFolderInput,
        "keydown",
        (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                filesElements.createFolderDrawer.hidden = true;
                filesElements.explorerNewFolderButton.setAttribute("aria-expanded", "false");
            }
        },
        disposers
    );
    addListener(
        filesElements.createFolderForm,
        "submit",
        (event) => {
            event.preventDefault();
            void controllers.explorer.createFolderPath(filesElements.createFolderInput.value);
        },
        disposers
    );
    addListener(
        filesElements.explorerNewTemplateButton,
        "click",
        () => controllers.explorer.openCreateDrawer("__new_template__"),
        disposers
    );
    addListener(
        filesElements.toggleCollapseFoldersButton,
        "click",
        () => controllers.explorer.toggleCollapseAllFolders(),
        disposers
    );
    addListener(
        filesElements.toggleCreateDrawerButton,
        "click",
        () => {
            if (!filesElements.createDocDrawer.hidden) {
                filesElements.createDocDrawer.hidden = true;
                filesElements.toggleCreateDrawerButton.setAttribute("aria-expanded", "false");
            } else {
                controllers.explorer.openCreateDrawer("");
            }
        },
        disposers
    );
    addListener(
        filesElements.cancelCreateButton,
        "click",
        () => {
            filesElements.createDocDrawer.hidden = true;
            filesElements.toggleCreateDrawerButton.setAttribute("aria-expanded", "false");
        },
        disposers
    );
    addListener(
        filesElements.createDocForm,
        "submit",
        (event) => void controllers.explorer.handleCreateDocumentSubmit(event),
        disposers
    );
}

/**
 * Wires debounced search input and document-kind filter toggle listeners in the Search panel.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket.
 */
export function bindSearchPaneListeners(runtime, controllers, disposers) {
    const searchElements = runtime.elements.search;
    addListener(
        searchElements.searchInput,
        "input",
        () => {
            if (runtime.state.searchTimerId !== null) {
                clearTimeout(runtime.state.searchTimerId);
            }
            runtime.state.searchTimerId = setTimeout(() => {
                runtime.state.searchTimerId = null;
                void controllers.explorer.applySearchAndFilter();
            }, SEARCH_DEBOUNCE_MS);
        },
        disposers
    );
    for (const button of searchElements.filterButtons) {
        addListener(
            button,
            "click",
            () => updateSearchFilterSelection(runtime, controllers, button),
            disposers
        );
    }
}

/**
 * Wires viewport header controls, external-change banner actions, block adders, and raw editor events.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} viewportDisposers Disposer bucket cleared on viewport unmount.
 */
export function bindViewportListeners(runtime, controllers, viewportDisposers) {
    bindViewportHeaderListeners(runtime, controllers, viewportDisposers);
    bindViewportBodyListeners(runtime, controllers, viewportDisposers);
}

/**
 * Observes `#display-blocks` width changes so open auto-sizing block textareas re-measure
 * cleanly when window resizing or side-panel adjustments alter line wrapping.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {Array<() => void>} viewportDisposers Disposer bucket cleared on viewport unmount.
 */
function bindAutoSizeResizeSync(runtime, viewportDisposers) {
    const { elements, globalObject } = runtime;
    const blocksContainer = elements.viewport?.displayBlocks ?? null;
    if (blocksContainer === null) {
        return;
    }
    const syncTextareas = () => {
        if (runtime.disposed || elements.viewport === null) {
            return;
        }
        syncAutoSizeTextareas(blocksContainer);
    };

    const ResizeObserverConstructor =
        typeof globalObject?.ResizeObserver === "function" ? globalObject.ResizeObserver : null;
    if (ResizeObserverConstructor !== null) {
        let lastObservedWidth = -1;
        const observer = new ResizeObserverConstructor((entries) => {
            const nextWidth = extractObservedWidth(entries);
            if (nextWidth <= 0) {
                lastObservedWidth = 0;
                return;
            }
            if (nextWidth === lastObservedWidth) {
                return;
            }
            lastObservedWidth = nextWidth;
            syncTextareas();
        });
        observer.observe(blocksContainer);
        viewportDisposers.push(() => observer.disconnect());
        return;
    }

    addListener(globalObject, "resize", syncTextareas, viewportDisposers);
}

/**
 * Wires block-addition buttons and Raw `.nom` editor listeners inside the viewport body.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} viewportDisposers Disposer bucket cleared on viewport unmount.
 */
function bindViewportBodyListeners(runtime, controllers, viewportDisposers) {
    const { elements } = runtime;
    const viewport = elements.viewport;
    bindAutoSizeResizeSync(runtime, viewportDisposers);
    for (const addButton of viewport.displayAddBlockButtons) {
        addListener(
            addButton,
            "click",
            () => {
                const blockType = addButton.dataset.displayAddBlock ?? "text";
                void controllers.inline.handleDisplayAddBlock(blockType);
            },
            viewportDisposers
        );
    }
    bindRawEditorListeners(runtime, controllers, viewportDisposers);
}

/**
 * Wires manual Raw `.nom` toolbar actions, live validation input, keyboard editing, and scroll sync.
 * Raw `.nom` Edit mode never auto-saves on debounce or blur; persistence runs only on Save.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} viewportDisposers Disposer bucket cleared on viewport unmount.
 */
function bindRawEditorListeners(runtime, controllers, viewportDisposers) {
    const { elements, shell, state } = runtime;
    const viewport = elements.viewport;
    const refreshMetrics = () => controllers.save.refreshRawMetrics();

    addListener(
        viewport.rawSaveButton,
        "click",
        () => void controllers.save.saveRawDocument({ fromAutoSave: false }),
        viewportDisposers
    );
    addListener(
        viewport.rawFormatButton,
        "click",
        () => {
            controllers.save.formatRawBuffer();
        },
        viewportDisposers
    );
    addListener(
        viewport.rawRevertButton,
        "click",
        () => {
            controllers.save.revertRawDocument();
        },
        viewportDisposers
    );
    addListener(
        viewport.rawErrorJumpButton,
        "click",
        () => {
            controllers.save.jumpToRawError();
        },
        viewportDisposers
    );
    addListener(
        viewport.rawIndentButton,
        "click",
        () => {
            if (typeof shell.openSettings === "function") {
                shell.openSettings("editor");
            }
        },
        viewportDisposers
    );
    addListener(
        viewport.rawNomEditor,
        "input",
        () => {
            if (!state.editMode) {
                if (state.activeDetail !== null || state.activeInvalidNom !== null) {
                    viewport.rawNomEditor.value = state.lastSavedRawSource;
                }
                return;
            }
            controllers.save.refreshRawMetrics();
            controllers.save.syncRawEditorVisuals();
            controllers.save.scheduleRawValidation();
        },
        viewportDisposers
    );
    addListener(
        viewport.rawNomEditor,
        "keydown",
        (event) => handleRawEditorKeydown(runtime, controllers, event),
        viewportDisposers
    );
    addListener(
        viewport.rawNomEditor,
        "scroll",
        () => syncRawEditorScroll(viewport),
        viewportDisposers
    );
    addListener(viewport.rawNomEditor, "keyup", refreshMetrics, viewportDisposers);
    addListener(viewport.rawNomEditor, "click", refreshMetrics, viewportDisposers);
    addListener(viewport.rawNomEditor, "select", refreshMetrics, viewportDisposers);
}

/**
 * Applies a programmatic Raw `.nom` keyboard edit while preserving scroll stability and refreshing diagnostics.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {import("./raw_editor_editing.js").RawTextEditResult} edit Computed text and selection update.
 * @param {boolean} keepCaretVisible Whether to scroll the caret line into view when outside viewport bounds.
 */
function applyRawKeyboardEdit(runtime, controllers, edit, keepCaretVisible) {
    const viewport = runtime.elements.viewport;
    if (!viewport || !edit) {
        return;
    }
    const textarea = viewport.rawNomEditor;
    const previousScrollTop = Number.isFinite(textarea.scrollTop) ? textarea.scrollTop : 0;
    const previousScrollLeft = Number.isFinite(textarea.scrollLeft) ? textarea.scrollLeft : 0;
    if (edit.changed && textarea.value !== edit.nextText) {
        textarea.value = edit.nextText;
    }
    if (typeof textarea.setSelectionRange === "function") {
        textarea.setSelectionRange(edit.selectionStart, edit.selectionEnd);
    }
    textarea.scrollTop = previousScrollTop;
    textarea.scrollLeft = previousScrollLeft;
    if (keepCaretVisible) {
        ensureRawCaretVisible(viewport, edit.nextText, edit.selectionStart);
    }
    controllers.save.refreshRawMetrics();
    controllers.save.syncRawEditorVisuals();
    controllers.save.scheduleRawValidation();
}

/**
 * Scrolls the Raw `.nom` textarea vertically only when the updated caret line moves outside view bounds.
 * @param {Record<string, any>} viewport Viewport DOM references.
 * @param {string} text Updated raw `.nom` source text.
 * @param {number} caretOffset Updated caret offset.
 */
function ensureRawCaretVisible(viewport, text, caretOffset) {
    const textarea = viewport.rawNomEditor;
    const viewportHeight = Number.isFinite(textarea.clientHeight) ? textarea.clientHeight : 0;
    if (viewportHeight <= 0) {
        return;
    }
    const caretLine = computeCursorLineColumn(text, caretOffset).line;
    const lineTopPx = (caretLine - 1) * RAW_EDITOR_LINE_HEIGHT_PX;
    const lineBottomPx = lineTopPx + RAW_EDITOR_LINE_HEIGHT_PX;
    const currentTop = Number.isFinite(textarea.scrollTop) ? textarea.scrollTop : 0;
    if (lineTopPx < currentTop) {
        textarea.scrollTop = lineTopPx;
    } else if (lineBottomPx > currentTop + viewportHeight) {
        textarea.scrollTop = Math.max(
            0,
            lineBottomPx - viewportHeight + RAW_EDITOR_LINE_HEIGHT_PX
        );
    }
    syncRawEditorScroll(viewport);
}

/**
 * Handles `Tab`, `Shift+Tab`, smart `Enter`, closing-brace outdent, and `Shift+Alt+F` inside `#raw-nom-editor`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {KeyboardEvent} event Keydown event fired on `#raw-nom-editor`.
 */
function handleRawEditorKeydown(runtime, controllers, event) {
    const { elements, state } = runtime;
    const viewport = elements.viewport;
    if (
        !viewport ||
        !state.editMode ||
        !state.rawMode ||
        viewport.rawNomEditor.readOnly ||
        event.isComposing
    ) {
        return;
    }
    const textarea = viewport.rawNomEditor;
    const currentText = textarea.value ?? "";
    const selectionStart = Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : 0;
    const selectionEnd = Number.isFinite(textarea.selectionEnd)
        ? textarea.selectionEnd
        : selectionStart;
    const key = String(event.key ?? "");

    if (
        key.toLowerCase() === "f" &&
        event.shiftKey &&
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey
    ) {
        event.preventDefault();
        controllers.save.formatRawBuffer();
        return;
    }
    if (key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        const edit = applyRawTabEdit(
            currentText,
            selectionStart,
            selectionEnd,
            state.editorConfig.tabWidth,
            Boolean(event.shiftKey)
        );
        if (edit.changed) {
            applyRawKeyboardEdit(runtime, controllers, edit, false);
        }
        return;
    }
    if (key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        const edit = applyRawEnterEdit(
            currentText,
            selectionStart,
            selectionEnd,
            state.editorConfig.tabWidth,
            state.editorConfig.autoIndent
        );
        if (edit !== null) {
            event.preventDefault();
            applyRawKeyboardEdit(runtime, controllers, edit, true);
        }
        return;
    }
    if (key === "}" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const edit = applyRawCloseBraceEdit(
            currentText,
            selectionStart,
            selectionEnd,
            state.editorConfig.tabWidth,
            state.editorConfig.autoIndent
        );
        if (edit !== null) {
            event.preventDefault();
            applyRawKeyboardEdit(runtime, controllers, edit, false);
        }
    }
}

/**
 * Wires empty-tab actions, navigation history, move/delete controls, mode buttons, and conflict actions.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} viewportDisposers Disposer bucket cleared on viewport unmount.
 */
function bindViewportHeaderListeners(runtime, controllers, viewportDisposers) {
    const { elements, state } = runtime;
    const viewport = elements.viewport;
    addListener(
        viewport.newTabNoteButton,
        "click",
        () => controllers.explorer.openCreateDrawer(""),
        viewportDisposers
    );
    addListener(
        viewport.newTabTemplateButton,
        "click",
        () => controllers.explorer.openCreateDrawer("__new_template__"),
        viewportDisposers
    );
    addListener(
        viewport.newTabSwitcherButton,
        "click",
        () => controllers.explorer.openQuickSwitcher(),
        viewportDisposers
    );
    addListener(
        viewport.historyBackButton,
        "click",
        () => void controllers.navigation.handleNavigateHistory(-1),
        viewportDisposers
    );
    addListener(
        viewport.historyForwardButton,
        "click",
        () => void controllers.navigation.handleNavigateHistory(1),
        viewportDisposers
    );
    addListener(
        viewport.docIdBadge,
        "click",
        () => {
            if (state.activeDetail !== null) {
                void controllers.explorer.copyInterlinkToken(`[[${state.activeDetail.document.id}]]`);
            }
        },
        viewportDisposers
    );
    addListener(
        viewport.docPathButton,
        "click",
        () => {
            if (state.activeDetail === null || !state.editMode || !elements.viewport) {
                return;
            }
            const nextHidden = !elements.viewport.moveFileForm.hidden;
            elements.viewport.moveFileForm.hidden = nextHidden;
            if (!nextHidden) {
                elements.viewport.movePathInput.value = state.activeDetail.relativePath;
                focusAndPlaceCaret(elements.viewport.movePathInput);
            }
        },
        viewportDisposers
    );
    addListener(
        viewport.cancelMoveButton,
        "click",
        () => {
            if (elements.viewport) {
                elements.viewport.moveFileForm.hidden = true;
            }
        },
        viewportDisposers
    );
    addListener(
        viewport.externalChangeReloadButton,
        "click",
        () => {
            if (state.activeDetail !== null || state.activeInvalidNom !== null) {
                void controllers.reactive.reloadActiveDocumentFromDisk({ force: true });
            } else if (state.activeVaultFile !== null) {
                void controllers.reactive.reloadActiveVaultFileFromDisk({ force: true });
            }
        },
        viewportDisposers
    );
    addListener(
        viewport.externalChangeKeepButton,
        "click",
        () => controllers.reactive.hideExternalChangeBanner(),
        viewportDisposers
    );
    addListener(
        viewport.moveFileForm,
        "submit",
        (event) => void controllers.explorer.handleMoveDocumentSubmit(event),
        viewportDisposers
    );
    addListener(
        viewport.modeToggleButton,
        "click",
        () => void controllers.navigation.toggleEditMode(),
        viewportDisposers
    );
    addListener(
        viewport.modeRawButton,
        "click",
        () => void controllers.navigation.toggleRawMode(),
        viewportDisposers
    );
    addListener(
        viewport.deleteDocButton,
        "click",
        () => {
            if (state.activeDetail === null || !elements.viewport) {
                return;
            }
            elements.viewport.deleteDocButton.hidden = true;
            elements.viewport.deleteConfirmGroup.hidden = false;
        },
        viewportDisposers
    );
    addListener(
        viewport.cancelDeleteButton,
        "click",
        () => {
            if (!elements.viewport) {
                return;
            }
            elements.viewport.deleteConfirmGroup.hidden = true;
            elements.viewport.deleteDocButton.hidden = false;
        },
        viewportDisposers
    );
    addListener(
        viewport.confirmDeleteButton,
        "click",
        () => {
            if (state.activeDetail !== null) {
                void controllers.navigation.deleteDocumentById(state.activeDetail.document.id);
            }
        },
        viewportDisposers
    );
}

/**
 * Extracts the latest rounded content width from a `ResizeObserver` entry batch.
 * @param {Array<ResizeObserverEntry>} entries Resize observer entry batch.
 * @returns {number}
 */
function extractObservedWidth(entries) {
    let latestWidth = -1;
    for (const entry of entries ?? []) {
        const width = entry?.contentRect?.width;
        if (Number.isFinite(width)) {
            latestWidth = Math.round(width);
        }
    }
    return latestWidth;
}

/**
 * Updates Search panel document-kind filter state, button pressed attributes, and results list.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {HTMLButtonElement} selectedButton Clicked filter button.
 */
function updateSearchFilterSelection(runtime, controllers, selectedButton) {
    runtime.state.filterKind = selectedButton.dataset.filterKind ?? "all";
    for (const candidate of runtime.elements.search.filterButtons) {
        candidate.setAttribute("aria-pressed", String(candidate === selectedButton));
    }
    void controllers.explorer.applySearchAndFilter();
}
