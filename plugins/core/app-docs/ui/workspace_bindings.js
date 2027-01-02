// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * DOM event listener wiring for per-window Files explorer, Search drawer, and Workspace viewport panes.
 */

import { cancelRuntimeTimer, scheduleRuntimeTimer } from "./app_docs_runtime.js";
import { reconcileDocumentDirtyFromPanes } from "./document_pane_sync.js";
import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import { RAW_EDITOR_LINE_HEIGHT_PX, syncRawEditorScroll } from "./raw_editor.js";
import {
    applyRawCloseBraceEdit,
    applyRawEnterEdit,
    applyRawTabEdit,
} from "./raw_editor_editing.js";
import {
    computeVisualLineHeightPx,
    computeVisualLineTopPx,
} from "./raw_editor_wrap.js";
import { syncAutoSizeTextareas } from "./views.js";
import { computeCursorLineColumn, focusAndPlaceCaret } from "./workspace_helpers.js";
import { getActiveWindowView } from "./workspace_model.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_model.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_model.js").AppBaseRuntime} AppBaseRuntime
 */

const SCROLL_STATE_DEBOUNCE_MS = 180;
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
 * Wires event listeners inside `pane`'s Left drawer Files explorer view.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Owning window runtime.
 * @param {Array<() => void>} disposers Drawer disposer bucket.
 */
export function bindFilesPaneListeners(controllers, pane, disposers) {
    const filesElements = pane.drawers.files;
    if (!filesElements) {
        return;
    }
    const paneId = pane.paneId;
    addListener(
        filesElements.explorerNewEmptyFileButton,
        "click",
        () => void controllers.explorer.createEmptyFileInFolder("", paneId),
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
                controllers.explorer.openFolderDrawer("", paneId);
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
            void controllers.explorer.createFolderPath(
                filesElements.createFolderInput.value,
                paneId
            );
        },
        disposers
    );
    addListener(
        filesElements.explorerNewTemplateButton,
        "click",
        () => controllers.explorer.openCreateDrawer("entity:template", "", paneId),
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
                controllers.explorer.openCreateDrawer("entity:document", "", paneId);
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
        filesElements.createTemplateSelect,
        "change",
        () => controllers.explorer.syncCreateDrawerTemplateDefaults?.(paneId),
        disposers
    );
    addListener(
        filesElements.createTitleInput,
        "input",
        () => {
            delete filesElements.createTitleInput.dataset.autoFilledByTemplate;
        },
        disposers
    );
    addListener(
        filesElements.createPathInput,
        "input",
        () => {
            delete filesElements.createPathInput.dataset.autoFilledByTemplate;
        },
        disposers
    );
    addListener(
        filesElements.createDocForm,
        "submit",
        (event) => void controllers.explorer.handleCreateEntitySubmit(event, paneId),
        disposers
    );
    addListener(
        filesElements.syncConflictsBanner,
        "click",
        () => void controllers.conflict?.openConflictOverview(),
        disposers
    );
    addListener(
        filesElements.selectionMoveButton,
        "click",
        () => void controllers.explorer.promptMoveTreeSelection?.(paneId),
        disposers
    );
    addListener(
        filesElements.selectionClearButton,
        "click",
        () => {
            controllers.explorer.clearTreeSelection?.(paneId);
        },
        disposers
    );
    addListener(
        filesElements.treeScroll,
        "click",
        (event) => {
            if (
                event.target === filesElements.treeScroll ||
                event.target === filesElements.documentList
            ) {
                controllers.explorer.clearTreeSelection?.(paneId);
            }
        },
        disposers
    );
}

/**
 * Wires debounced search input listeners inside `pane`'s Left drawer Search view.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Owning window runtime.
 * @param {Array<() => void>} disposers Drawer disposer bucket.
 */
