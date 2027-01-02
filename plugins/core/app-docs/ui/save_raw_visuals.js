// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Raw `.nom` editor formatting, revert, debounced live validation, diagnostic jumps, gutter
 * metrics, and toolbar visual synchronization for `app-base`.
 */

import { scheduleRuntimeTimer } from "./app_docs_runtime.js";
import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import { cloneNomFile } from "./editor_model.js";
import {
    isRawModeLocked,
    jumpToRawDiagnostic,
    scrollRawErrorIntoView,
    syncRawEditorTabSize,
    syncRawErrorHighlight,
    syncRawErrorOverlay,
    syncRawLineNumbers,
} from "./raw_editor.js";
import { formatRawNomText, resolvePreservedCursorOffset } from "./raw_editor_editing.js";
import { measureWrappedLineRows, syncRawEditorWrapMode } from "./raw_editor_wrap.js";
import {
    clearRawValidationTimer,
    getActiveNomRelativePath,
    isRawDirty,
    setNotice,
} from "./save_queue.js";
import {
    computeCursorAndLineCount,
    formatByteCount,
    updateModeButtons,
} from "./workspace_helpers.js";

const RAW_VALIDATION_DEBOUNCE_MS = 80;

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Hides and clears the Raw `.nom` syntax error banner and error highlight on `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function clearRawError(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    pane.activeNomDiagnostic = null;
    const viewport = pane.viewport;
    if (!viewport) {
        return;
    }
    syncRawErrorOverlay(viewport, null);
    syncRawEditorVisuals(runtime, {}, pane.paneId);
}

/**
 * Formats and indents the Raw `.nom` editor buffer in `paneId` using the configured tab width.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {boolean}
 */
export function formatRawBuffer(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    const viewport = pane?.viewport;
    if (
        !pane ||
        !viewport ||
        !pane.editMode ||
        !pane.rawMode ||
        (pane.activeDetail === null && pane.activeInvalidNom === null)
    ) {
        return false;
    }
    const textarea = viewport.rawNomEditor;
    const currentText = textarea.value ?? "";
    const tabWidth = runtime.state.editorConfig.tabWidth;
    const formatted = formatRawNomText(currentText, tabWidth);
    if (formatted === currentText) {
        setNotice(runtime, controllers, "Raw .nom source is already formatted.", "info");
        return false;
    }
    const previousCaret = Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : 0;
    const previousScrollTop = Number.isFinite(textarea.scrollTop) ? textarea.scrollTop : 0;
    const previousScrollLeft = Number.isFinite(textarea.scrollLeft) ? textarea.scrollLeft : 0;
    const preservedOffset = resolvePreservedCursorOffset(currentText, previousCaret, formatted);
    textarea.value = formatted;
    if (typeof textarea.setSelectionRange === "function") {
        textarea.setSelectionRange(preservedOffset, preservedOffset);
    }
    textarea.scrollTop = previousScrollTop;
    textarea.scrollLeft = previousScrollLeft;
    if (pane.document && pane.document.status !== DOCUMENT_STATES.CLOSED) {
        pane.document.transition({
            draftRawNom: formatted,
            sourceViewId: pane.viewId,
            type: DOCUMENT_EVENTS.LOCAL_EDIT,
            vaultGeneration: runtime.state.vaultGeneration,
        });
    }
    refreshRawMetrics(runtime, pane.paneId);
    syncRawEditorVisuals(runtime, { skipLineNumbers: true }, pane.paneId);
    scheduleRawValidation(runtime, controllers, pane.paneId);
    controllers.navigation?.syncWindowShellMeta?.(pane.paneId);
    setNotice(
        runtime,
        controllers,
        `Formatted raw .nom source (${tabWidth}-space indent). Press Save to persist.`,
        "info"
    );
    return true;
}

/**
 * Focuses the Raw `.nom` textarea in `paneId` and selects the current diagnostic range, if any.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {boolean}
 */
export function jumpToRawError(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return false;
    }
    const visualRowCounts = runtime.state.editorConfig.wordWrap
        ? pane.rawLineNumbersCache.visualRowCounts ?? null
        : null;
    const jumped = jumpToRawDiagnostic(pane.viewport, pane.activeNomDiagnostic, visualRowCounts);
    if (jumped) {
        refreshRawMetrics(runtime, pane.paneId);
    }
    return jumped;
}

/**
 * Updates cursor line/column, selection count, byte count, and active line gutter highlight for `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function refreshRawMetrics(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    const viewport = pane?.viewport;
    if (!pane || !viewport) {
        return;
    }
    const textarea = viewport.rawNomEditor;
    const text = textarea.value ?? "";
    const cursorOffset = Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : 0;
    const selectionEnd = Number.isFinite(textarea.selectionEnd) ? textarea.selectionEnd : cursorOffset;
    const cache = pane.rawLineNumbersCache;
    const diagnostic = pane.activeNomDiagnostic;
    const gutterCount = viewport.rawLineNumbersList?.childNodes?.length ?? 0;
    const wordWrap = Boolean(runtime.state.editorConfig.wordWrap);
    const tabWidth = runtime.state.editorConfig.tabWidth;
    const currentWidthPx = wordWrap && Number.isFinite(textarea.clientWidth) ? textarea.clientWidth : 0;
    const expectsWrappedLayout = wordWrap && currentWidthPx > 0;
    const wrapLayoutUnchanged =
        Boolean(cache.wasWrapped) === expectsWrappedLayout &&
        (!expectsWrappedLayout ||
            (pane.rawWrapMeasureCache?.measureWidthPx === currentWidthPx &&
                pane.rawWrapMeasureCache?.tabWidth === tabWidth));
    const textUnchanged = cache.lastText === text;
    if (
        textUnchanged &&
        wrapLayoutUnchanged &&
        cache.lastCursorOffset === cursorOffset &&
        cache.lastSelectionEnd === selectionEnd &&
        cache.lineCount === gutterCount &&
        cache.lastDiagnostic === diagnostic &&
        gutterCount > 0
    ) {
        return;
    }
    const selectedLength = Math.max(0, selectionEnd - cursorOffset);
    const metrics = computeCursorAndLineCount(text, cursorOffset);
    viewport.rawCursorPosition.textContent =
        selectedLength > 0
            ? `Line ${metrics.line}, Col ${metrics.column} (${selectedLength} sel)`
            : `Line ${metrics.line}, Col ${metrics.column}`;
    if (!textUnchanged || !viewport.rawByteCount.textContent) {
        viewport.rawByteCount.textContent = formatByteCount(text);
    }
    const visualRowCounts = resolvePaneVisualRowCounts(runtime, pane, text);
    syncRawLineNumbers(
        runtime.documentObject,
        viewport,
        text,
        diagnostic,
        cache,
        metrics.line,
        metrics.lineCount,
        visualRowCounts
    );
    cache.lastText = text;
    cache.lastCursorOffset = cursorOffset;
    cache.lastSelectionEnd = selectionEnd;
    cache.lastDiagnostic = diagnostic ?? null;
}

