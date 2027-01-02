// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Obsidian-style Live-Preview active-cell table editor for `app-table::table` blocks:
 * single active `<textarea>` with inline link/format support, in-place `switchActiveCell`
 * navigation, `+` edge rails, viewport-clamped grip menu overlays, header-row toggle, and
 * Markdown paste/copy.
 */

import {
    buildColumnGripMenu,
    buildRowGripMenu,
    guardMouseDown,
    positionGripMenu,
} from "./table_grip_menus.js";
import {
    isMarkdownTableText,
    parseMarkdownTable,
    serializeMarkdownTable,
} from "./table_markdown.js";
import {
    MAX_TABLE_COLUMNS,
    MAX_TABLE_ROWS,
    getColumnCount,
    insertColumn,
    insertRow,
    setCaption,
    setCellValue,
    setColumnAlignment,
    toggleHeaderRow,
} from "./table_model.js";

/**
 * @typedef {import("./table_grip_menus.js").TableCommitPatchHint} TableCommitPatchHint
 * @typedef {import("./table_model.js").TableAlignment} TableAlignment
 * @typedef {import("./table_model.js").TableModel} TableModel
 * @typedef {{ col: number, row: number, section: "body" | "caption" | "header" }} CellLocation
 * @typedef {{ index: number, kind: "col" | "row" }} OpenGripMenu
 */

/**
 * Renders inline-formatted multi-line cell text cleanly via `nom.renderInline` or safe text nodes.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<NomHandlerViewContext>} nom Block handler context.
 * @param {HTMLElement} target Target container element.
 * @param {string} rawText Raw cell string.
 */
export function appendRenderedCellText(documentObject, nom, target, rawText) {
    const lines = String(rawText ?? "").split("\n");
    for (let index = 0; index < lines.length; index += 1) {
        if (index > 0) {
            target.appendChild(documentObject.createElement("br"));
        }
        const line = lines[index];
        if (line.length === 0) {
            continue;
        }
        if (typeof nom.renderInline === "function") {
            target.appendChild(nom.renderInline(line));
        } else {
            target.appendChild(documentObject.createTextNode(line));
        }
    }
}

/**
 * Mounts the interactive table editor inside `container` and returns an update/disposal handle.
 * @param {HTMLElement} container Mount slot inside `<stratomicon-table-block>`.
 * @param {{
 *   clipboard?: Readonly<Partial<ShellClipboardApi>> | null,
 *   documentObject: Document,
 *   initialFocusHint?: { col?: number, row?: number, section?: "body" | "caption" | "header" } | null,
 *   initialModel: TableModel,
 *   log?: Readonly<PluginLogApi> | null,
 *   nom: Readonly<NomHandlerViewContext>,
 *   onModelChange: (nextModel: TableModel) => void,
 * }} options Editor configuration and callbacks.
 * @returns {{ dispose: () => void, getFocusTarget: () => HTMLElement | null, syncExternalModel: (nextModel: TableModel, nextNom?: Readonly<NomHandlerViewContext> | null) => void }}
 */