export function bindSearchPaneListeners(runtime, controllers, pane, disposers) {
    const searchElements = pane.drawers.search;
    if (!searchElements) {
        return;
    }
    const schedulePaneSearch = () => {
        if (runtime.getFocusedPane() === pane || runtime.windows.size === 1) {
            runtime.state.searchQuery = pane.searchQuery;
        }
        runtime.markSessionStateDirty();
        if (pane.searchTimerId !== null) {
            cancelRuntimeTimer(runtime, pane.searchTimerId);
        }
        pane.searchTimerId = scheduleRuntimeTimer(
            runtime,
            () => {
                pane.searchTimerId = null;
                void controllers.explorer.applySearchAndFilter(pane.paneId);
            },
            SEARCH_DEBOUNCE_MS
        );
    };
    addListener(
        searchElements.searchInput,
        "input",
        () => {
            pane.searchQuery = searchElements.searchInput.value ?? "";
            schedulePaneSearch();
        },
        disposers
    );
    addListener(
        searchElements.tagFilterInput,
        "input",
        () => {
            pane.searchTagFilter = searchElements.tagFilterInput.value ?? "";
            schedulePaneSearch();
        },
        disposers
    );
    const handleSearchListKeydown = (event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
            return;
        }
        const items = Array.from(
            searchElements.searchResultsList?.querySelectorAll?.(".doc-item") ?? []
        );
        if (items.length === 0) {
            return;
        }
        const activeIndex = items.indexOf(runtime.documentObject.activeElement);
        event.preventDefault();
        if (event.key === "ArrowDown") {
            const nextIndex = activeIndex === -1 ? 0 : Math.min(items.length - 1, activeIndex + 1);
            /** @type {HTMLElement | null} */ (items[nextIndex])?.focus?.();
        } else if (activeIndex <= 0) {
            searchElements.searchInput?.focus?.();
        } else {
            /** @type {HTMLElement | null} */ (items[activeIndex - 1])?.focus?.();
        }
    };
    addListener(searchElements.searchInput, "keydown", handleSearchListKeydown, disposers);
    addListener(searchElements.tagFilterInput, "keydown", handleSearchListKeydown, disposers);
    addListener(searchElements.searchResultsList, "keydown", handleSearchListKeydown, disposers);
}

/**
 * Wires viewport header controls, external-change banner actions, block adders, and raw editor events for `pane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Mounted window runtime.
 */
export function bindViewportListeners(runtime, controllers, pane) {
    bindViewportHeaderListeners(runtime, controllers, pane);
    bindViewportBodyListeners(runtime, controllers, pane);
}

/**
 * Observes `pane.viewport.displayBlocks` width changes so open auto-sizing block textareas re-measure
 * cleanly when tile resizing or drawer adjustments alter line wrapping.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Mounted window runtime.
 */
export function bindAutoSizeResizeSync(runtime, pane) {
    const { globalObject } = runtime;
    const blocksContainer = pane.viewport?.displayBlocks ?? null;
    if (blocksContainer === null) {
        return;
    }
    const requestAnimationFrameFn =
        typeof globalObject?.requestAnimationFrame === "function"
            ? globalObject.requestAnimationFrame.bind(globalObject)
            : null;
    const cancelAnimationFrameFn =
        typeof globalObject?.cancelAnimationFrame === "function"
            ? globalObject.cancelAnimationFrame.bind(globalObject)
            : null;
    /** @type {number | null} */
    let pendingRafId = null;

    const cancelPendingRaf = () => {
        if (pendingRafId !== null) {
            cancelAnimationFrameFn?.(pendingRafId);
            pendingRafId = null;
        }
    };

    const syncTextareas = () => {
        if (runtime.disposed || pane.viewport === null) {
            return;
        }
        syncAutoSizeTextareas(blocksContainer);
    };

    const scheduleSyncTextareas = () => {
        if (requestAnimationFrameFn === null) {
            syncTextareas();
            return;
        }
        if (pendingRafId !== null) {
            return;
        }
        pendingRafId = requestAnimationFrameFn(() => {
            pendingRafId = null;
            syncTextareas();
        });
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
            scheduleSyncTextareas();
        });
        observer.observe(blocksContainer);
        pane.disposers.push(() => {
            cancelPendingRaf();
            observer.disconnect();
        });
        return;
    }

    addListener(globalObject, "resize", scheduleSyncTextareas, pane.disposers);
    pane.disposers.push(cancelPendingRaf);
}