/**
 * Discards unsaved Raw `.nom` edits in `paneId`, restoring `lastSavedRawSource` and its saved diagnostic state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {boolean}
 */
export function revertRawEntity(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    const viewport = pane?.viewport;
    if (
        !pane ||
        !viewport ||
        !pane.editMode ||
        !pane.rawMode ||
        (pane.activeDetail === null && pane.activeInvalidNom === null) ||
        !isRawDirty(runtime, pane.paneId)
    ) {
        return false;
    }
    clearRawValidationTimer(runtime, pane.paneId);
    pane.unsavedRawDialogHandle?.close?.();
    pane.unsavedRawDialogHandle = null;
    const doc = pane.document ?? null;
    if (doc !== null && doc.status === DOCUMENT_STATES.CONFLICT) {
        const discarded = doc.transition({
            sourceViewId: pane.viewId,
            type: DOCUMENT_EVENTS.DISCARD_REQUESTED,
            vaultGeneration: runtime.state.vaultGeneration,
        });
        if (!discarded.accepted) {
            return false;
        }
        if (typeof controllers.reactive?.reloadActiveEntityFromDisk === "function") {
            void controllers.reactive.reloadActiveEntityFromDisk({
                force: true,
                paneId: pane.paneId,
            });
        } else if (pane.activeDetail !== null) {
            void controllers.navigation?.loadActiveViewFromBackend?.(pane.paneId, false);
        } else if (pane.activeInvalidNom !== null) {
            void controllers.navigation?.loadVaultFileIntoActiveView?.(
                pane.activeInvalidNom.relativePath,
                pane.paneId
            );
        }
        setNotice(runtime, controllers, "Reloading latest disk version...", "info");
        return true;
    }
    const textarea = viewport.rawNomEditor;
    const previousText = textarea.value ?? "";
    const previousCaret = Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : 0;
    const restoredText = pane.lastSavedRawSource;
    const preservedOffset = resolvePreservedCursorOffset(previousText, previousCaret, restoredText);
    textarea.value = restoredText;
    if (typeof textarea.setSelectionRange === "function") {
        textarea.setSelectionRange(preservedOffset, preservedOffset);
    }
    pane.activeNomDiagnostic = pane.activeInvalidNom?.diagnostic ?? null;
    pane.activeLayer2Validation = pane.activeDetail?.validation ?? null;
    pane.activeRulesetErrors = pane.activeDetail?.rulesetErrors ?? [];
    if (
        doc !== null &&
        (doc.status === DOCUMENT_STATES.DIRTY || doc.status === DOCUMENT_STATES.ERROR)
    ) {
        const discarded = doc.transition({
            sourceViewId: pane.viewId,
            type: DOCUMENT_EVENTS.DISCARD_REQUESTED,
            vaultGeneration: runtime.state.vaultGeneration,
        });
        if (discarded.accepted) {
            doc.transition({
                detail: pane.activeDetail,
                draftFile: pane.activeDetail !== null ? cloneNomFile(pane.activeDetail.file) : null,
                draftRawNom: null,
                invalidNom: pane.activeInvalidNom,
                lastSavedRawSource: restoredText,
                layer2Validation: pane.activeLayer2Validation,
                loadSeq: discarded.loadSeq,
                nomDiagnostic: pane.activeNomDiagnostic,
                renderViews: true,
                revision: doc.revision,
                rulesetErrors: pane.activeRulesetErrors,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                vaultGeneration: runtime.state.vaultGeneration,
            });
        }
    }
    refreshRawMetrics(runtime, pane.paneId);
    syncRawEditorVisuals(
        runtime,
        { scrollToError: pane.activeNomDiagnostic !== null, skipLineNumbers: true },
        pane.paneId
    );
    if (typeof controllers.navigation?.syncWindowShellMeta === "function") {
        controllers.navigation.syncWindowShellMeta(pane.paneId);
    } else {
        pane.windowShell?.setDirty?.(false);
    }
    setNotice(runtime, controllers, "Reverted unsaved raw .nom changes.", "info");
    return true;
}