export function mountTableEditorView(container, options) {
    const { clipboard = null, documentObject, log = null, onModelChange } = options;
    let activeNom = options.nom;
    let model = options.initialModel;
    let disposed = false;
    let showCaptionInput = model.caption.trim().length > 0;
    let showPasteDrawer = false;
    let suppressFocusOut = false;
    /** @type {OpenGripMenu | null} */
    let openMenu = null;
    /** @type {HTMLTextAreaElement | HTMLInputElement | null} */
    let activeInputElement = null;
    /** @type {HTMLButtonElement | null} */
    let addRowRailButton = null;
    /** @type {HTMLInputElement | null} */
    let captionInputElement = null;
    /** @type {HTMLButtonElement | null} */
    let captionToggleButton = null;
    /** @type {HTMLButtonElement | null} */
    let pasteToggleButton = null;
    /** @type {HTMLTableSectionElement | null} */
    let tbodyElement = null;
    /** @type {CellLocation} */
    let activeCell = resolveInitialCell(model, options.initialFocusHint ?? null);

    /** @type {Map<TableAlignment, HTMLButtonElement>} */
    const alignButtons = new Map();
    /** @type {Map<string, HTMLTableCellElement>} */
    const cellElements = new Map();
    /** @type {Map<number, HTMLButtonElement>} */
    const colGripButtons = new Map();
    /** @type {Map<number, HTMLButtonElement>} */
    const rowGripButtons = new Map();

    const root = documentObject.createElement("div");
    root.className = "table-editor-root";
    root.setAttribute("data-table-editor", "true");

    const toolbarHost = documentObject.createElement("div");
    toolbarHost.className = "table-editor-toolbar-host";
    const noticeHost = documentObject.createElement("div");
    noticeHost.className = "table-editor-notice";
    noticeHost.setAttribute("role", "status");
    noticeHost.hidden = true;
    const captionHost = documentObject.createElement("div");
    captionHost.className = "table-editor-caption-host";
    const pasteHost = documentObject.createElement("div");
    pasteHost.className = "table-editor-paste-host";
    const gridHost = documentObject.createElement("div");
    gridHost.className = "table-editor-grid-host";
    const menuHost = documentObject.createElement("div");
    menuHost.className = "table-editor-menu-host";

    const showEditorNotice = (message) => {
        if (disposed) {
            return;
        }
        const trimmed = typeof message === "string" ? message.trim() : "";
        noticeHost.textContent = trimmed;
        noticeHost.hidden = trimmed.length === 0;
    };

    root.append(toolbarHost, noticeHost, captionHost, pasteHost, gridHost, menuHost);
    root.addEventListener("focusout", (event) => {
        if (suppressFocusOut) {
            event.stopPropagation();
        }
    }, true);
    root.addEventListener("keydown", (event) => {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.key !== "Escape") {
            return;
        }
        if (openMenu !== null) {
            event.preventDefault();
            event.stopPropagation();
            closeGripMenu(true);
            return;
        }
        if (showPasteDrawer) {
            event.preventDefault();
            event.stopPropagation();
            closePasteDrawer(true);
        }
    });
    root.addEventListener("click", (event) => {
        if (openMenu === null) {
            return;
        }
        const target = /** @type {HTMLElement | null} */ (event.target);
        if (!target?.closest?.(".table-grip-menu, .table-grip-btn")) {
            closeGripMenu(true);
        }
    });
    container.replaceChildren(root);

    const runWithFocusGuard = (work) => {
        suppressFocusOut = true;
        try {
            work();
        } finally {
            suppressFocusOut = false;
        }
    };

    const applyColumnAlignmentInPlace = (colIndex, alignment) => {
        if (model.hasHeader) {
            const headerCell =
                cellElements.get(cellLocationKey({ col: colIndex, row: 0, section: "header" })) ??
                null;
            if (headerCell !== null) {
                headerCell.setAttribute("data-align", alignment);
                headerCell.classList.toggle("skit-tabular", alignment === "right");
            }
        }
        for (let rowIndex = 0; rowIndex < model.rows.length; rowIndex += 1) {
            const bodyCell =
                cellElements.get(cellLocationKey({ col: colIndex, row: rowIndex, section: "body" })) ??
                null;
            if (bodyCell !== null) {
                bodyCell.setAttribute("data-align", alignment);
                bodyCell.classList.toggle("skit-tabular", alignment === "right");
            }
        }
        if (
            activeInputElement !== null &&
            activeInputElement.tagName === "TEXTAREA" &&
            activeCell.section !== "caption" &&
            activeCell.col === colIndex
        ) {
            activeInputElement.setAttribute("data-align", alignment);
        }
    };

    const syncCaptionToggleState = () => {
        if (captionToggleButton === null) {
            return;
        }
        captionToggleButton.classList.toggle("is-active", showCaptionInput);
        captionToggleButton.setAttribute("aria-pressed", String(showCaptionInput));
    };

    /**
     * @param {CellLocation} location
     * @param {TableModel} sourceModel
     */
    const deactivateGridCellInPlace = (location, sourceModel) => {
        if (location.section === "caption") {
            return;
        }
        const cellNode = cellElements.get(cellLocationKey(location)) ?? null;
        if (cellNode === null) {
            return;
        }
        cellNode.classList.remove("table-editor-cell-active");
        cellNode.replaceChildren(
            buildCellPreview(
                documentObject,
                activeNom,
                location.section,
                location.col,
                readCellValue(sourceModel, location)
            )
        );
    };

    /**
     * @param {CellLocation} location
     * @returns {boolean}
     */
    const activateGridCellInPlace = (location) => {
        if (location.section === "caption") {
            activeInputElement = captionInputElement;
            return captionInputElement !== null;
        }
        const targetNode = cellElements.get(cellLocationKey(location)) ?? null;
        if (targetNode === null) {
            return false;
        }
        const nextTextarea = createActiveCellTextarea(
            location.section,
            location.row,
            location.col,
            readCellValue(model, location),
            model.align[location.col] ?? "left"
        );
        targetNode.classList.add("table-editor-cell-active");
        targetNode.replaceChildren(nextTextarea);
        activeInputElement = nextTextarea;
        return true;
    };

    /**
     * Inserts one body row incrementally without tearing down the table, toolbar, or untouched rows.
     * @param {TableModel} prevModel
     * @param {TableModel} nextModel
     * @param {number} insertIndex
     * @param {CellLocation} targetCell
     * @param {boolean} shouldFocus
     * @returns {boolean}
     */
    const patchInsertRowInPlace = (prevModel, nextModel, insertIndex, targetCell, shouldFocus) => {
        const colCount = getColumnCount(nextModel);
        if (
            tbodyElement === null ||
            tbodyElement.parentNode === null ||
            prevModel.hasHeader !== nextModel.hasHeader ||
            getColumnCount(prevModel) !== colCount ||
            prevModel.rows.length + 1 !== nextModel.rows.length ||
            tbodyElement.children.length !== prevModel.rows.length ||
            insertIndex < 0 ||
            insertIndex > prevModel.rows.length ||
            (targetCell.section === "caption" && captionInputElement === null)
        ) {
            return false;
        }

        const mountedTbody = tbodyElement;
        runWithFocusGuard(() => {
            openMenu = null;
            menuHost.replaceChildren();
            syncGripExpandedState();

            const prevActiveCell = { ...activeCell };
            const prevShiftedRow =
                prevActiveCell.section === "body" && prevActiveCell.row >= insertIndex
                    ? prevActiveCell.row + 1
                    : prevActiveCell.row;
            const keepsSameDomCell =
                prevActiveCell.section === targetCell.section &&
                prevActiveCell.col === targetCell.col &&
                (prevActiveCell.section !== "body" || prevShiftedRow === targetCell.row);

            if (!keepsSameDomCell) {
                deactivateGridCellInPlace(prevActiveCell, prevModel);
            }

            for (let oldRowIndex = prevModel.rows.length - 1; oldRowIndex >= insertIndex; oldRowIndex -= 1) {
                const newRowIndex = oldRowIndex + 1;
                const gripButton = rowGripButtons.get(oldRowIndex) ?? null;
                if (gripButton !== null) {
                    updateRowGripMetadata(gripButton, newRowIndex);
                    rowGripButtons.set(newRowIndex, gripButton);
                }
                for (let colIndex = 0; colIndex < colCount; colIndex += 1) {
                    const oldKey = cellLocationKey({ col: colIndex, row: oldRowIndex, section: "body" });
                    const newKey = cellLocationKey({ col: colIndex, row: newRowIndex, section: "body" });
                    const cellNode = cellElements.get(oldKey) ?? null;
                    if (cellNode !== null) {
                        cellNode.setAttribute("data-cell-row", String(newRowIndex));
                        cellElements.set(newKey, cellNode);
                    }
                }
            }

            if (
                keepsSameDomCell &&
                prevActiveCell.section === "body" &&
                prevActiveCell.row >= insertIndex &&
                activeInputElement !== null &&
                activeInputElement.tagName === "TEXTAREA"
            ) {
                activeInputElement.setAttribute(
                    "aria-label",
                    `Row ${prevShiftedRow + 1}, column ${targetCell.col + 1}`
                );
            }

            const newRowBundle = buildBodyRowElement(documentObject, {
                activeCell: keepsSameDomCell ? null : targetCell,
                cellElements,
                colCount,
                createActiveTextarea: createActiveCellTextarea,
                model: nextModel,
                nom: activeNom,
                openMenu,
                rowGripButtons,
                rowIndex: insertIndex,
            });
            insertChildAt(mountedTbody, newRowBundle.row, insertIndex);

            activeCell = targetCell;
            if (!keepsSameDomCell) {
                if (newRowBundle.activeTextarea !== null) {
                    activeInputElement = newRowBundle.activeTextarea;
                } else {
                    activateGridCellInPlace(targetCell);
                }
            }
            if (addRowRailButton !== null) {
                addRowRailButton.disabled = nextModel.rows.length >= MAX_TABLE_ROWS;
            }
            syncToolbarAlignmentState();
            registerFormatHandler();
            if (shouldFocus) {
                focusActiveInput();
            }
        });
        return true;
    };

    /**
     * Deletes one body row incrementally without tearing down the table, toolbar, or surviving rows.
     * @param {TableModel} prevModel
     * @param {TableModel} nextModel
     * @param {number} deletedRowIndex
     * @param {CellLocation} targetCell
     * @param {boolean} shouldFocus
     * @returns {boolean}
     */
    const patchDeleteRowInPlace = (prevModel, nextModel, deletedRowIndex, targetCell, shouldFocus) => {
        const colCount = getColumnCount(nextModel);
        if (
            tbodyElement === null ||
            tbodyElement.parentNode === null ||
            prevModel.hasHeader !== nextModel.hasHeader ||
            getColumnCount(prevModel) !== colCount ||
            prevModel.rows.length - 1 !== nextModel.rows.length ||
            tbodyElement.children.length !== prevModel.rows.length ||
            deletedRowIndex < 0 ||
            deletedRowIndex >= prevModel.rows.length ||
            (targetCell.section === "caption" && captionInputElement === null)
        ) {
            return false;
        }

        const mountedTbody = tbodyElement;
        runWithFocusGuard(() => {
            openMenu = null;
            menuHost.replaceChildren();
            syncGripExpandedState();

            const prevActiveCell = { ...activeCell };
            const prevWasDeleted =
                prevActiveCell.section === "body" && prevActiveCell.row === deletedRowIndex;
            const prevShiftedRow =
                prevActiveCell.section === "body" && prevActiveCell.row > deletedRowIndex
                    ? prevActiveCell.row - 1
                    : prevActiveCell.row;
            const keepsSameDomCell =
                !prevWasDeleted &&
                prevActiveCell.section === targetCell.section &&
                prevActiveCell.col === targetCell.col &&
                (prevActiveCell.section !== "body" || prevShiftedRow === targetCell.row);

            if (!keepsSameDomCell && !prevWasDeleted) {
                deactivateGridCellInPlace(prevActiveCell, prevModel);
            }

            mountedTbody.children[deletedRowIndex]?.remove();
            rowGripButtons.delete(deletedRowIndex);
            for (let colIndex = 0; colIndex < colCount; colIndex += 1) {
                cellElements.delete(
                    cellLocationKey({ col: colIndex, row: deletedRowIndex, section: "body" })
                );
            }

            for (let oldRowIndex = deletedRowIndex + 1; oldRowIndex < prevModel.rows.length; oldRowIndex += 1) {
                const newRowIndex = oldRowIndex - 1;
                const gripButton = rowGripButtons.get(oldRowIndex) ?? null;
                rowGripButtons.delete(oldRowIndex);
                if (gripButton !== null) {
                    updateRowGripMetadata(gripButton, newRowIndex);
                    rowGripButtons.set(newRowIndex, gripButton);
                }
                for (let colIndex = 0; colIndex < colCount; colIndex += 1) {
                    const oldKey = cellLocationKey({ col: colIndex, row: oldRowIndex, section: "body" });
                    const newKey = cellLocationKey({ col: colIndex, row: newRowIndex, section: "body" });
                    const cellNode = cellElements.get(oldKey) ?? null;
                    cellElements.delete(oldKey);
                    if (cellNode !== null) {
                        cellNode.setAttribute("data-cell-row", String(newRowIndex));
                        cellElements.set(newKey, cellNode);
                    }
                }
            }

            if (
                keepsSameDomCell &&
                prevActiveCell.section === "body" &&
                prevActiveCell.row > deletedRowIndex &&
                activeInputElement !== null &&
                activeInputElement.tagName === "TEXTAREA"
            ) {
                activeInputElement.setAttribute(
                    "aria-label",
                    `Row ${prevShiftedRow + 1}, column ${targetCell.col + 1}`
                );
            }

            activeCell = targetCell;
            if (!keepsSameDomCell) {
                activateGridCellInPlace(targetCell);
            }
            if (addRowRailButton !== null) {
                addRowRailButton.disabled = nextModel.rows.length >= MAX_TABLE_ROWS;
            }
            syncToolbarAlignmentState();
            registerFormatHandler();
            if (shouldFocus) {
                focusActiveInput();
            }
        });
        return true;
    };

    /**
     * @param {TableModel} nextModel
     * @param {CellLocation | null} [nextCell]
     * @param {boolean} [shouldRerender]
     * @param {TableCommitPatchHint | null} [patchHint]
     */
    const commitModelUpdate = (nextModel, nextCell = null, shouldRerender = true, patchHint = null) => {
        if (disposed) {
            return;
        }
        const prevModel = model;
        model = nextModel;
        const targetCell = clampCellLocation(model, nextCell ?? activeCell);
        onModelChange(model);
        if (!shouldRerender) {
            activeCell = targetCell;
            return;
        }
        if (patchHint !== null) {
            if (
                patchHint.kind === "align-column" &&
                prevModel.hasHeader === model.hasHeader &&
                getColumnCount(prevModel) === getColumnCount(model) &&
                prevModel.rows.length === model.rows.length &&
                patchHint.colIndex >= 0 &&
                patchHint.colIndex < getColumnCount(model)
            ) {
                activeCell = targetCell;
                runWithFocusGuard(() => {
                    applyColumnAlignmentInPlace(
                        patchHint.colIndex,
                        model.align[patchHint.colIndex] ?? "left"
                    );
                    syncToolbarAlignmentState();
                    focusActiveInput();
                });
                return;
            }
            if (
                patchHint.kind === "insert-row" &&
                patchInsertRowInPlace(prevModel, model, patchHint.rowIndex, targetCell, true)
            ) {
                return;
            }
            if (
                patchHint.kind === "delete-row" &&
                patchDeleteRowInPlace(prevModel, model, patchHint.rowIndex, targetCell, true)
            ) {
                return;
            }
        }
        activeCell = targetCell;
        renderAll(true);
    };

    const registerFormatHandler = () => {
        activeNom.onRegisterFormatHandler?.((formatKind) => {
            if (activeInputElement && !disposed) {
                activeNom.onApplyFormat?.(activeInputElement, formatKind);
            }
        });
    };

    const focusActiveInput = () => {
        if (disposed || !activeInputElement) {
            return;
        }
        activeInputElement.focus?.();
        if (activeInputElement.tagName === "TEXTAREA") {
            autoSizeTextarea(/** @type {HTMLTextAreaElement} */ (activeInputElement));
        }
        activeNom.onRegisterFocusTarget?.(activeInputElement);
    };

    const syncToolbarAlignmentState = () => {
        const currentAlign = model.align[activeCell.col] ?? "left";
        for (const [alignValue, button] of alignButtons.entries()) {
            button.classList.toggle("is-active", alignValue === currentAlign);
        }
    };

    const syncGripExpandedState = () => {
        for (const [colIndex, button] of colGripButtons.entries()) {
            button.setAttribute("aria-expanded", String(openMenu?.kind === "col" && openMenu.index === colIndex));
        }
        for (const [rowIndex, button] of rowGripButtons.entries()) {
            button.setAttribute("aria-expanded", String(openMenu?.kind === "row" && openMenu.index === rowIndex));
        }
    };

    const getGripTriggerButton = (targetMenu) =>
        targetMenu === null
            ? null
            : targetMenu.kind === "col"
              ? (colGripButtons.get(targetMenu.index) ?? null)
              : (rowGripButtons.get(targetMenu.index) ?? null);

    const closeGripMenu = (shouldRestoreFocus = false) => {
        const previousMenu = openMenu;
        openMenu = null;
        syncGripExpandedState();
        runWithFocusGuard(() => {
            if (shouldRestoreFocus) {
                const restoreTarget = activeInputElement ?? getGripTriggerButton(previousMenu);
                restoreTarget?.focus?.();
                activeNom.onRegisterFocusTarget?.(restoreTarget);
            }
            menuHost.replaceChildren();
        });
    };

    const openGripMenuOverlay = (nextMenu) => {
        if (disposed) {
            return;
        }
        if (showPasteDrawer) {
            closePasteDrawer(false);
        }
        openMenu = nextMenu;
        syncGripExpandedState();
        const colCount = getColumnCount(model);
        const triggerButton = getGripTriggerButton(nextMenu);
        const alignRight = nextMenu.kind === "col" && nextMenu.index === colCount - 1 && colCount > 1;
        const sharedMenuOptions = {
            activeCell,
            clipboard,
            getModel: () => model,
            isDisposed: () => disposed,
            log,
            onCloseMenu: closeGripMenu,
            /**
             * @param {TableModel} nextModel
             * @param {CellLocation | null} [nextCell]
             * @param {TableCommitPatchHint | null} [patchHint]
             */
            onCommitModel: (nextModel, nextCell = null, patchHint = null) => {
                showEditorNotice("");
                commitModelUpdate(nextModel, nextCell, true, patchHint);
            },
            onNotice: showEditorNotice,
        };
        const built =
            nextMenu.kind === "col"
                ? buildColumnGripMenu(documentObject, {
                      ...sharedMenuOptions,
                      colCount,
                      colIndex: nextMenu.index,
                      nom: activeNom,
                  })
                : buildRowGripMenu(documentObject, { ...sharedMenuOptions, rowIndex: nextMenu.index });

        runWithFocusGuard(() => {
            menuHost.replaceChildren(built.menu);
            positionGripMenu(built.menu, triggerButton, activeNom.globalObject, alignRight);
            const focusTarget = built.firstFocusableItem ?? triggerButton ?? activeInputElement;
            focusTarget?.focus?.();
            activeNom.onRegisterFocusTarget?.(focusTarget);
        });
    };

    const closePasteDrawer = (shouldRestoreFocus = false) => {
        showPasteDrawer = false;
        if (pasteToggleButton !== null) {
            pasteToggleButton.classList.remove("is-active");
            pasteToggleButton.setAttribute("aria-expanded", "false");
        }
        runWithFocusGuard(() => {
            if (shouldRestoreFocus) {
                const restoreTarget = activeInputElement ?? pasteToggleButton;
                restoreTarget?.focus?.();
                activeNom.onRegisterFocusTarget?.(restoreTarget);
            }
            pasteHost.replaceChildren();
        });
    };

    const openPasteDrawer = () => {
        if (disposed) {
            return;
        }
        if (openMenu !== null) {
            closeGripMenu(false);
        }
        showPasteDrawer = true;
        if (pasteToggleButton !== null) {
            pasteToggleButton.classList.add("is-active");
            pasteToggleButton.setAttribute("aria-expanded", "true");
        }
        runWithFocusGuard(() => {
            const drawerBundle = buildTablePasteDrawer(documentObject, {
                onClose: () => closePasteDrawer(true),
                onImport: (parsed) => {
                    showPasteDrawer = false;
                    commitModelUpdate(
                        { ...parsed, caption: model.caption, unknownMembers: model.unknownMembers },
                        parsed.hasHeader
                            ? { col: 0, row: 0, section: "header" }
                            : { col: 0, row: 0, section: "body" },
                        true
                    );
                },
            });
            pasteHost.replaceChildren(drawerBundle.drawer);
            drawerBundle.textarea.focus?.();
            activeNom.onRegisterFocusTarget?.(drawerBundle.textarea);
        });
    };

    const handleCellPaste = (event) => {
        const clipboardText = event.clipboardData?.getData?.("text/plain") ?? "";
        if (!isMarkdownTableText(clipboardText) || !isTableMostlyEmpty(model)) {
            return;
        }
        const parsed = parseMarkdownTable(clipboardText);
        if (parsed === null) {
            return;
        }
        event.preventDefault();
        openMenu = null;
        commitModelUpdate(
            { ...parsed, caption: model.caption, unknownMembers: model.unknownMembers },
            parsed.hasHeader ? { col: 0, row: 0, section: "header" } : { col: 0, row: 0, section: "body" },
            true
        );
    };

    const handleCellKeydown = (textarea, event) => {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey) {
            return;
        }
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            activeNom.onCommitInline?.();
            return;
        }
        const closeOpenMenu = () => {
            if (openMenu !== null) {
                closeGripMenu(false);
            }
        };
        if (event.key === "Tab") {
            event.preventDefault();
            closeOpenMenu();
            const move = resolveNextCellLocation(model, activeCell, Boolean(event.shiftKey));
            if (move.appendRow) {
                const insertIndex = model.rows.length;
                const updated = insertRow(model, insertIndex);
                commitModelUpdate(
                    updated,
                    { col: 0, row: updated.rows.length - 1, section: "body" },
                    true,
                    { kind: "insert-row", rowIndex: insertIndex }
                );
            } else if (move.nextCell !== null) {
                switchActiveCell({ ...activeCell }, move.nextCell);
            }
            return;
        }
        if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            closeOpenMenu();
            const move = resolveVerticalCellLocation(model, activeCell, 1, true);
            if (move.appendRow) {
                const insertIndex = model.rows.length;
                const updated = insertRow(model, insertIndex);
                commitModelUpdate(
                    updated,
                    { col: activeCell.col, row: updated.rows.length - 1, section: "body" },
                    true,
                    { kind: "insert-row", rowIndex: insertIndex }
                );
            } else if (move.nextCell !== null) {
                switchActiveCell({ ...activeCell }, move.nextCell);
            }
            return;
        }
        const value = textarea.value ?? "";
        const selectionStart = Number.isInteger(textarea.selectionStart) ? textarea.selectionStart : 0;
        const selectionEnd = Number.isInteger(textarea.selectionEnd) ? textarea.selectionEnd : selectionStart;
        if (event.key === "ArrowUp" && !event.shiftKey && !value.slice(0, selectionStart).includes("\n")) {
            event.preventDefault();
            closeOpenMenu();
            const move = resolveVerticalCellLocation(model, activeCell, -1, false);
            if (move.nextCell !== null) {
                switchActiveCell({ ...activeCell }, move.nextCell);
            }
            return;
        }
        if (event.key === "ArrowDown" && !event.shiftKey && !value.slice(selectionEnd).includes("\n")) {
            event.preventDefault();
            closeOpenMenu();
            const move = resolveVerticalCellLocation(model, activeCell, 1, false);
            if (move.nextCell !== null) {
                switchActiveCell({ ...activeCell }, move.nextCell);
            }
            return;
        }
        if (event.key === "ArrowLeft" && !event.shiftKey && selectionStart === 0 && selectionEnd === 0) {
            event.preventDefault();
            closeOpenMenu();
            if (activeCell.col > 0) {
                switchActiveCell({ ...activeCell }, { ...activeCell, col: activeCell.col - 1 });
            }
            return;
        }
        if (event.key === "ArrowRight" && !event.shiftKey && selectionStart === value.length && selectionEnd === value.length) {
            event.preventDefault();
            closeOpenMenu();
            if (activeCell.col + 1 < getColumnCount(model)) {
                switchActiveCell({ ...activeCell }, { ...activeCell, col: activeCell.col + 1 });
            }
        }
    };

    const createActiveCellTextarea = (section, rowIndex, colIndex, rawValue, alignment) =>
        buildCellTextareaElement(documentObject, {
            alignment,
            colIndex,
            nom: activeNom,
            onKeydown: handleCellKeydown,
            onPaste: handleCellPaste,
            onValueChange: (nextValue) => {
                if (activeCell.section === "caption") {
                    return;
                }
                model = setCellValue(model, activeCell.section, activeCell.row, activeCell.col, nextValue);
                onModelChange(model);
            },
            rawValue,
            rowIndex,
            section,
        });

    const mountCaptionRow = () => {
        const captionBundle = buildTableCaptionRow(documentObject, {
            caption: model.caption,
            onCommit: () => activeNom.onCommitInline?.(),
            onEnterGrid: () => {
                const prevCell = { ...activeCell };
                /** @type {CellLocation} */
                const nextCell = model.hasHeader
                    ? { col: 0, row: 0, section: "header" }
                    : { col: 0, row: 0, section: "body" };
                switchActiveCell(prevCell, nextCell);
            },
            onFocus: (input) => {
                runWithFocusGuard(() => {
                    if (activeCell.section !== "caption") {
                        const prevSection = activeCell.section;
                        const prevCell = { ...activeCell, section: prevSection };
                        activeCell = { ...activeCell, section: "caption" };
                        const prevNode = cellElements.get(cellLocationKey(prevCell)) ?? null;
                        if (prevNode !== null) {
                            prevNode.classList.remove("table-editor-cell-active");
                            prevNode.replaceChildren(
                                buildCellPreview(
                                    documentObject,
                                    activeNom,
                                    prevSection,
                                    prevCell.col,
                                    readCellValue(model, prevCell)
                                )
                            );
                        }
                    }
                    activeInputElement = input;
                    activeNom.onRegisterFocusTarget?.(input);
                    registerFormatHandler();
                });
            },
            onInput: (nextCaption) => {
                model = setCaption(model, nextCaption);
                onModelChange(model);
            },
        });
        captionInputElement = captionBundle.input;
        captionHost.replaceChildren(captionBundle.wrap);
    };

    /**
     * Swaps only the previous and next cell DOM interiors in place (plus toolbar alignment state)
     * instead of re-rendering the entire `rows * cols` table grid during keyboard or click navigation.
     * @param {CellLocation} prevCell Previously active cell location.
     * @param {CellLocation} nextCell Newly targeted cell location.
     */
    const switchActiveCell = (prevCell, nextCell) => {
        if (disposed) {
            return;
        }
        if (isSameCellLocation(prevCell, nextCell)) {
            focusActiveInput();
            return;
        }
        const prevNode = prevCell.section === "caption" ? null : (cellElements.get(cellLocationKey(prevCell)) ?? null);
        const nextNode = nextCell.section === "caption" ? null : (cellElements.get(cellLocationKey(nextCell)) ?? null);
        if (
            (prevCell.section !== "caption" && prevNode === null) ||
            (nextCell.section !== "caption" && nextNode === null) ||
            (nextCell.section === "caption" && captionInputElement === null)
        ) {
            activeCell = nextCell;
            renderAll(true);
            return;
        }
        runWithFocusGuard(() => {
            activeCell = nextCell;
            if (nextCell.section === "caption") {
                activeInputElement = captionInputElement;
                focusActiveInput();
            } else if (nextNode !== null) {
                const nextTextarea = createActiveCellTextarea(
                    nextCell.section,
                    nextCell.row,
                    nextCell.col,
                    readCellValue(model, nextCell),
                    model.align[nextCell.col] ?? "left"
                );
                nextNode.classList.add("table-editor-cell-active");
                nextNode.replaceChildren(nextTextarea);
                activeInputElement = nextTextarea;
                focusActiveInput();
            }
            if (prevNode !== null && prevCell.section !== "caption") {
                prevNode.classList.remove("table-editor-cell-active");
                prevNode.replaceChildren(
                    buildCellPreview(
                        documentObject,
                        activeNom,
                        prevCell.section,
                        prevCell.col,
                        readCellValue(model, prevCell)
                    )
                );
            }
            syncToolbarAlignmentState();
            registerFormatHandler();
        });
    };

    const renderAll = (shouldFocus) => {
        if (disposed) {
            return;
        }
        runWithFocusGuard(() => {
            activeInputElement = null;
            addRowRailButton = null;
            captionInputElement = null;
            captionToggleButton = null;
            tbodyElement = null;
            openMenu = null;
            menuHost.replaceChildren();
            activeCell = clampCellLocation(model, activeCell);

            const toolbarBundle = buildTableToolbar(documentObject, {
                activeAlign: model.align[activeCell.col] ?? "left",
                alignButtons,
                hasHeader: model.hasHeader,
                nom: activeNom,
                onAlign: (alignValue) => {
                    if (openMenu !== null) {
                        closeGripMenu(false);
                    }
                    commitModelUpdate(
                        setColumnAlignment(model, activeCell.col, alignValue),
                        null,
                        true,
                        { colIndex: activeCell.col, kind: "align-column" }
                    );
                },
                onCopyMarkdown: () => {
                    void activeNom.onCopyText?.(serializeMarkdownTable(model), "Markdown table");
                },
                onToggleCaption: () => {
                    if (openMenu !== null) {
                        closeGripMenu(false);
                    }
                    showCaptionInput = !showCaptionInput;
                    if (showCaptionInput) {
                        activeCell = { ...activeCell, section: "caption" };
                    } else if (model.caption.length > 0) {
                        commitModelUpdate(
                            setCaption(model, ""),
                            model.hasHeader ? { col: 0, row: 0, section: "header" } : { col: 0, row: 0, section: "body" },
                            true
                        );
                        return;
                    } else if (activeCell.section === "caption") {
                        activeCell = model.hasHeader
                            ? { col: 0, row: 0, section: "header" }
                            : { col: 0, row: 0, section: "body" };
                    }
                    renderAll(true);
                },
                onToggleHeader: () => {
                    if (openMenu !== null) {
                        closeGripMenu(false);
                    }
                    commitModelUpdate(toggleHeaderRow(model));
                },
                onTogglePaste: () => (showPasteDrawer ? closePasteDrawer(true) : openPasteDrawer()),
                showCaptionInput,
                showPasteDrawer,
            });
            captionToggleButton = toolbarBundle.captionToggleButton;
            pasteToggleButton = toolbarBundle.pasteToggleButton;
            toolbarHost.replaceChildren(toolbarBundle.toolbar);

            if (showCaptionInput) {
                mountCaptionRow();
                if (activeCell.section === "caption") {
                    activeInputElement = captionInputElement;
                }
            } else {
                captionHost.replaceChildren();
            }

            if (showPasteDrawer) {
                const drawerBundle = buildTablePasteDrawer(documentObject, {
                    onClose: () => closePasteDrawer(true),
                    onImport: (parsed) => {
                        showPasteDrawer = false;
                        commitModelUpdate(
                            { ...parsed, caption: model.caption, unknownMembers: model.unknownMembers },
                            parsed.hasHeader
                                ? { col: 0, row: 0, section: "header" }
                                : { col: 0, row: 0, section: "body" },
                            true
                        );
                    },
                });
                pasteHost.replaceChildren(drawerBundle.drawer);
            } else {
                pasteHost.replaceChildren();
            }

            const gridBundle = buildTableGrid(documentObject, {
                activeCell,
                cellElements,
                colGripButtons,
                createActiveTextarea: createActiveCellTextarea,
                getActiveCell: () => activeCell,
                model,
                nom: activeNom,
                onActivateCell: (location) => {
                    if (openMenu !== null) {
                        closeGripMenu(false);
                    }
                    switchActiveCell({ ...activeCell }, location);
                },
                onAddColumn: () => {
                    openMenu = null;
                    const columnCount = getColumnCount(model);
                    const updated = insertColumn(model, columnCount);
                    commitModelUpdate(
                        updated,
                        { col: columnCount, row: 0, section: updated.hasHeader ? "header" : "body" },
                        true
                    );
                },
                onAddRow: () => {
                    openMenu = null;
                    const insertIndex = model.rows.length;
                    const updated = insertRow(model, insertIndex);
                    commitModelUpdate(
                        updated,
                        { col: 0, row: updated.rows.length - 1, section: "body" },
                        true,
                        { kind: "insert-row", rowIndex: insertIndex }
                    );
                },
                onToggleColMenu: (colIndex) => {
                    if (openMenu?.kind === "col" && openMenu.index === colIndex) {
                        closeGripMenu(true);
                    } else {
                        openGripMenuOverlay({ index: colIndex, kind: "col" });
                    }
                },
                onToggleRowMenu: (rowIndex) => {
                    if (openMenu?.kind === "row" && openMenu.index === rowIndex) {
                        closeGripMenu(true);
                    } else {
                        openGripMenuOverlay({ index: rowIndex, kind: "row" });
                    }
                },
                openMenu,
                rowGripButtons,
            });
            addRowRailButton = gridBundle.addRowRailButton;
            tbodyElement = gridBundle.tbody;
            if (gridBundle.activeTextarea !== null) {
                activeInputElement = gridBundle.activeTextarea;
            }
            gridHost.replaceChildren(gridBundle.frame);

            registerFormatHandler();
            if (shouldFocus) {
                focusActiveInput();
            }
        });
    };

    renderAll(true);

    return {
        dispose() {
            disposed = true;
            activeInputElement = null;
            addRowRailButton = null;
            captionInputElement = null;
            captionToggleButton = null;
            pasteToggleButton = null;
            tbodyElement = null;
            openMenu = null;
            alignButtons.clear();
            cellElements.clear();
            colGripButtons.clear();
            rowGripButtons.clear();
        },
        getFocusTarget() {
            return activeInputElement;
        },
        syncExternalModel(nextModel, nextNom = null) {
            if (disposed) {
                return;
            }
            if (nextNom !== null) {
                activeNom = nextNom;
            }
            const prevModel = model;
            const prevColCount = getColumnCount(prevModel);
            const nextColCount = getColumnCount(nextModel);
            const activeElement = documentObject.activeElement ?? null;
            const editorHasFocus = activeElement !== null && root.contains(activeElement);
            const activeInputWasFocused =
                activeInputElement !== null && activeElement === activeInputElement;
            const captionInputWasFocused =
                captionInputElement !== null && activeElement === captionInputElement;

            model = nextModel;

            const structureUnchanged =
                prevModel.hasHeader === nextModel.hasHeader &&
                prevColCount === nextColCount &&
                prevModel.rows.length === nextModel.rows.length &&
                tbodyElement !== null &&
                tbodyElement.children.length === prevModel.rows.length;

            if (!structureUnchanged) {
                if (nextModel.caption.trim().length > 0) {
                    showCaptionInput = true;
                } else if (
                    prevModel.caption.trim().length > 0 &&
                    !captionInputWasFocused &&
                    activeCell.section !== "caption"
                ) {
                    showCaptionInput = false;
                }
                const prevSelectionStart = activeInputWasFocused
                    ? activeInputElement?.selectionStart ?? null
                    : null;
                const prevSelectionEnd = activeInputWasFocused
                    ? activeInputElement?.selectionEnd ?? null
                    : null;
                const prevActiveValue = activeInputWasFocused ? activeInputElement?.value ?? null : null;
                activeCell = clampCellLocation(model, activeCell);
                renderAll(editorHasFocus);
                if (
                    activeInputWasFocused &&
                    activeInputElement !== null &&
                    activeInputElement.value === prevActiveValue &&
                    Number.isInteger(prevSelectionStart) &&
                    Number.isInteger(prevSelectionEnd)
                ) {
                    activeInputElement.setSelectionRange?.(prevSelectionStart, prevSelectionEnd);
                }
                return;
            }

            runWithFocusGuard(() => {
                if (nextModel.caption.trim().length > 0) {
                    showCaptionInput = true;
                } else if (prevModel.caption.trim().length > 0 && !captionInputWasFocused) {
                    showCaptionInput = false;
                }
                syncCaptionToggleState();

                if (showCaptionInput) {
                    if (captionInputElement === null) {
                        mountCaptionRow();
                    } else if (!captionInputWasFocused && captionInputElement.value !== nextModel.caption) {
                        captionInputElement.value = nextModel.caption;
                    }
                } else if (captionInputElement !== null) {
                    if (activeCell.section === "caption") {
                        /** @type {CellLocation} */
                        const fallbackCell = model.hasHeader
                            ? { col: 0, row: 0, section: "header" }
                            : { col: 0, row: 0, section: "body" };
                        activeCell = clampCellLocation(model, fallbackCell);
                        activateGridCellInPlace(activeCell);
                        registerFormatHandler();
                    }
                    captionInputElement = null;
                    captionHost.replaceChildren();
                }

                for (let colIndex = 0; colIndex < nextColCount; colIndex += 1) {
                    const prevAlign = prevModel.align[colIndex] ?? "left";
                    const nextAlign = nextModel.align[colIndex] ?? "left";
                    if (prevAlign !== nextAlign) {
                        applyColumnAlignmentInPlace(colIndex, nextAlign);
                    }
                }
                syncToolbarAlignmentState();

                /**
                 * @param {"body" | "header"} section
                 * @param {number} rowIndex
                 * @param {number} colIndex
                 * @param {string} prevValue
                 * @param {string} nextValue
                 */
                const reconcileCell = (section, rowIndex, colIndex, prevValue, nextValue) => {
                    /** @type {CellLocation} */
                    const location = { col: colIndex, row: rowIndex, section };
                    if (isSameCellLocation(activeCell, location)) {
                        if (
                            !activeInputWasFocused &&
                            activeInputElement !== null &&
                            activeInputElement.value !== nextValue
                        ) {
                            activeInputElement.value = nextValue;
                            if (activeInputElement.tagName === "TEXTAREA") {
                                autoSizeTextarea(
                                    /** @type {HTMLTextAreaElement} */ (activeInputElement)
                                );
                            }
                        }
                        return;
                    }
                    if (nextValue !== prevValue) {
                        const cellNode = cellElements.get(cellLocationKey(location)) ?? null;
                        if (cellNode !== null) {
                            cellNode.replaceChildren(
                                buildCellPreview(documentObject, activeNom, section, colIndex, nextValue)
                            );
                        }
                    }
                };

                if (nextModel.hasHeader) {
                    for (let colIndex = 0; colIndex < nextColCount; colIndex += 1) {
                        reconcileCell(
                            "header",
                            0,
                            colIndex,
                            prevModel.header[colIndex] ?? "",
                            nextModel.header[colIndex] ?? ""
                        );
                    }
                }

                for (let rowIndex = 0; rowIndex < nextModel.rows.length; rowIndex += 1) {
                    const prevRow = prevModel.rows[rowIndex] ?? [];
                    const nextRow = nextModel.rows[rowIndex] ?? [];
                    for (let colIndex = 0; colIndex < nextColCount; colIndex += 1) {
                        reconcileCell(
                            "body",
                            rowIndex,
                            colIndex,
                            prevRow[colIndex] ?? "",
                            nextRow[colIndex] ?? ""
                        );
                    }
                }
            });
        },
    };
}