/**
 * Wires auto-size resize sync, scroll tracking, and Raw `.nom` editor listeners inside one window body.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Mounted window runtime.
 */
function bindViewportBodyListeners(runtime, controllers, pane) {
    bindAutoSizeResizeSync(runtime, pane);
    bindWorkspaceScrollTracking(runtime, pane);
    bindRawEditorListeners(runtime, controllers, pane);
}

/**
 * Tracks passive viewport scroll changes onto the active window view and marks workspace state dirty.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Mounted window runtime.
 */
function bindWorkspaceScrollTracking(runtime, pane) {
    const scrollContainer = pane.viewport?.workspaceScroll;
    if (!scrollContainer || typeof scrollContainer.addEventListener !== "function") {
        return;
    }
    let scrollTimerId = null;
    const handleScroll = () => {
        if (pane.rawMode || pane.isPreservingDisplayScroll) {
            return;
        }
        const activeView = getActiveWindowView(runtime.state.workspace, pane.paneId);
        if (activeView !== null && Number.isFinite(scrollContainer.scrollTop)) {
            activeView.scrollTop = Math.max(0, Math.round(scrollContainer.scrollTop));
        }
        if (scrollTimerId !== null) {
            cancelRuntimeTimer(runtime, scrollTimerId);
        }
        scrollTimerId = scheduleRuntimeTimer(
            runtime,
            () => {
                scrollTimerId = null;
                if (!runtime.disposed) {
                    runtime.markSessionStateDirty();
                }
            },
            SCROLL_STATE_DEBOUNCE_MS
        );
    };
    scrollContainer.addEventListener("scroll", handleScroll, { passive: true });
    pane.disposers.push(() => {
        if (scrollTimerId !== null) {
            cancelRuntimeTimer(runtime, scrollTimerId);
            scrollTimerId = null;
        }
        scrollContainer.removeEventListener("scroll", handleScroll);
    });
}

/**
 * Wires manual Raw `.nom` toolbar actions, live validation input, keyboard editing, and scroll sync for `pane`.
 * Raw `.nom` Edit mode never auto-saves on debounce or blur; persistence runs only on Save.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Mounted window runtime.
 */