/**
 * Schedules a fast debounced live validation check for the Raw `.nom` editor buffer in `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function scheduleRawValidation(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    clearRawValidationTimer(runtime, pane.paneId);
    if (
        typeof runtime.transport.validateRawNom !== "function" ||
        !pane.viewport ||
        getActiveNomRelativePath(pane) === null
    ) {
        return;
    }
    const requestSeq = pane.rawValidationSeq;
    pane.rawValidationTimerId = scheduleRuntimeTimer(
        runtime,
        () => {
            pane.rawValidationTimerId = null;
            void runLiveRawValidation(runtime, pane, requestSeq);
        },
        RAW_VALIDATION_DEBOUNCE_MS
    );
    void controllers;
}

/**
 * Displays a syntax or validation error banner in `pane`'s Raw `.nom` view.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} message Error text to show.
 */
export function showRawError(pane, message) {
    const viewport = pane.viewport;
    if (!viewport) {
        return;
    }
    syncRawErrorOverlay(viewport, null, message);
}

/**
 * Synchronizes line numbers, error highlights, zero-shift error overlay, toolbar state, and Raw lock state for `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {{ scrollToError?: boolean, skipLineNumbers?: boolean }} [options] Optional scroll and deduplication flags.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function syncRawEditorVisuals(runtime, options = {}, paneId) {
    const pane = runtime.getPane(paneId);
    const { documentObject, state } = runtime;
    const viewport = pane?.viewport;
    if (!pane || !viewport) {
        return;
    }
    const text = viewport.rawNomEditor.value ?? "";
    const diagnostic = pane.activeNomDiagnostic;
    const dirty = isRawDirty(runtime, pane.paneId);
    const wordWrap = Boolean(state.editorConfig.wordWrap);

    syncRawEditorTabSize(viewport, state.editorConfig.tabWidth);
    syncRawEditorWrapMode(viewport, wordWrap);
    syncRawWrapResizeObserver(runtime, pane, wordWrap);
    const layer2Notice = buildRawLayer2Notice(pane);
    syncRawErrorOverlay(viewport, diagnostic, null, layer2Notice);
    let visualRowCounts = wordWrap ? pane.rawLineNumbersCache.visualRowCounts ?? null : null;
    if (!options.skipLineNumbers) {
        visualRowCounts = resolvePaneVisualRowCounts(runtime, pane, text);
        const cursorOffset = Number.isFinite(viewport.rawNomEditor.selectionStart)
            ? viewport.rawNomEditor.selectionStart
            : 0;
        const metrics = computeCursorAndLineCount(text, cursorOffset);
        syncRawLineNumbers(
            documentObject,
            viewport,
            text,
            diagnostic,
            pane.rawLineNumbersCache,
            metrics.line,
            metrics.lineCount,
            visualRowCounts
        );
        pane.rawLineNumbersCache.lastText = text;
        pane.rawLineNumbersCache.lastDiagnostic = diagnostic ?? null;
    }
    syncRawErrorHighlight(documentObject, viewport, text, diagnostic, visualRowCounts);

    const rawLocked = isRawModeLocked(pane, dirty);
    updateModeButtons(viewport, pane.editMode, pane.rawMode, rawLocked);
    syncRawToolbarControls(viewport, pane, state.editorConfig, dirty, rawLocked);

    if (options.scrollToError && diagnostic !== null) {
        scrollRawErrorIntoView(viewport, diagnostic, visualRowCounts);
    }
}

/**
 * Measures wrapped visual row counts for `pane` when word wrap is enabled, returning `null` otherwise.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} text Current raw `.nom` text.
 * @returns {Array<number> | null}
 */