/**
 * Resizes an active cell `<textarea>` to fit multi-line content cleanly.
 * @param {HTMLTextAreaElement} textarea Active cell input.
 */
function autoSizeTextarea(textarea) {
    if (!textarea?.style) {
        return;
    }
    textarea.style.height = "auto";
    if (Number.isFinite(textarea.scrollHeight) && textarea.scrollHeight > 0) {
        textarea.style.height = `${textarea.scrollHeight}px`;
    }
}

/**
 * Builds one body `<tr>` with its row grip button and body cells, updating `cellElements` and
 * `rowGripButtons` without attaching per-cell event listeners.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   activeCell: CellLocation | null,
 *   cellElements: Map<string, HTMLTableCellElement>,
 *   colCount: number,
 *   createActiveTextarea: (section: "body" | "header", rowIndex: number, colIndex: number, rawValue: string, alignment: TableAlignment) => HTMLTextAreaElement,
 *   model: TableModel,
 *   nom: Readonly<NomHandlerViewContext>,
 *   openMenu: OpenGripMenu | null,
 *   rowGripButtons: Map<number, HTMLButtonElement>,
 *   rowIndex: number,
 * }} spec Row build options.
 * @returns {{ activeTextarea: HTMLTextAreaElement | null, row: HTMLTableRowElement }}
 */