function bindRawEditorListeners(runtime, controllers, pane) {
    const { shell } = runtime;
    const viewport = pane.viewport;
    const paneId = pane.paneId;
    const refreshMetrics = () => controllers.save.refreshRawMetrics(paneId);

    addListener(
        viewport.rawSaveButton,
        "click",
        () => void controllers.save.saveRawEntity({ fromAutoSave: false }, paneId),
        pane.disposers
    );
    addListener(
        viewport.rawFormatButton,
        "click",
        () => {
            controllers.save.formatRawBuffer(paneId);
        },
        pane.disposers
    );
    addListener(
        viewport.rawRevertButton,
        "click",
        () => {
            controllers.save.revertRawEntity(paneId);
        },
        pane.disposers
    );
    addListener(
        viewport.rawErrorJumpButton,
        "click",
        () => {
            controllers.save.jumpToRawError(paneId);
        },
        pane.disposers
    );
    addListener(
        viewport.rawWrapButton,
        "click",
        () => {
            void controllers.save.toggleRawWordWrap?.();
        },
        pane.disposers
    );
    addListener(
        viewport.rawIndentButton,
        "click",
        () => {
            if (typeof shell.openSettings === "function") {
                shell.openSettings("editor");
            }
        },
        pane.disposers
    );
    addListener(
        viewport.rawNomEditor,
        "input",
        () => {
            if (!pane.editMode) {
                if (pane.activeDetail !== null || pane.activeInvalidNom !== null) {
                    viewport.rawNomEditor.value = pane.lastSavedRawSource;
                }
                return;
            }
            syncRawInputToDocument(runtime, controllers, pane, viewport.rawNomEditor.value);
            controllers.save.refreshRawMetrics(paneId);
            controllers.save.syncRawEditorVisuals({ skipLineNumbers: true }, paneId);
            controllers.save.scheduleRawValidation(paneId);
            controllers.navigation.syncWindowShellMeta(paneId);
        },
        pane.disposers
    );
    addListener(
        viewport.rawNomEditor,
        "keydown",
        (event) => handleRawEditorKeydown(runtime, controllers, pane, event),
        pane.disposers
    );
    addListener(
        viewport.rawNomEditor,
        "scroll",
        () => syncRawEditorScroll(viewport),
        pane.disposers
    );
    addListener(viewport.rawNomEditor, "keyup", refreshMetrics, pane.disposers);
    addListener(viewport.rawNomEditor, "click", refreshMetrics, pane.disposers);
    addListener(viewport.rawNomEditor, "select", refreshMetrics, pane.disposers);
    pane.disposers.push(() => {
        pane.rawWrapResizeObserver?.disconnect?.();
        pane.rawWrapResizeObserver = null;
    });
    runtime.autocomplete?.registerField?.(
        viewport.rawNomEditor,
        (nextValue) => {
            if (!pane.editMode) {
                return;
            }
            syncRawInputToDocument(runtime, controllers, pane, nextValue);
            controllers.save.refreshRawMetrics(paneId);
            controllers.save.syncRawEditorVisuals({ skipLineNumbers: true }, paneId);
            controllers.save.scheduleRawValidation(paneId);
            controllers.navigation.syncWindowShellMeta(paneId);
        },
        { disableFormatShortcuts: true }
    );
}

/**
 * Applies a programmatic Raw `.nom` keyboard edit while preserving scroll stability and refreshing diagnostics.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Mounted window runtime.
 * @param {import("./raw_editor_editing.js").RawTextEditResult} edit Computed text and selection update.
 * @param {boolean} keepCaretVisible Whether to scroll the caret line into view when outside viewport bounds.
 */
function applyRawKeyboardEdit(runtime, controllers, pane, edit, keepCaretVisible) {
    const viewport = pane.viewport;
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
    if (edit.changed) {
        syncRawInputToDocument(runtime, controllers, pane, textarea.value);
    }
    controllers.save.refreshRawMetrics(pane.paneId);
    if (keepCaretVisible) {
        ensureRawCaretVisible(
            viewport,
            edit.nextText,
            edit.selectionStart,
            runtime.state.editorConfig.wordWrap
                ? pane.rawLineNumbersCache.visualRowCounts ?? null
                : null
        );
    }
    controllers.save.syncRawEditorVisuals({ skipLineNumbers: true }, pane.paneId);
    controllers.save.scheduleRawValidation(pane.paneId);
    controllers.navigation.syncWindowShellMeta(pane.paneId);
}

/**
 * Scrolls the Raw `.nom` textarea vertically only when the updated caret line moves outside view bounds.
 * @param {Record<string, any>} viewport Viewport DOM references.
 * @param {string} text Updated raw `.nom` source text.
 * @param {number} caretOffset Updated caret offset.
 * @param {Array<number> | null} [visualRowCounts] Optional per-line visual row counts when wrap is enabled.
 */