function resolvePaneVisualRowCounts(runtime, pane, text) {
    if (!runtime.state.editorConfig.wordWrap || !pane.viewport) {
        return null;
    }
    const tabWidth = runtime.state.editorConfig.tabWidth;
    syncRawEditorTabSize(pane.viewport, tabWidth);
    syncRawEditorWrapMode(pane.viewport, true);
    return measureWrappedLineRows(
        runtime.documentObject,
        pane.viewport,
        text,
        tabWidth,
        pane.rawWrapMeasureCache
    );
}

/**
 * Attaches or disconnects the lazy per-pane width observer for wrapped Raw `.nom` line measurement.
 * Keeps zero observer overhead while word wrap is disabled.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {boolean} wordWrap Whether word wrap is currently enabled.
 */
function syncRawWrapResizeObserver(runtime, pane, wordWrap) {
    if (!wordWrap) {
        if (pane.rawWrapResizeObserver !== null && pane.rawWrapResizeObserver !== undefined) {
            pane.rawWrapResizeObserver.disconnect();
            pane.rawWrapResizeObserver = null;
        }
        return;
    }
    if (pane.rawWrapResizeObserver !== null && pane.rawWrapResizeObserver !== undefined) {
        return;
    }
    const textarea = pane.viewport?.rawNomEditor ?? null;
    if (!textarea) {
        return;
    }
    const { globalObject } = runtime;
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

    const runResizeSync = () => {
        if (
            runtime.disposed ||
            pane.viewport === null ||
            !pane.rawMode ||
            !runtime.state.editorConfig.wordWrap
        ) {
            return;
        }
        const currentWidth = Number.isFinite(textarea.clientWidth) ? textarea.clientWidth : 0;
        if (currentWidth <= 0 || currentWidth === pane.rawWrapMeasureCache?.measureWidthPx) {
            return;
        }
        syncRawEditorVisuals(runtime, {}, pane.paneId);
    };

    const scheduleResizeSync = () => {
        if (requestAnimationFrameFn === null) {
            runResizeSync();
            return;
        }
        if (pendingRafId !== null) {
            return;
        }
        pendingRafId = requestAnimationFrameFn(() => {
            pendingRafId = null;
            runResizeSync();
        });
    };

    const ResizeObserverConstructor =
        typeof globalObject?.ResizeObserver === "function" ? globalObject.ResizeObserver : null;
    if (ResizeObserverConstructor !== null) {
        const observer = new ResizeObserverConstructor(scheduleResizeSync);
        observer.observe(textarea);
        pane.rawWrapResizeObserver = {
            disconnect() {
                cancelPendingRaf();
                observer.disconnect();
            },
        };
        return;
    }
    if (typeof globalObject?.addEventListener === "function") {
        globalObject.addEventListener("resize", scheduleResizeSync);
        pane.rawWrapResizeObserver = {
            disconnect() {
                cancelPendingRaf();
                globalObject.removeEventListener?.("resize", scheduleResizeSync);
            },
        };
    }
}