function buildBodyRowElement(documentObject, spec) {
    const tr = documentObject.createElement("tr");
    tr.className = "table-editor-body-row";

    const rowGripTd = documentObject.createElement("td");
    rowGripTd.className = "table-editor-row-grip-cell";
    const rowGripButton = documentObject.createElement("button");
    rowGripButton.type = "button";
    rowGripButton.className = "table-grip-btn";
    rowGripButton.setAttribute("aria-haspopup", "menu");
    rowGripButton.setAttribute(
        "aria-expanded",
        String(spec.openMenu?.kind === "row" && spec.openMenu.index === spec.rowIndex)
    );
    rowGripButton.textContent = "\u22EE";
    updateRowGripMetadata(rowGripButton, spec.rowIndex);
    spec.rowGripButtons.set(spec.rowIndex, rowGripButton);
    rowGripTd.appendChild(rowGripButton);
    tr.appendChild(rowGripTd);

    /** @type {HTMLTextAreaElement | null} */
    let activeTextarea = null;
    const rowCells = spec.model.rows[spec.rowIndex] ?? [];
    for (let colIndex = 0; colIndex < spec.colCount; colIndex += 1) {
        const created = buildGridCellElement(documentObject, {
            activeCell: spec.activeCell,
            alignment: spec.model.align[colIndex] ?? "left",
            cellElements: spec.cellElements,
            colIndex,
            createActiveTextarea: spec.createActiveTextarea,
            nom: spec.nom,
            rawValue: rowCells[colIndex] ?? "",
            rowIndex: spec.rowIndex,
            section: "body",
        });
        if (created.activeTextarea !== null) {
            activeTextarea = created.activeTextarea;
        }
        tr.appendChild(created.cell);
    }
    return { activeTextarea, row: tr };
}