function ensureRawCaretVisible(viewport, text, caretOffset, visualRowCounts = null) {
    const textarea = viewport.rawNomEditor;
    const viewportHeight = Number.isFinite(textarea.clientHeight) ? textarea.clientHeight : 0;
    if (viewportHeight <= 0) {
        return;
    }
    const caretLine = computeCursorLineColumn(text, caretOffset).line;
    const lineTopPx = computeVisualLineTopPx(caretLine, visualRowCounts);
    const lineBottomPx = lineTopPx + computeVisualLineHeightPx(caretLine, visualRowCounts);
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
 * Handles `Alt+Z` word-wrap toggle (in both Read-only and Edit mode) plus `Tab`, `Shift+Tab`,
 * smart `Enter`, closing-brace outdent, and `Shift+Alt+F` inside a window's Raw editor.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Mounted window runtime.
 * @param {KeyboardEvent} event Keydown event fired on `.raw-nom-editor`.
 */
function handleRawEditorKeydown(runtime, controllers, pane, event) {
    const { state } = runtime;
    const viewport = pane.viewport;
    if (!viewport || !pane.rawMode || event.defaultPrevented || event.isComposing) {
        return;
    }
    const key = String(event.key ?? "");
    if (
        key.toLowerCase() === "z" &&
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey
    ) {
        event.preventDefault();
        void controllers.save.toggleRawWordWrap?.();
        return;
    }
    if (!pane.editMode || viewport.rawNomEditor.readOnly) {
        return;
    }
    const textarea = viewport.rawNomEditor;
    const currentText = textarea.value ?? "";
    const selectionStart = Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : 0;
    const selectionEnd = Number.isFinite(textarea.selectionEnd)
        ? textarea.selectionEnd
        : selectionStart;

    if (
        key.toLowerCase() === "f" &&
        event.shiftKey &&
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey
    ) {
        event.preventDefault();
        controllers.save.formatRawBuffer(pane.paneId);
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
            applyRawKeyboardEdit(runtime, controllers, pane, edit, false);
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
            applyRawKeyboardEdit(runtime, controllers, pane, edit, true);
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
            applyRawKeyboardEdit(runtime, controllers, pane, edit, false);
        }
    }
}

/**
 * Wires empty-window actions, navigation history, move/delete controls, mode buttons, split button, More popover, and conflict actions.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Mounted window runtime.
 */