/**
 * Formats a concise non-blocking Layer 2 validation or `ruleset` compile summary for Raw mode.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {string | null}
 */
function buildRawLayer2Notice(pane) {
    const firstRulesetError = pane.activeRulesetErrors?.[0] ?? null;
    if (firstRulesetError !== null) {
        return `Line ${firstRulesetError.line}: ${firstRulesetError.code} (${firstRulesetError.message})`;
    }
    const diagnostics = pane.activeLayer2Validation?.diagnostics ?? [];
    if (diagnostics.length === 0) {
        return null;
    }
    const first = diagnostics[0];
    const extraSuffix = diagnostics.length > 1 ? ` (+${diagnostics.length - 1} more)` : "";
    return `${first.code} (${first.address}): ${first.message}${extraSuffix}`;
}

/**
 * Runs one debounced live validation call against `stratomicon-core` for `pane` without touching disk.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {number} requestSeq Monotonic sequence token guarding against stale responses.
 * @returns {Promise<void>}
 */
async function runLiveRawValidation(runtime, pane, requestSeq) {
    const { state, transport } = runtime;
    const viewport = pane.viewport;
    if (
        runtime.disposed ||
        pane.rawValidationSeq !== requestSeq ||
        !pane.rawMode ||
        !viewport ||
        typeof transport.validateRawNom !== "function"
    ) {
        return;
    }
    const targetPath = getActiveNomRelativePath(pane);
    if (targetPath === null) {
        return;
    }
    const submittedText = viewport.rawNomEditor.value ?? "";
    const expectedGeneration = state.vaultGeneration;
    try {
        const validation = await transport.validateRawNom(submittedText, targetPath);
        if (
            runtime.disposed ||
            state.vaultGeneration !== expectedGeneration ||
            pane.rawValidationSeq !== requestSeq ||
            getActiveNomRelativePath(pane) !== targetPath ||
            !pane.viewport ||
            pane.viewport.rawNomEditor.value !== submittedText
        ) {
            return;
        }
        pane.activeNomDiagnostic = validation.valid ? null : validation.diagnostic;
        pane.activeLayer2Validation = validation.validation ?? null;
        pane.activeRulesetErrors = validation.rulesetErrors ?? [];
        if (pane.activeNomDiagnostic !== null) {
            pane.rawMode = true;
        }
        syncRawEditorVisuals(runtime, { scrollToError: false }, pane.paneId);
    } catch {
        // Ignore transient validation errors; saving performs authoritative persistence and diagnostics.
    }
}