/**
 * Builds the non-active formatted cell preview container for one header or body cell.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<NomHandlerViewContext>} nom Host context.
 * @param {"body" | "header"} section Table section.
 * @param {number} colIndex Zero-based column index.
 * @param {string} rawValue Raw inline cell string.
 * @returns {HTMLDivElement}
 */
function buildCellPreview(documentObject, nom, section, colIndex, rawValue) {
    const preview = documentObject.createElement("div");
    preview.className = "table-editor-cell-preview";
    if (rawValue.length > 0) {
        appendRenderedCellText(documentObject, nom, preview, rawValue);
    } else {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "table-cell-empty-hint";
        placeholder.textContent = section === "header" ? `Column ${colIndex + 1}` : "\u00A0";
        preview.appendChild(placeholder);
    }
    return preview;
}

/**
 * Creates the active cell `<textarea>` bound to model input, inline autocomplete, paste, and keys.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   alignment: TableAlignment,
 *   colIndex: number,
 *   nom: Readonly<NomHandlerViewContext>,
 *   onKeydown: (textarea: HTMLTextAreaElement, event: KeyboardEvent) => void,
 *   onPaste: (event: ClipboardEvent) => void,
 *   onValueChange: (nextValue: string) => void,
 *   rawValue: string,
 *   rowIndex: number,
 *   section: "body" | "header",
 * }} spec Active cell textarea options.
 * @returns {HTMLTextAreaElement}
 */