function bindViewportHeaderListeners(runtime, controllers, pane) {
    const viewport = pane.viewport;
    const paneId = pane.paneId;

    const closeMorePopover = () => {
        if (viewport.docMorePopover && !viewport.docMorePopover.hidden) {
            viewport.docMorePopover.hidden = true;
        }
        viewport.docMoreButton?.setAttribute("aria-expanded", "false");
    };

    const positionMorePopover = () => {
        const popover = viewport.docMorePopover;
        const anchor = viewport.docMoreButton;
        if (!popover || !anchor || typeof anchor.getBoundingClientRect !== "function") {
            return;
        }
        const rect = anchor.getBoundingClientRect();
        if (!rect || (!Number.isFinite(rect.bottom) && !Number.isFinite(rect.right))) {
            return;
        }
        const viewportWidth =
            Number.isFinite(runtime.globalObject?.innerWidth) && runtime.globalObject.innerWidth > 0
                ? runtime.globalObject.innerWidth
                : 1280;
        const popoverWidth = 172;
        const rightEdge = Number.isFinite(rect.right) && rect.right > 0 ? rect.right : viewportWidth - 12;
        const left = Math.max(8, Math.min(viewportWidth - popoverWidth - 8, Math.round(rightEdge - popoverWidth)));
        const top = Number.isFinite(rect.bottom) && rect.bottom > 0 ? Math.round(rect.bottom + 4) : 40;
        popover.style.left = `${left}px`;
        popover.style.top = `${top}px`;
    };

    addListener(
        viewport.emptyDocApplyTemplateButton,
        "click",
        () => void controllers.explorer.openApplyTemplateDialog?.(paneId),
        pane.disposers
    );
    addListener(
        viewport.emptyWindowNoteButton,
        "click",
        () => controllers.explorer.openCreateDrawer("entity:document", "", paneId),
        pane.disposers
    );
    addListener(
        viewport.emptyWindowTemplateButton,
        "click",
        () => controllers.explorer.openCreateDrawer("entity:template", "", paneId),
        pane.disposers
    );
    addListener(
        viewport.emptyWindowSwitcherButton,
        "click",
        () => controllers.explorer.openQuickSwitcher(),
        pane.disposers
    );
    addListener(
        viewport.historyBackButton,
        "click",
        () => void controllers.navigation.handleNavigateHistory(-1, paneId),
        pane.disposers
    );
    addListener(
        viewport.historyForwardButton,
        "click",
        () => void controllers.navigation.handleNavigateHistory(1, paneId),
        pane.disposers
    );
    addListener(
        viewport.docIdBadge,
        "click",
        () => {
            if (pane.activeDetail !== null) {
                void controllers.explorer.copyInterlinkToken(
                    `[[${pane.activeDetail.file.entity.id}]]`
                );
            }
        },
        pane.disposers
    );
    addListener(
        viewport.docPathButton,
        "click",
        () => {
            if (pane.activeDetail === null || !pane.editMode || !pane.viewport) {
                return;
            }
            const nextHidden = !pane.viewport.moveFileForm.hidden;
            pane.viewport.moveFileForm.hidden = nextHidden;
            if (!nextHidden) {
                pane.viewport.movePathInput.value = pane.activeDetail.relativePath;
                focusAndPlaceCaret(pane.viewport.movePathInput);
            }
        },
        pane.disposers
    );
    addListener(
        viewport.cancelMoveButton,
        "click",
        () => {
            if (pane.viewport) {
                pane.viewport.moveFileForm.hidden = true;
            }
        },
        pane.disposers
    );
    addListener(
        viewport.externalChangeReviewButton,
        "click",
        () => void controllers.conflict?.openOccConflictDialog(paneId),
        pane.disposers
    );
    addListener(
        viewport.externalChangeReloadButton,
        "click",
        () => {
            if (pane.activeDetail !== null || pane.activeInvalidNom !== null) {
                void controllers.reactive.reloadActiveEntityFromDisk({ force: true, paneId });
            } else if (pane.activeVaultFile !== null) {
                void controllers.reactive.reloadActiveVaultFileFromDisk({ force: true, paneId });
            }
        },
        pane.disposers
    );
    addListener(
        viewport.externalChangeKeepButton,
        "click",
        () => controllers.reactive.hideExternalChangeBanner(paneId),
        pane.disposers
    );
    addListener(
        viewport.moveFileForm,
        "submit",
        (event) => void controllers.explorer.handleMoveEntitySubmit(event, paneId),
        pane.disposers
    );
    addListener(
        viewport.modeToggleButton,
        "click",
        () => void controllers.navigation.toggleEditMode(paneId),
        pane.disposers
    );
    addListener(
        viewport.modeRawButton,
        "click",
        () => void controllers.navigation.toggleRawMode(paneId),
        pane.disposers
    );
    addListener(
        viewport.bookmarkToggleButton,
        "click",
        () => controllers.bookmarksTags?.openBookmarkDialogForActiveView(paneId),
        pane.disposers
    );
    addListener(
        viewport.splitViewportButton,
        "click",
        () => controllers.navigation.handleSplitPane(paneId, "right"),
        pane.disposers
    );
    addListener(
        viewport.docMoreButton,
        "click",
        (event) => {
            event?.stopPropagation?.();
            if (pane.activeDetail === null || !viewport.docMorePopover) {
                closeMorePopover();
                return;
            }
            const nextOpen = Boolean(viewport.docMorePopover.hidden);
            if (nextOpen) {
                positionMorePopover();
                viewport.docMorePopover.hidden = false;
                viewport.docMoreButton.setAttribute("aria-expanded", "true");
            } else {
                closeMorePopover();
            }
        },
        pane.disposers
    );
    addListener(
        viewport.renameDocButton,
        "click",
        () => {
            closeMorePopover();
            if (pane.activeDetail === null || !pane.viewport) {
                return;
            }
            pane.viewport.moveFileForm.hidden = false;
            pane.viewport.movePathInput.value = pane.activeDetail.relativePath;
            focusAndPlaceCaret(pane.viewport.movePathInput);
        },
        pane.disposers
    );
    addListener(
        viewport.deleteDocButton,
        "click",
        () => {
            closeMorePopover();
            if (pane.activeDetail === null || !pane.viewport) {
                return;
            }
            pane.viewport.workspaceActions.hidden = false;
            pane.viewport.deleteConfirmGroup.hidden = false;
        },
        pane.disposers
    );
    addListener(
        viewport.cancelDeleteButton,
        "click",
        () => {
            if (!pane.viewport) {
                return;
            }
            pane.viewport.deleteConfirmGroup.hidden = true;
            pane.viewport.workspaceActions.hidden = true;
        },
        pane.disposers
    );
    addListener(
        viewport.confirmDeleteButton,
        "click",
        () => {
            closeMorePopover();
            if (pane.activeDetail !== null) {
                void controllers.navigation.deleteEntityById(pane.activeDetail.file.entity.id);
            }
        },
        pane.disposers
    );
    addListener(
        runtime.documentObject,
        "pointerdown",
        (event) => {
            if (!viewport.docMorePopover || viewport.docMorePopover.hidden) {
                return;
            }
            const target = event?.target ?? null;
            if (
                target !== null &&
                (viewport.docMorePopover.contains?.(target) ||
                    viewport.docMoreButton?.contains?.(target))
            ) {
                return;
            }
            closeMorePopover();
        },
        pane.disposers,
        true
    );
    addListener(
        runtime.documentObject,
        "keydown",
        (event) => {
            if (event?.key === "Escape" && viewport.docMorePopover && !viewport.docMorePopover.hidden) {
                event.preventDefault?.();
                event.stopPropagation?.();
                closeMorePopover();
            }
        },
        pane.disposers,
        true
    );
    addListener(runtime.globalObject, "blur", closeMorePopover, pane.disposers);
}