/**
 * Updates Raw Edit Save/Format/Revert buttons, dirty pill, indent chip, and in-frame status hint.
 * @param {Record<string, any>} viewport Viewport DOM references.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {import("./raw_editor_editing.js").EditorConfig} editorConfig Normalized editor settings.
 * @param {boolean} dirty Whether the raw buffer differs from `lastSavedRawSource`.
 * @param {boolean} rawLocked Whether Raw mode is locked by an active error.
 */
function syncRawToolbarControls(viewport, pane, editorConfig, dirty, rawLocked) {
    const readOnly = !pane.editMode;
    const { autoFormat, tabWidth, wordWrap } = editorConfig;

    if (viewport.rawEditActions) {
        viewport.rawEditActions.hidden = readOnly;
    }
    if (viewport.rawReadOnlyBadge) {
        viewport.rawReadOnlyBadge.hidden = !readOnly;
    }
    if (viewport.rawSaveButton) {
        viewport.rawSaveButton.disabled = readOnly || !dirty;
        viewport.rawSaveButton.className =
            !readOnly && dirty
                ? "btn btn-primary btn-xs raw-save-btn"
                : "btn btn-xs raw-save-btn";
    }
    if (viewport.rawFormatButton) {
        viewport.rawFormatButton.disabled = readOnly;
    }
    if (viewport.rawRevertButton) {
        viewport.rawRevertButton.disabled = readOnly || !dirty;
    }
    if (viewport.rawDirtyBadge) {
        viewport.rawDirtyBadge.textContent = dirty ? "Unsaved" : "Saved";
        viewport.rawDirtyBadge.classList?.toggle("raw-dirty-pill-unsaved", dirty);
    }
    if (viewport.rawWrapButton) {
        const wrapEnabled = Boolean(wordWrap);
        viewport.rawWrapButton.textContent = wrapEnabled ? "Wrap: On" : "Wrap: Off";
        viewport.rawWrapButton.setAttribute("aria-pressed", String(wrapEnabled));
        viewport.rawWrapButton.classList?.toggle("raw-wrap-button-active", wrapEnabled);
    }
    if (viewport.rawIndentButton) {
        viewport.rawIndentButton.textContent =
            tabWidth === 1 ? "Spaces: 1" : `Spaces: ${tabWidth}`;
    }
    if (viewport.rawAutoFormatIndicator) {
        viewport.rawAutoFormatIndicator.hidden = readOnly;
        viewport.rawAutoFormatIndicator.textContent = autoFormat
            ? "Auto-format on"
            : "Auto-format off";
    }
    if (viewport.rawStatusDot) {
        viewport.rawStatusDot.classList?.toggle("raw-status-dot-readonly", readOnly);
        viewport.rawStatusDot.classList?.toggle("raw-status-dot-dirty", !readOnly && dirty);
    }
    if (viewport.rawNote) {
        if (rawLocked) {
            viewport.rawNote.textContent = readOnly
                ? "Invalid .nom syntax. Raw mode is locked until errors are fixed. Switch to Edit mode to repair."
                : "Invalid .nom syntax. Fix errors or press Save (Ctrl+S) to persist raw text.";
        } else if (readOnly) {
            viewport.rawNote.textContent =
                "Read-only .nom source. Switch to Edit mode to make changes.";
        } else if (dirty) {
            viewport.rawNote.textContent =
                "Unsaved raw .nom changes. Press Save (Ctrl+S) to persist.";
        } else {
            viewport.rawNote.textContent = autoFormat
                ? "Valid .nom source. Press Save (Ctrl+S) to format and write changes."
                : "Valid .nom source. Press Save (Ctrl+S) to write changes.";
        }
    }
}