function buildCellTextareaElement(documentObject, spec) {
    const textarea = documentObject.createElement("textarea");
    textarea.className = "table-editor-cell-input";
    textarea.rows = 1;
    textarea.value = spec.rawValue;
    textarea.placeholder = spec.section === "header" ? `Column ${spec.colIndex + 1}` : "";
    textarea.setAttribute(
        "aria-label",
        spec.section === "header"
            ? `Header column ${spec.colIndex + 1}`
            : `Row ${spec.rowIndex + 1}, column ${spec.colIndex + 1}`
    );
    textarea.setAttribute("data-table-cell-input", "true");
    textarea.setAttribute("data-align", spec.alignment);

    const applyValue = (nextValue) => {
        spec.onValueChange(nextValue);
        autoSizeTextarea(textarea);
    };
    textarea.addEventListener("input", () => applyValue(textarea.value));
    textarea.addEventListener("keydown", (event) => spec.onKeydown(textarea, event));
    textarea.addEventListener("paste", spec.onPaste);
    spec.nom.registerInlineField?.(textarea, (nextValue) => applyValue(nextValue));
    return textarea;
}

/**
 * Creates a focus-safe compact toolbar button inside the table editor.
 * @param {Document} documentObject DOM document factory.
 * @param {{ active?: boolean, ariaLabel?: string, icon?: SVGElement | null, label?: string, onClick: () => void, primary?: boolean, title?: string }} spec Button spec.
 * @returns {HTMLButtonElement}
 */
function buildEditorToolbarButton(documentObject, spec) {
    const button = documentObject.createElement("button");
    button.type = "button";
    const classes = ["btn", "btn-xs", spec.primary ? "btn-primary" : "btn-ghost", "table-editor-btn"];
    if (spec.active) {
        classes.push("is-active");
    }
    button.className = classes.join(" ");
    if (spec.title) {
        button.title = spec.title;
    }
    if (spec.ariaLabel) {
        button.setAttribute("aria-label", spec.ariaLabel);
    }
    if (spec.icon) {
        button.appendChild(spec.icon);
    }
    if (spec.label) {
        const span = documentObject.createElement("span");
        span.textContent = spec.label;
        button.appendChild(span);
    }
    guardMouseDown(button);
    button.addEventListener("click", (event) => {
        event.stopPropagation();
        spec.onClick();
    });
    return button;
}

/**
 * Builds one header or body grid cell without attaching per-cell click/mousedown closures.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   activeCell: CellLocation | null,
 *   alignment: TableAlignment,
 *   cellElements: Map<string, HTMLTableCellElement>,
 *   colIndex: number,
 *   createActiveTextarea: (section: "body" | "header", rowIndex: number, colIndex: number, rawValue: string, alignment: TableAlignment) => HTMLTextAreaElement,
 *   nom: Readonly<NomHandlerViewContext>,
 *   rawValue: string,
 *   rowIndex: number,
 *   section: "body" | "header",
 * }} spec Cell build options.
 * @returns {{ activeTextarea: HTMLTextAreaElement | null, cell: HTMLTableCellElement }}
 */
function buildGridCellElement(documentObject, spec) {
    const cell = /** @type {HTMLTableCellElement} */ (
        documentObject.createElement(spec.section === "header" ? "th" : "td")
    );
    /** @type {CellLocation} */
    const location = { col: spec.colIndex, row: spec.rowIndex, section: spec.section };
    const isActive = spec.activeCell !== null && isSameCellLocation(spec.activeCell, location);
    cell.className = isActive ? "table-editor-cell table-editor-cell-active" : "table-editor-cell";
    if (spec.alignment === "right") {
        cell.classList.add("skit-tabular");
    }
    cell.setAttribute("data-align", spec.alignment);
    cell.setAttribute("data-cell-section", spec.section);
    cell.setAttribute("data-cell-row", String(spec.rowIndex));
    cell.setAttribute("data-cell-col", String(spec.colIndex));
    cell.tabIndex = -1;

    /** @type {HTMLTextAreaElement | null} */
    let activeTextarea = null;
    if (isActive) {
        activeTextarea = spec.createActiveTextarea(
            spec.section,
            spec.rowIndex,
            spec.colIndex,
            spec.rawValue,
            spec.alignment
        );
        cell.appendChild(activeTextarea);
    } else {
        cell.appendChild(
            buildCellPreview(documentObject, spec.nom, spec.section, spec.colIndex, spec.rawValue)
        );
    }
    spec.cellElements.set(cellLocationKey(location), cell);
    return { activeTextarea, cell };
}

/**
 * Builds the optional table caption input row.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   caption: string,
 *   onCommit: () => void,
 *   onEnterGrid: () => void,
 *   onFocus: (input: HTMLInputElement) => void,
 *   onInput: (nextCaption: string) => void,
 * }} spec Caption row bindings.
 * @returns {{ input: HTMLInputElement, wrap: HTMLDivElement }}
 */
function buildTableCaptionRow(documentObject, spec) {
    const wrap = documentObject.createElement("div");
    wrap.className = "table-editor-caption-row";
    const input = documentObject.createElement("input");
    input.type = "text";
    input.className = "text-input table-editor-caption-input";
    input.placeholder = "Table caption (optional)...";
    input.setAttribute("aria-label", "Table caption");
    input.value = spec.caption;
    input.addEventListener("focus", () => spec.onFocus(input));
    input.addEventListener("input", () => spec.onInput(input.value));
    input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            spec.onCommit();
        } else if (event.key === "Enter") {
            event.preventDefault();
            spec.onEnterGrid();
        }
    });
    wrap.appendChild(input);
    return { input, wrap };
}

/**
 * Builds the editable table grid, grip buttons, and edge `+` rails, populating live lookup maps.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   activeCell: CellLocation,
 *   cellElements: Map<string, HTMLTableCellElement>,
 *   colGripButtons: Map<number, HTMLButtonElement>,
 *   createActiveTextarea: (section: "body" | "header", rowIndex: number, colIndex: number, rawValue: string, alignment: TableAlignment) => HTMLTextAreaElement,
 *   getActiveCell: () => CellLocation,
 *   model: TableModel,
 *   nom: Readonly<NomHandlerViewContext>,
 *   onActivateCell: (location: CellLocation) => void,
 *   onAddColumn: () => void,
 *   onAddRow: () => void,
 *   onToggleColMenu: (colIndex: number) => void,
 *   onToggleRowMenu: (rowIndex: number) => void,
 *   openMenu: OpenGripMenu | null,
 *   rowGripButtons: Map<number, HTMLButtonElement>,
 * }} spec Grid build bindings.
 * @returns {{ activeTextarea: HTMLTextAreaElement | null, addRowRailButton: HTMLButtonElement, frame: HTMLDivElement, tbody: HTMLTableSectionElement }}
 */