/**
 * Synchronizes raw `.nom` editor buffer edits into the pane's shared `DocumentInstance`.
 * Transitions `Clean -> Dirty` on divergence and restores `Clean` on backspace only when no
 * retaining sibling pane still holds unsaved Display/inline edits.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {string} currentValue Live raw `.nom` textarea text.
 */
function syncRawInputToDocument(runtime, controllers, pane, currentValue) {
    const doc = pane.document ?? null;
    if (doc === null || doc.status === DOCUMENT_STATES.CLOSED) {
        return;
    }
    if (currentValue !== pane.lastSavedRawSource) {
        doc.transition({
            draftRawNom: currentValue,
            sourceViewId: pane.viewId,
            type: DOCUMENT_EVENTS.LOCAL_EDIT,
            vaultGeneration: runtime.state.vaultGeneration,
        });
        return;
    }
    if (doc.status === DOCUMENT_STATES.DIRTY) {
        if (reconcileDocumentDirtyFromPanes(runtime, controllers, doc, { checkLivePanesOnly: true })) {
            doc.transition({
                draftRawNom: null,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.LOCAL_EDIT,
                vaultGeneration: runtime.state.vaultGeneration,
            });
            return;
        }
        const discarded = doc.transition({
            sourceViewId: pane.viewId,
            type: DOCUMENT_EVENTS.DISCARD_REQUESTED,
            vaultGeneration: runtime.state.vaultGeneration,
        });
        if (discarded.accepted) {
            doc.transition({
                draftRawNom: null,
                loadSeq: discarded.loadSeq,
                renderViews: false,
                revision: doc.revision,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                vaultGeneration: runtime.state.vaultGeneration,
            });
        }
    }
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