function buildTableGrid(documentObject, spec) {
    spec.cellElements.clear();
    spec.colGripButtons.clear();
    spec.rowGripButtons.clear();

    const colCount = getColumnCount(spec.model);
    /** @type {HTMLTextAreaElement | null} */
    let activeTextarea = null;

    const frame = documentObject.createElement("div");
    frame.className = "table-editor-canvas-wrap";
    const topRow = documentObject.createElement("div");
    topRow.className = "table-editor-top-band";
    const scrollWrap = documentObject.createElement("div");
    scrollWrap.className = "table-editor-scroll";
    const table = documentObject.createElement("table");
    table.className = "table-editor-table";

    table.addEventListener("mousedown", (event) => {
        const targetElement = resolveEventTargetElement(event.target);
        const gripButton = targetElement?.closest?.(".table-grip-btn") ?? null;
        if (gripButton !== null && table.contains(gripButton)) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }
        const location = resolveGridCellLocation(table, targetElement);
        if (location !== null && !isSameCellLocation(spec.getActiveCell(), location)) {
            event.preventDefault();
        }
    });
    table.addEventListener("click", (event) => {
        const targetElement = resolveEventTargetElement(event.target);
        const gripButton = targetElement?.closest?.(".table-grip-btn") ?? null;
        if (gripButton !== null && table.contains(gripButton)) {
            const colGripRaw = gripButton.getAttribute("data-col-grip");
            if (colGripRaw !== null) {
                const colIndex = Number.parseInt(colGripRaw, 10);
                if (Number.isInteger(colIndex)) {
                    event.stopPropagation();
                    spec.onToggleColMenu(colIndex);
                }
                return;
            }
            const rowGripRaw = gripButton.getAttribute("data-row-grip");
            if (rowGripRaw !== null) {
                const rowIndex = Number.parseInt(rowGripRaw, 10);
                if (Number.isInteger(rowIndex)) {
                    event.stopPropagation();
                    spec.onToggleRowMenu(rowIndex);
                }
                return;
            }
        }
        const location = resolveGridCellLocation(table, targetElement);
        if (location === null || isSameCellLocation(spec.getActiveCell(), location)) {
            return;
        }
        event.stopPropagation();
        spec.onActivateCell(location);
    });

    const thead = documentObject.createElement("thead");
    const gripRow = documentObject.createElement("tr");
    gripRow.className = "table-editor-col-grips";
    const cornerTh = documentObject.createElement("th");
    cornerTh.className = "table-editor-corner-cell";
    gripRow.appendChild(cornerTh);

    for (let col = 0; col < colCount; col += 1) {
        const th = documentObject.createElement("th");
        th.className = "table-editor-col-grip-cell";
        const gripButton = documentObject.createElement("button");
        gripButton.type = "button";
        gripButton.className = "table-grip-btn";
        gripButton.title = `Column ${col + 1} options`;
        gripButton.setAttribute("aria-label", `Column ${col + 1} options`);
        gripButton.setAttribute("aria-haspopup", "menu");
        gripButton.setAttribute(
            "aria-expanded",
            String(spec.openMenu?.kind === "col" && spec.openMenu.index === col)
        );
        gripButton.setAttribute("data-col-grip", String(col));
        gripButton.textContent = "\u22EF";
        spec.colGripButtons.set(col, gripButton);
        th.appendChild(gripButton);
        gripRow.appendChild(th);
    }
    thead.appendChild(gripRow);

    if (spec.model.hasHeader) {
        const headerRow = documentObject.createElement("tr");
        headerRow.className = "table-editor-header-row";
        const headerSpacer = documentObject.createElement("th");
        headerSpacer.className = "table-editor-row-grip-cell table-editor-header-badge-cell";
        headerSpacer.textContent = "H";
        headerSpacer.title = "Header row";
        headerRow.appendChild(headerSpacer);

        for (let col = 0; col < colCount; col += 1) {
            const created = buildGridCellElement(documentObject, {
                activeCell: spec.activeCell,
                alignment: spec.model.align[col] ?? "left",
                cellElements: spec.cellElements,
                colIndex: col,
                createActiveTextarea: spec.createActiveTextarea,
                nom: spec.nom,
                rawValue: spec.model.header[col] ?? "",
                rowIndex: 0,
                section: "header",
            });
            if (created.activeTextarea !== null) {
                activeTextarea = created.activeTextarea;
            }
            headerRow.appendChild(created.cell);
        }
        thead.appendChild(headerRow);
    }
    table.appendChild(thead);

    const tbody = documentObject.createElement("tbody");
    for (let rowIndex = 0; rowIndex < spec.model.rows.length; rowIndex += 1) {
        const rowBundle = buildBodyRowElement(documentObject, {
            activeCell: spec.activeCell,
            cellElements: spec.cellElements,
            colCount,
            createActiveTextarea: spec.createActiveTextarea,
            model: spec.model,
            nom: spec.nom,
            openMenu: spec.openMenu,
            rowGripButtons: spec.rowGripButtons,
            rowIndex,
        });
        if (rowBundle.activeTextarea !== null) {
            activeTextarea = rowBundle.activeTextarea;
        }
        tbody.appendChild(rowBundle.row);
    }
    table.appendChild(tbody);
    scrollWrap.appendChild(table);

    const addColRail = documentObject.createElement("button");
    addColRail.type = "button";
    addColRail.className = "table-add-col-rail";
    addColRail.textContent = "+";
    addColRail.title = "Add column";
    addColRail.setAttribute("aria-label", "Add column");
    addColRail.setAttribute("data-table-action", "add-column");
    addColRail.disabled = colCount >= MAX_TABLE_COLUMNS;
    guardMouseDown(addColRail);
    addColRail.addEventListener("click", (event) => {
        event.stopPropagation();
        spec.onAddColumn();
    });
    topRow.append(scrollWrap, addColRail);

    const addRowRail = documentObject.createElement("button");
    addRowRail.type = "button";
    addRowRail.className = "table-add-row-rail";
    addRowRail.textContent = "+ Add row";
    addRowRail.title = "Add row";
    addRowRail.setAttribute("aria-label", "Add row");
    addRowRail.setAttribute("data-table-action", "add-row");
    addRowRail.disabled = spec.model.rows.length >= MAX_TABLE_ROWS;
    guardMouseDown(addRowRail);
    addRowRail.addEventListener("click", (event) => {
        event.stopPropagation();
        spec.onAddRow();
    });

    frame.append(topRow, addRowRail);
    return { activeTextarea, addRowRailButton: addRowRail, frame, tbody };
}

/**
 * Builds the Markdown pipe-table import drawer.
 * @param {Document} documentObject DOM document factory.
 * @param {{ onClose: () => void, onImport: (parsed: TableModel) => void }} spec Drawer callbacks.
 * @returns {{ drawer: HTMLDivElement, textarea: HTMLTextAreaElement }}
 */
function buildTablePasteDrawer(documentObject, spec) {
    const drawer = documentObject.createElement("div");
    drawer.className = "table-editor-paste-drawer";
    const textarea = documentObject.createElement("textarea");
    textarea.className = "text-input table-editor-paste-textarea";
    textarea.rows = 4;
    textarea.placeholder = "| Column A | Column B |\n| :--- | ---: |\n| Value 1 | 42 |";
    textarea.setAttribute("aria-label", "Paste Markdown table");

    const errorNote = documentObject.createElement("span");
    errorNote.className = "table-editor-paste-error";

    const actions = documentObject.createElement("div");
    actions.className = "table-editor-paste-actions";

    const applyButton = buildEditorToolbarButton(documentObject, {
        label: "Import table",
        onClick: () => {
            const parsed = parseMarkdownTable(textarea.value);
            if (parsed === null) {
                errorNote.textContent = "Paste a valid Markdown pipe table with a separator row.";
                return;
            }
            spec.onImport(parsed);
        },
        primary: true,
    });
    applyButton.setAttribute("data-table-action", "apply-markdown-paste");

    const closeButton = buildEditorToolbarButton(documentObject, {
        label: "Close",
        onClick: spec.onClose,
    });

    actions.append(errorNote, closeButton, applyButton);
    drawer.append(textarea, actions);
    return { drawer, textarea };
}

/**
 * Builds the top table editor toolbar and populates `spec.alignButtons`.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   activeAlign: TableAlignment,
 *   alignButtons: Map<TableAlignment, HTMLButtonElement>,
 *   hasHeader: boolean,
 *   nom: Readonly<NomHandlerViewContext>,
 *   onAlign: (alignment: TableAlignment) => void,
 *   onCopyMarkdown: () => void,
 *   onToggleCaption: () => void,
 *   onToggleHeader: () => void,
 *   onTogglePaste: () => void,
 *   showCaptionInput: boolean,
 *   showPasteDrawer: boolean,
 * }} spec Toolbar bindings.
 * @returns {{ captionToggleButton: HTMLButtonElement, pasteToggleButton: HTMLButtonElement, toolbar: HTMLDivElement }}
 */
function buildTableToolbar(documentObject, spec) {
    spec.alignButtons.clear();
    const toolbar = documentObject.createElement("div");
    toolbar.className = "table-editor-toolbar";

    const leftGroup = documentObject.createElement("div");
    leftGroup.className = "table-editor-toolbar-group";
    const alignGroup = documentObject.createElement("div");
    alignGroup.className = "table-editor-align-group";
    alignGroup.setAttribute("role", "group");
    alignGroup.setAttribute("aria-label", "Column alignment");

    for (const [alignValue, iconName, label] of /** @type {const} */ ([
        ["left", "align-left", "Align left"],
        ["center", "align-center", "Align center"],
        ["right", "align-right", "Align right"],
    ])) {
        const button = buildEditorToolbarButton(documentObject, {
            active: spec.activeAlign === alignValue,
            ariaLabel: label,
            icon: createOptionalIcon(spec.nom, iconName),
            onClick: () => spec.onAlign(alignValue),
            title: label,
        });
        button.setAttribute("data-table-align", alignValue);
        spec.alignButtons.set(alignValue, button);
        alignGroup.appendChild(button);
    }
    leftGroup.appendChild(alignGroup);

    const headerToggle = buildEditorToolbarButton(documentObject, {
        active: spec.hasHeader,
        label: "Header row",
        onClick: spec.onToggleHeader,
        title: "Toggle optional header row",
    });
    headerToggle.setAttribute("data-table-action", "toggle-header");
    headerToggle.setAttribute("aria-pressed", String(spec.hasHeader));
    leftGroup.appendChild(headerToggle);

    const captionToggle = buildEditorToolbarButton(documentObject, {
        active: spec.showCaptionInput,
        label: "Caption",
        onClick: spec.onToggleCaption,
        title: "Toggle optional table caption",
    });
    captionToggle.setAttribute("data-table-action", "toggle-caption");
    captionToggle.setAttribute("aria-pressed", String(spec.showCaptionInput));
    leftGroup.appendChild(captionToggle);

    const rightGroup = documentObject.createElement("div");
    rightGroup.className = "table-editor-toolbar-group";

    const pasteToggleButton = buildEditorToolbarButton(documentObject, {
        active: spec.showPasteDrawer,
        label: "Paste Markdown",
        onClick: spec.onTogglePaste,
        title: "Import a Markdown pipe table",
    });
    pasteToggleButton.setAttribute("data-table-action", "toggle-paste");
    pasteToggleButton.setAttribute("aria-expanded", String(spec.showPasteDrawer));
    rightGroup.appendChild(pasteToggleButton);

    const copyButton = buildEditorToolbarButton(documentObject, {
        icon: createOptionalIcon(spec.nom, "copy"),
        label: "Copy Markdown",
        onClick: spec.onCopyMarkdown,
        title: "Copy as Markdown table",
    });
    copyButton.setAttribute("data-table-action", "copy-markdown");
    rightGroup.appendChild(copyButton);

    toolbar.append(leftGroup, rightGroup);
    return { captionToggleButton: captionToggle, pasteToggleButton, toolbar };
}

/**
 * Produces a stable map key for a header or body cell location.
 * @param {CellLocation} location Target cell location.
 * @returns {string}
 */
function cellLocationKey(location) {
    return location.section === "header"
        ? `header:0:${location.col}`
        : `${location.section}:${location.row}:${location.col}`;
}

/**
 * Clamps a cell location cleanly inside the active dimensions of `model`.
 * @param {TableModel} model Table model.
 * @param {CellLocation} candidate Candidate cell location.
 * @returns {CellLocation}
 */
function clampCellLocation(model, candidate) {
    const colCount = getColumnCount(model);
    const clampedCol = Math.max(0, Math.min(colCount - 1, candidate.col));
    if (candidate.section === "caption") {
        return { col: clampedCol, row: 0, section: "caption" };
    }
    if (candidate.section === "header") {
        return model.hasHeader
            ? { col: clampedCol, row: 0, section: "header" }
            : {
                  col: clampedCol,
                  row: Math.max(0, Math.min(Math.max(0, model.rows.length - 1), candidate.row)),
                  section: "body",
              };
    }
    if (model.rows.length === 0) {
        return model.hasHeader
            ? { col: clampedCol, row: 0, section: "header" }
            : { col: clampedCol, row: 0, section: "body" };
    }
    return {
        col: clampedCol,
        row: Math.max(0, Math.min(model.rows.length - 1, candidate.row)),
        section: "body",
    };
}

/**
 * Safely creates a monochrome Shell SVG icon when `nom.createIcon` is available.
 * @param {Readonly<NomHandlerViewContext>} nom Host context.
 * @param {string} iconName Icon key.
 * @returns {SVGElement | null}
 */
function createOptionalIcon(nom, iconName) {
    return typeof nom.createIcon === "function" ? nom.createIcon(iconName, "table-btn-icon") : null;
}

/**
 * Inserts `child` at `index` inside `parent`, using `insertBefore` in real DOM and preserving
 * existing element identities in minimal mock DOM harnesses.
 * @param {HTMLElement} parent Container element.
 * @param {HTMLElement} child New child element.
 * @param {number} index Zero-based target index.
 */
function insertChildAt(parent, child, index) {
    const referenceNode = parent.children[index] ?? null;
    if (referenceNode === null) {
        parent.appendChild(child);
        return;
    }
    if (typeof parent.insertBefore === "function") {
        parent.insertBefore(child, referenceNode);
        return;
    }
    const ordered = [...parent.children];
    ordered.splice(index, 0, child);
    parent.replaceChildren(...ordered);
}

/**
 * Returns true when two cell locations address the same cell.
 * @param {CellLocation} left First location.
 * @param {CellLocation} right Second location.
 * @returns {boolean}
 */
function isSameCellLocation(left, right) {
    return (
        left.section === right.section &&
        left.col === right.col &&
        (left.section !== "body" || left.row === right.row)
    );
}

/**
 * Returns true when every header and body cell in `model` is currently blank.
 * @param {TableModel} model Table model.
 * @returns {boolean}
 */
function isTableMostlyEmpty(model) {
    if (model.hasHeader && model.header.some((cell) => cell.trim().length > 0)) {
        return false;
    }
    for (const row of model.rows) {
        if (row.some((cell) => cell.trim().length > 0)) {
            return false;
        }
    }
    return true;
}

/**
 * Reads the current raw text string for `location` from `model`.
 * @param {TableModel} model Current table model.
 * @param {CellLocation} location Header or body cell location.
 * @returns {string}
 */
function readCellValue(model, location) {
    if (location.section === "header") {
        return model.header[location.col] ?? "";
    }
    if (location.section === "body") {
        return model.rows[location.row]?.[location.col] ?? "";
    }
    return model.caption;
}

/**
 * Resolves the nearest element node for a DOM event target (unwrapping text nodes cleanly).
 * @param {EventTarget | null} target Event target.
 * @returns {HTMLElement | null}
 */
function resolveEventTargetElement(target) {
    if (!target || typeof target !== "object") {
        return null;
    }
    const candidate = /** @type {Node} */ (target);
    if (candidate.nodeType === 1) {
        return /** @type {HTMLElement} */ (candidate);
    }
    return candidate.parentElement ?? null;
}

/**
 * Resolves the `(section, row, col)` grid cell location from a delegated event inside `table`.
 * @param {HTMLTableElement} table Delegated table element.
 * @param {HTMLElement | null} targetElement Event target element.
 * @returns {CellLocation | null}
 */
function resolveGridCellLocation(table, targetElement) {
    const cell = targetElement?.closest?.(".table-editor-cell") ?? null;
    if (cell === null || !table.contains(cell)) {
        return null;
    }
    const section = cell.getAttribute("data-cell-section");
    const row = Number.parseInt(cell.getAttribute("data-cell-row") ?? "", 10);
    const col = Number.parseInt(cell.getAttribute("data-cell-col") ?? "", 10);
    if (
        (section !== "header" && section !== "body") ||
        !Number.isInteger(row) ||
        !Number.isInteger(col)
    ) {
        return null;
    }
    return { col, row, section };
}

/**
 * Resolves the initial active cell from optional resting click `focusHint`.
 * @param {TableModel} model Table model.
 * @param {{ col?: number, row?: number, section?: "body" | "caption" | "header" } | null} focusHint Focus hint.
 * @returns {CellLocation}
 */
function resolveInitialCell(model, focusHint) {
    const colCount = getColumnCount(model);
    if (focusHint && typeof focusHint === "object") {
        const col = Number.isInteger(focusHint.col)
            ? Math.max(0, Math.min(colCount - 1, /** @type {number} */ (focusHint.col)))
            : 0;
        const row = Number.isInteger(focusHint.row)
            ? Math.max(
                  0,
                  Math.min(Math.max(0, model.rows.length - 1), /** @type {number} */ (focusHint.row))
              )
            : 0;
        if (focusHint.section === "caption") {
            return { col: 0, row: 0, section: "caption" };
        }
        if (focusHint.section === "header" && model.hasHeader) {
            return { col, row: 0, section: "header" };
        }
        if (focusHint.section === "body" && model.rows.length > 0) {
            return { col, row, section: "body" };
        }
    }
    return model.hasHeader
        ? { col: 0, row: 0, section: "header" }
        : { col: 0, row: 0, section: "body" };
}

/**
 * Computes the next/previous cell for `Tab`/`Shift+Tab` navigation, flagging row append at end.
 * @param {TableModel} model Table model.
 * @param {CellLocation} activeCell Current cell location.
 * @param {boolean} reverse True for `Shift+Tab`.
 * @returns {{ appendRow: boolean, nextCell: CellLocation | null }}
 */
function resolveNextCellLocation(model, activeCell, reverse) {
    const colCount = getColumnCount(model);
    const hasHeader = model.hasHeader;
    if (activeCell.section === "caption") {
        return {
            appendRow: false,
            nextCell: hasHeader ? { col: 0, row: 0, section: "header" } : { col: 0, row: 0, section: "body" },
        };
    }
    const totalVisualRows = (hasHeader ? 1 : 0) + model.rows.length;
    const currentVisualRow =
        activeCell.section === "header" ? 0 : (hasHeader ? 1 : 0) + activeCell.row;
    const nextFlat = currentVisualRow * colCount + activeCell.col + (reverse ? -1 : 1);
    const totalCells = Math.max(1, totalVisualRows * colCount);
    if (nextFlat < 0) {
        return { appendRow: false, nextCell: null };
    }
    if (nextFlat >= totalCells) {
        return { appendRow: !reverse && model.rows.length < MAX_TABLE_ROWS, nextCell: null };
    }
    const nextVisualRow = Math.floor(nextFlat / colCount);
    const nextCol = nextFlat % colCount;
    return {
        appendRow: false,
        nextCell:
            hasHeader && nextVisualRow === 0
                ? { col: nextCol, row: 0, section: "header" }
                : { col: nextCol, row: nextVisualRow - (hasHeader ? 1 : 0), section: "body" },
    };
}

/**
 * Computes the vertically adjacent cell for `Enter`/`ArrowUp`/`ArrowDown` navigation.
 * @param {TableModel} model Table model.
 * @param {CellLocation} activeCell Current cell location.
 * @param {number} delta Row step (`-1` or `1`).
 * @param {boolean} createRowAtEnd True to append a new body row past the last row.
 * @returns {{ appendRow: boolean, nextCell: CellLocation | null }}
 */
function resolveVerticalCellLocation(model, activeCell, delta, createRowAtEnd) {
    const hasHeader = model.hasHeader;
    const currentVisualRow =
        activeCell.section === "header" ? 0 : (hasHeader ? 1 : 0) + activeCell.row;
    const nextVisualRow = currentVisualRow + delta;
    const maxVisualRow = (hasHeader ? 1 : 0) + model.rows.length - 1;
    if (nextVisualRow < 0) {
        return { appendRow: false, nextCell: null };
    }
    if (nextVisualRow > maxVisualRow) {
        return { appendRow: createRowAtEnd && model.rows.length < MAX_TABLE_ROWS, nextCell: null };
    }
    return {
        appendRow: false,
        nextCell:
            hasHeader && nextVisualRow === 0
                ? { col: activeCell.col, row: 0, section: "header" }
                : { col: activeCell.col, row: nextVisualRow - (hasHeader ? 1 : 0), section: "body" },
    };
}

/**
 * Synchronizes row grip button attributes and accessible labels after row index shifts.
 * @param {HTMLButtonElement} button Row grip trigger button.
 * @param {number} rowIndex Zero-based body row index.
 */
function updateRowGripMetadata(button, rowIndex) {
    button.title = `Row ${rowIndex + 1} options`;
    button.setAttribute("aria-label", `Row ${rowIndex + 1} options`);
    button.setAttribute("data-row-grip", String(rowIndex));
}
