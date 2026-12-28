// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Obsidian-style Live-Preview active-cell table editor for `app-table::table` blocks:
 * single active `<textarea>` with inline link/format support, `+` edge rails, inline
 * column/row grip menus, header-row toggle, keyboard grid navigation, and Markdown paste/copy.
 */

import {
    MAX_TABLE_COLUMNS,
    MAX_TABLE_ROWS,
    deleteColumn,
    deleteRow,
    extractColumnData,
    extractRowData,
    getColumnCount,
    insertColumn,
    insertColumnWithData,
    insertRow,
    insertRowWithData,
    moveColumn,
    moveRow,
    setCaption,
    setCellValue,
    setColumnAlignment,
    sortRowsByColumn,
    toggleHeaderRow,
} from "./table_model.js";
import {
    isMarkdownTableText,
    parseMarkdownTable,
    serializeMarkdownTable,
} from "./table_markdown.js";

/**
 * @typedef {import("./table_model.js").TableAlignment} TableAlignment
 * @typedef {import("./table_model.js").TableModel} TableModel
 * @typedef {{ col: number, row: number, section: "body" | "caption" | "header" }} CellLocation
 * @typedef {{ index: number, kind: "col" | "row" }} OpenGripMenu
 */

const TABLE_COLUMN_CLIPBOARD_TYPE = "plugin:app-table/column";
const TABLE_ROW_CLIPBOARD_TYPE = "plugin:app-table/row";

/**
 * Mounts the interactive table editor inside `container` and returns an update/disposal handle.
 * @param {HTMLElement} container Mount slot inside `<stratomicon-table-block>`.
 * @param {{
 *   clipboard?: Readonly<Partial<ShellClipboardApi>> | null,
 *   documentObject: Document,
 *   initialFocusHint?: { col?: number, row?: number, section?: "body" | "caption" | "header" } | null,
 *   initialModel: TableModel,
 *   nom: Readonly<NomHandlerViewContext>,
 *   onModelChange: (nextModel: TableModel) => void,
 * }} options Editor configuration and callbacks.
 * @returns {{ dispose: () => void, getFocusTarget: () => HTMLElement | null, syncExternalModel: (nextModel: TableModel) => void }}
 */
export function mountTableEditorView(container, options) {
    const { clipboard = null, documentObject, nom, onModelChange } = options;
    let model = options.initialModel;
    let disposed = false;
    let showCaptionInput = model.caption.trim().length > 0;
    let showPasteDrawer = false;
    /** @type {OpenGripMenu | null} */
    let openMenu = null;
    /** @type {HTMLTextAreaElement | HTMLInputElement | null} */
    let activeInputElement = null;
    /** @type {CellLocation} */
    let activeCell = resolveInitialCell(model, options.initialFocusHint ?? null);

    const root = documentObject.createElement("div");
    root.className = "table-editor-root";
    root.setAttribute("data-table-editor", "true");

    const toolbarHost = documentObject.createElement("div");
    toolbarHost.className = "table-editor-toolbar-host";
    const captionHost = documentObject.createElement("div");
    captionHost.className = "table-editor-caption-host";
    const pasteHost = documentObject.createElement("div");
    pasteHost.className = "table-editor-paste-host";
    const gridHost = documentObject.createElement("div");
    gridHost.className = "table-editor-grid-host";

    root.append(toolbarHost, captionHost, pasteHost, gridHost);
    root.addEventListener("click", (event) => {
        if (openMenu === null) {
            return;
        }
        const target = /** @type {HTMLElement | null} */ (event.target);
        if (target?.closest?.(".table-grip-menu, .table-grip-btn")) {
            return;
        }
        openMenu = null;
        renderAll(false);
    });
    container.replaceChildren(root);

    const clampActiveCell = () => {
        const colCount = getColumnCount(model);
        const clampedCol = Math.max(0, Math.min(colCount - 1, activeCell.col));
        if (activeCell.section === "caption") {
            activeCell = { col: clampedCol, row: 0, section: "caption" };
            return;
        }
        if (activeCell.section === "header") {
            if (model.hasHeader) {
                activeCell = { col: clampedCol, row: 0, section: "header" };
            } else {
                activeCell = {
                    col: clampedCol,
                    row: Math.max(0, Math.min(Math.max(0, model.rows.length - 1), activeCell.row)),
                    section: "body",
                };
            }
            return;
        }
        if (model.rows.length === 0) {
            if (model.hasHeader) {
                activeCell = { col: clampedCol, row: 0, section: "header" };
            } else {
                activeCell = { col: clampedCol, row: 0, section: "body" };
            }
            return;
        }
        activeCell = {
            col: clampedCol,
            row: Math.max(0, Math.min(model.rows.length - 1, activeCell.row)),
            section: "body",
        };
    };

    const commitModelUpdate = (nextModel, nextCell = null, shouldRerender = true) => {
        if (disposed) {
            return;
        }
        model = nextModel;
        if (nextCell !== null) {
            activeCell = nextCell;
        }
        clampActiveCell();
        onModelChange(model);
        if (shouldRerender) {
            renderAll(true);
        }
    };

    const registerFormatHandler = () => {
        nom.onRegisterFormatHandler?.((formatKind) => {
            if (activeInputElement && !disposed) {
                nom.onApplyFormat?.(activeInputElement, formatKind);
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
        nom.onRegisterFocusTarget?.(activeInputElement);
    };

    const moveToNextCell = (reverse) => {
        const colCount = getColumnCount(model);
        const hasHeader = model.hasHeader;
        const rowCount = model.rows.length;

        if (activeCell.section === "caption") {
            activeCell = hasHeader
                ? { col: 0, row: 0, section: "header" }
                : { col: 0, row: 0, section: "body" };
            renderAll(true);
            return;
        }

        const totalVisualRows = (hasHeader ? 1 : 0) + rowCount;
        const currentVisualRow =
            activeCell.section === "header" ? 0 : (hasHeader ? 1 : 0) + activeCell.row;
        const flatIndex = currentVisualRow * colCount + activeCell.col;
        const totalCells = Math.max(1, totalVisualRows * colCount);
        const nextFlat = flatIndex + (reverse ? -1 : 1);

        if (nextFlat < 0) {
            return;
        }
        if (nextFlat >= totalCells) {
            if (!reverse && model.rows.length < MAX_TABLE_ROWS) {
                const updated = insertRow(model, model.rows.length);
                commitModelUpdate(
                    updated,
                    { col: 0, row: updated.rows.length - 1, section: "body" },
                    true
                );
            }
            return;
        }

        const nextVisualRow = Math.floor(nextFlat / colCount);
        const nextCol = nextFlat % colCount;
        if (hasHeader && nextVisualRow === 0) {
            activeCell = { col: nextCol, row: 0, section: "header" };
        } else {
            activeCell = {
                col: nextCol,
                row: nextVisualRow - (hasHeader ? 1 : 0),
                section: "body",
            };
        }
        renderAll(true);
    };

    const moveVertical = (delta, createRowAtEnd) => {
        const hasHeader = model.hasHeader;
        const currentVisualRow =
            activeCell.section === "header" ? 0 : (hasHeader ? 1 : 0) + activeCell.row;
        const nextVisualRow = currentVisualRow + delta;
        const maxVisualRow = (hasHeader ? 1 : 0) + model.rows.length - 1;

        if (nextVisualRow < 0) {
            return;
        }
        if (nextVisualRow > maxVisualRow) {
            if (createRowAtEnd && model.rows.length < MAX_TABLE_ROWS) {
                const updated = insertRow(model, model.rows.length);
                commitModelUpdate(
                    updated,
                    { col: activeCell.col, row: updated.rows.length - 1, section: "body" },
                    true
                );
            }
            return;
        }
        if (hasHeader && nextVisualRow === 0) {
            activeCell = { col: activeCell.col, row: 0, section: "header" };
        } else {
            activeCell = {
                col: activeCell.col,
                row: nextVisualRow - (hasHeader ? 1 : 0),
                section: "body",
            };
        }
        renderAll(true);
    };

    const moveHorizontal = (delta) => {
        const colCount = getColumnCount(model);
        const nextCol = activeCell.col + delta;
        if (nextCol < 0 || nextCol >= colCount) {
            return;
        }
        activeCell = { ...activeCell, col: nextCol };
        renderAll(true);
    };

    const handleCellKeydown = (textarea, event) => {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey) {
            return;
        }
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            nom.onCommitInline?.();
            return;
        }
        if (event.key === "Escape" && openMenu !== null) {
            event.preventDefault();
            event.stopPropagation();
            openMenu = null;
            renderAll(true);
            return;
        }
        if (event.key === "Tab") {
            event.preventDefault();
            openMenu = null;
            moveToNextCell(Boolean(event.shiftKey));
            return;
        }
        if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            openMenu = null;
            moveVertical(1, true);
            return;
        }
        const value = textarea.value ?? "";
        const selStart = Number.isInteger(textarea.selectionStart) ? textarea.selectionStart : 0;
        const selEnd = Number.isInteger(textarea.selectionEnd) ? textarea.selectionEnd : selStart;
        if (event.key === "ArrowUp" && !event.shiftKey && !value.slice(0, selStart).includes("\n")) {
            event.preventDefault();
            openMenu = null;
            moveVertical(-1, false);
            return;
        }
        if (event.key === "ArrowDown" && !event.shiftKey && !value.slice(selEnd).includes("\n")) {
            event.preventDefault();
            openMenu = null;
            moveVertical(1, false);
            return;
        }
        if (event.key === "ArrowLeft" && !event.shiftKey && selStart === 0 && selEnd === 0) {
            event.preventDefault();
            openMenu = null;
            moveHorizontal(-1);
            return;
        }
        if (
            event.key === "ArrowRight" &&
            !event.shiftKey &&
            selStart === value.length &&
            selEnd === value.length
        ) {
            event.preventDefault();
            openMenu = null;
            moveHorizontal(1);
        }
    };

    const handleCellPaste = (event) => {
        const clipboardText = event.clipboardData?.getData?.("text/plain") ?? "";
        if (!isMarkdownTableText(clipboardText)) {
            return;
        }
        if (!isTableMostlyEmpty(model)) {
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
            parsed.hasHeader
                ? { col: 0, row: 0, section: "header" }
                : { col: 0, row: 0, section: "body" },
            true
        );
    };

    const renderToolbar = () => {
        const toolbar = documentObject.createElement("div");
        toolbar.className = "table-editor-toolbar";

        const leftGroup = documentObject.createElement("div");
        leftGroup.className = "table-editor-toolbar-group";

        const alignGroup = documentObject.createElement("div");
        alignGroup.className = "table-editor-align-group";
        alignGroup.setAttribute("role", "group");
        alignGroup.setAttribute("aria-label", "Column alignment");

        const currentAlign = model.align[activeCell.col] ?? "left";
        for (const [alignValue, iconName, label] of /** @type {const} */ ([
            ["left", "align-left", "Align left"],
            ["center", "align-center", "Align center"],
            ["right", "align-right", "Align right"],
        ])) {
            const btn = buildEditorToolbarButton(documentObject, {
                active: currentAlign === alignValue,
                ariaLabel: label,
                icon: createOptionalIcon(nom, documentObject, iconName),
                onClick: () => {
                    openMenu = null;
                    commitModelUpdate(setColumnAlignment(model, activeCell.col, alignValue));
                },
                title: label,
            });
            btn.setAttribute("data-table-align", alignValue);
            alignGroup.appendChild(btn);
        }
        leftGroup.appendChild(alignGroup);

        const headerToggle = buildEditorToolbarButton(documentObject, {
            active: model.hasHeader,
            label: "Header row",
            onClick: () => {
                openMenu = null;
                commitModelUpdate(toggleHeaderRow(model));
            },
            title: "Toggle optional header row",
        });
        headerToggle.setAttribute("data-table-action", "toggle-header");
        headerToggle.setAttribute("aria-pressed", String(model.hasHeader));
        leftGroup.appendChild(headerToggle);

        const captionToggle = buildEditorToolbarButton(documentObject, {
            active: showCaptionInput,
            label: "Caption",
            onClick: () => {
                openMenu = null;
                showCaptionInput = !showCaptionInput;
                if (showCaptionInput) {
                    activeCell = { ...activeCell, section: "caption" };
                } else if (model.caption.length > 0) {
                    commitModelUpdate(
                        setCaption(model, ""),
                        model.hasHeader
                            ? { col: 0, row: 0, section: "header" }
                            : { col: 0, row: 0, section: "body" },
                        true
                    );
                    return;
                }
                renderAll(true);
            },
            title: "Toggle optional table caption",
        });
        captionToggle.setAttribute("data-table-action", "toggle-caption");
        captionToggle.setAttribute("aria-pressed", String(showCaptionInput));
        leftGroup.appendChild(captionToggle);

        const rightGroup = documentObject.createElement("div");
        rightGroup.className = "table-editor-toolbar-group";

        const pasteToggle = buildEditorToolbarButton(documentObject, {
            active: showPasteDrawer,
            label: "Paste Markdown",
            onClick: () => {
                openMenu = null;
                showPasteDrawer = !showPasteDrawer;
                renderAll(false);
            },
            title: "Import a Markdown pipe table",
        });
        pasteToggle.setAttribute("data-table-action", "toggle-paste");
        rightGroup.appendChild(pasteToggle);

        const copyButton = buildEditorToolbarButton(documentObject, {
            icon: createOptionalIcon(nom, documentObject, "copy"),
            label: "Copy Markdown",
            onClick: () => {
                const markdown = serializeMarkdownTable(model);
                void nom.onCopyText?.(markdown, "Markdown table");
            },
            title: "Copy as Markdown table",
        });
        copyButton.setAttribute("data-table-action", "copy-markdown");
        rightGroup.appendChild(copyButton);

        toolbar.append(leftGroup, rightGroup);
        toolbarHost.replaceChildren(toolbar);
    };

    const renderCaptionRow = () => {
        if (!showCaptionInput) {
            captionHost.replaceChildren();
            return;
        }
        const wrap = documentObject.createElement("div");
        wrap.className = "table-editor-caption-row";
        const input = documentObject.createElement("input");
        input.type = "text";
        input.className = "text-input table-editor-caption-input";
        input.placeholder = "Table caption (optional)...";
        input.setAttribute("aria-label", "Table caption");
        input.value = model.caption;
        input.addEventListener("focus", () => {
            activeCell = { ...activeCell, section: "caption" };
            activeInputElement = input;
        });
        input.addEventListener("input", () => {
            model = setCaption(model, input.value);
            onModelChange(model);
        });
        input.addEventListener("keydown", (event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                nom.onCommitInline?.();
            } else if (event.key === "Enter") {
                event.preventDefault();
                activeCell = model.hasHeader
                    ? { col: 0, row: 0, section: "header" }
                    : { col: 0, row: 0, section: "body" };
                renderAll(true);
            }
        });
        wrap.appendChild(input);
        captionHost.replaceChildren(wrap);
        if (activeCell.section === "caption") {
            activeInputElement = input;
        }
    };

    const renderPasteDrawer = () => {
        if (!showPasteDrawer) {
            pasteHost.replaceChildren();
            return;
        }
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

        const applyBtn = buildEditorToolbarButton(documentObject, {
            label: "Import table",
            onClick: () => {
                const parsed = parseMarkdownTable(textarea.value);
                if (parsed === null) {
                    errorNote.textContent = "Paste a valid Markdown pipe table with a separator row.";
                    return;
                }
                showPasteDrawer = false;
                commitModelUpdate(
                    { ...parsed, caption: model.caption, unknownMembers: model.unknownMembers },
                    parsed.hasHeader
                        ? { col: 0, row: 0, section: "header" }
                        : { col: 0, row: 0, section: "body" },
                    true
                );
            },
            primary: true,
        });
        applyBtn.setAttribute("data-table-action", "apply-markdown-paste");

        const closeBtn = buildEditorToolbarButton(documentObject, {
            label: "Close",
            onClick: () => {
                showPasteDrawer = false;
                renderAll(true);
            },
        });

        actions.append(errorNote, closeBtn, applyBtn);
        drawer.append(textarea, actions);
        pasteHost.replaceChildren(drawer);
    };

    const renderColumnGripMenu = (colIndex, colCount) => {
        const menu = documentObject.createElement("div");
        menu.className =
            colIndex === colCount - 1 && colCount > 1
                ? "table-grip-menu table-grip-menu-align-right"
                : "table-grip-menu";
        menu.setAttribute("role", "menu");
        menu.setAttribute("data-table-menu", `col-${colIndex}`);
        guardMouseDown(menu);

        const toDisplayText =
            typeof nom.inlineToDisplayText === "function" ? nom.inlineToDisplayText : null;
        const colClipInfo = clipboard?.getInfo?.() ?? null;
        const canPasteColumn = Boolean(
            colCount < MAX_TABLE_COLUMNS &&
                colClipInfo?.hasContent &&
                Array.isArray(colClipInfo.types) &&
                colClipInfo.types.includes(TABLE_COLUMN_CLIPBOARD_TYPE)
        );
        const writeColumnToClipboard = async (effect) => {
            const colData = extractColumnData(model, colIndex);
            if (colData === null || typeof clipboard?.write !== "function") {
                return;
            }
            const lines =
                colData.header !== null ? [colData.header, ...colData.cells] : [...colData.cells];
            const written = await clipboard.write({
                dataByType: {
                    [TABLE_COLUMN_CLIPBOARD_TYPE]: colData,
                    "text/plain": lines.join("\n"),
                },
                effect,
                types: [TABLE_COLUMN_CLIPBOARD_TYPE, "text/plain"],
            });
            if (written !== null && effect === "cut" && !disposed && getColumnCount(model) > 1) {
                commitModelUpdate(deleteColumn(model, colIndex), {
                    ...activeCell,
                    col: Math.min(colIndex, getColumnCount(model) - 2),
                });
            }
        };
        const pasteColumnRight = async () => {
            if (typeof clipboard?.read !== "function" || getColumnCount(model) >= MAX_TABLE_COLUMNS) {
                return;
            }
            const payload = await clipboard.read();
            if (disposed || !payload) {
                return;
            }
            const colData = payload.dataByType?.[TABLE_COLUMN_CLIPBOARD_TYPE];
            if (!colData || typeof colData !== "object") {
                return;
            }
            commitModelUpdate(insertColumnWithData(model, colIndex + 1, colData), {
                ...activeCell,
                col: colIndex + 1,
            });
            if (payload.effect === "cut" && typeof clipboard.consumeCut === "function") {
                clipboard.consumeCut(payload.id);
            }
        };
        /** @type {Array<{ danger?: boolean, disabled?: boolean, label: string, onSelect: () => void }>} */
        const items = [
            {
                label: "Align left",
                onSelect: () => commitModelUpdate(setColumnAlignment(model, colIndex, "left")),
            },
            {
                label: "Align center",
                onSelect: () => commitModelUpdate(setColumnAlignment(model, colIndex, "center")),
            },
            {
                label: "Align right",
                onSelect: () => commitModelUpdate(setColumnAlignment(model, colIndex, "right")),
            },
            {
                disabled: model.rows.length <= 1,
                label: "Sort A to Z",
                onSelect: () =>
                    commitModelUpdate(sortRowsByColumn(model, colIndex, "asc", toDisplayText)),
            },
            {
                disabled: model.rows.length <= 1,
                label: "Sort Z to A",
                onSelect: () =>
                    commitModelUpdate(sortRowsByColumn(model, colIndex, "desc", toDisplayText)),
            },
            {
                disabled: colCount >= MAX_TABLE_COLUMNS,
                label: "Insert column left",
                onSelect: () =>
                    commitModelUpdate(insertColumn(model, colIndex), {
                        ...activeCell,
                        col: colIndex,
                    }),
            },
            {
                disabled: colCount >= MAX_TABLE_COLUMNS,
                label: "Insert column right",
                onSelect: () =>
                    commitModelUpdate(insertColumn(model, colIndex + 1), {
                        ...activeCell,
                        col: colIndex + 1,
                    }),
            },
            {
                disabled: colIndex === 0,
                label: "Move column left",
                onSelect: () =>
                    commitModelUpdate(moveColumn(model, colIndex, colIndex - 1), {
                        ...activeCell,
                        col: colIndex - 1,
                    }),
            },
            {
                disabled: colIndex >= colCount - 1,
                label: "Move column right",
                onSelect: () =>
                    commitModelUpdate(moveColumn(model, colIndex, colIndex + 1), {
                        ...activeCell,
                        col: colIndex + 1,
                    }),
            },
            {
                disabled: colCount <= 1 || typeof clipboard?.write !== "function",
                label: "Cut column",
                onSelect: () => void writeColumnToClipboard("cut"),
            },
            {
                disabled: typeof clipboard?.write !== "function",
                label: "Copy column",
                onSelect: () => void writeColumnToClipboard("copy"),
            },
            {
                disabled: !canPasteColumn,
                label: "Paste column right",
                onSelect: () => void pasteColumnRight(),
            },
            {
                danger: true,
                disabled: colCount <= 1,
                label: "Delete column",
                onSelect: () =>
                    commitModelUpdate(deleteColumn(model, colIndex), {
                        ...activeCell,
                        col: Math.min(colIndex, colCount - 2),
                    }),
            },
        ];

        for (const item of items) {
            const btn = documentObject.createElement("button");
            btn.type = "button";
            btn.className = item.danger
                ? "table-grip-menu-item table-grip-menu-item-danger"
                : "table-grip-menu-item";
            btn.textContent = item.label;
            btn.disabled = Boolean(item.disabled);
            guardMouseDown(btn);
            btn.addEventListener("click", (event) => {
                event.stopPropagation();
                openMenu = null;
                item.onSelect();
            });
            menu.appendChild(btn);
        }
        return menu;
    };

    const renderRowGripMenu = (rowIndex) => {
        const menu = documentObject.createElement("div");
        menu.className = "table-grip-menu";
        menu.setAttribute("role", "menu");
        menu.setAttribute("data-table-menu", `row-${rowIndex}`);
        guardMouseDown(menu);

        const rowCount = model.rows.length;
        const rowClipInfo = clipboard?.getInfo?.() ?? null;
        const canPasteRow = Boolean(
            rowCount < MAX_TABLE_ROWS &&
                rowClipInfo?.hasContent &&
                Array.isArray(rowClipInfo.types) &&
                rowClipInfo.types.includes(TABLE_ROW_CLIPBOARD_TYPE)
        );
        const writeRowToClipboard = async (effect) => {
            const rowData = extractRowData(model, rowIndex);
            if (rowData === null || typeof clipboard?.write !== "function") {
                return;
            }
            const written = await clipboard.write({
                dataByType: {
                    [TABLE_ROW_CLIPBOARD_TYPE]: rowData,
                    "text/plain": rowData.cells.join("\t"),
                },
                effect,
                types: [TABLE_ROW_CLIPBOARD_TYPE, "text/plain"],
            });
            if (
                written !== null &&
                effect === "cut" &&
                !disposed &&
                (model.hasHeader || model.rows.length > 1)
            ) {
                commitModelUpdate(deleteRow(model, rowIndex), {
                    col: activeCell.col,
                    row: Math.max(0, Math.min(rowIndex, model.rows.length - 2)),
                    section: "body",
                });
            }
        };
        const pasteRowBelow = async () => {
            if (typeof clipboard?.read !== "function" || model.rows.length >= MAX_TABLE_ROWS) {
                return;
            }
            const payload = await clipboard.read();
            if (disposed || !payload) {
                return;
            }
            const rowData = payload.dataByType?.[TABLE_ROW_CLIPBOARD_TYPE];
            if (!rowData || typeof rowData !== "object") {
                return;
            }
            commitModelUpdate(insertRowWithData(model, rowIndex + 1, rowData), {
                col: activeCell.col,
                row: rowIndex + 1,
                section: "body",
            });
            if (payload.effect === "cut" && typeof clipboard.consumeCut === "function") {
                clipboard.consumeCut(payload.id);
            }
        };
        /** @type {Array<{ danger?: boolean, disabled?: boolean, label: string, onSelect: () => void }>} */
        const items = [
            {
                disabled: rowCount >= MAX_TABLE_ROWS,
                label: "Insert row above",
                onSelect: () =>
                    commitModelUpdate(insertRow(model, rowIndex), {
                        col: activeCell.col,
                        row: rowIndex,
                        section: "body",
                    }),
            },
            {
                disabled: rowCount >= MAX_TABLE_ROWS,
                label: "Insert row below",
                onSelect: () =>
                    commitModelUpdate(insertRow(model, rowIndex + 1), {
                        col: activeCell.col,
                        row: rowIndex + 1,
                        section: "body",
                    }),
            },
            {
                disabled: rowIndex === 0,
                label: "Move row up",
                onSelect: () =>
                    commitModelUpdate(moveRow(model, rowIndex, rowIndex - 1), {
                        col: activeCell.col,
                        row: rowIndex - 1,
                        section: "body",
                    }),
            },
            {
                disabled: rowIndex >= rowCount - 1,
                label: "Move row down",
                onSelect: () =>
                    commitModelUpdate(moveRow(model, rowIndex, rowIndex + 1), {
                        col: activeCell.col,
                        row: rowIndex + 1,
                        section: "body",
                    }),
            },
            {
                disabled: (!model.hasHeader && rowCount <= 1) || typeof clipboard?.write !== "function",
                label: "Cut row",
                onSelect: () => void writeRowToClipboard("cut"),
            },
            {
                disabled: typeof clipboard?.write !== "function",
                label: "Copy row",
                onSelect: () => void writeRowToClipboard("copy"),
            },
            {
                disabled: !canPasteRow,
                label: "Paste row below",
                onSelect: () => void pasteRowBelow(),
            },
            {
                danger: true,
                disabled: !model.hasHeader && rowCount <= 1,
                label: "Delete row",
                onSelect: () =>
                    commitModelUpdate(deleteRow(model, rowIndex), {
                        col: activeCell.col,
                        row: Math.max(0, Math.min(rowIndex, rowCount - 2)),
                        section: "body",
                    }),
            },
        ];

        for (const item of items) {
            const btn = documentObject.createElement("button");
            btn.type = "button";
            btn.className = item.danger
                ? "table-grip-menu-item table-grip-menu-item-danger"
                : "table-grip-menu-item";
            btn.textContent = item.label;
            btn.disabled = Boolean(item.disabled);
            guardMouseDown(btn);
            btn.addEventListener("click", (event) => {
                event.stopPropagation();
                openMenu = null;
                item.onSelect();
            });
            menu.appendChild(btn);
        }
        return menu;
    };

    const buildEditableCell = (section, rowIndex, colIndex, rawValue, alignment) => {
        const tag = section === "header" ? "th" : "td";
        const cell = documentObject.createElement(tag);
        const isActive =
            activeCell.section === section &&
            activeCell.col === colIndex &&
            (section === "header" || activeCell.row === rowIndex);
        cell.className = isActive ? "table-editor-cell table-editor-cell-active" : "table-editor-cell";
        if (alignment === "right") {
            cell.classList.add("skit-tabular");
        }
        cell.setAttribute("data-align", alignment);
        cell.setAttribute("data-cell-section", section);
        cell.setAttribute("data-cell-row", String(rowIndex));
        cell.setAttribute("data-cell-col", String(colIndex));
        cell.tabIndex = -1;

        if (isActive) {
            const textarea = documentObject.createElement("textarea");
            textarea.className = "table-editor-cell-input";
            textarea.rows = 1;
            textarea.value = rawValue;
            textarea.placeholder = section === "header" ? `Column ${colIndex + 1}` : "";
            textarea.setAttribute(
                "aria-label",
                section === "header"
                    ? `Header column ${colIndex + 1}`
                    : `Row ${rowIndex + 1}, column ${colIndex + 1}`
            );
            textarea.setAttribute("data-table-cell-input", "true");
            textarea.setAttribute("data-align", alignment);

            const applyValue = (nextValue) => {
                model = setCellValue(model, section, rowIndex, colIndex, nextValue);
                onModelChange(model);
                autoSizeTextarea(textarea);
            };
            textarea.addEventListener("input", () => applyValue(textarea.value));
            textarea.addEventListener("keydown", (event) => handleCellKeydown(textarea, event));
            textarea.addEventListener("paste", handleCellPaste);
            nom.registerInlineField?.(textarea, (nextValue) => applyValue(nextValue));

            activeInputElement = textarea;
            cell.appendChild(textarea);
            return cell;
        }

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
        cell.addEventListener("mousedown", (event) => {
            event.preventDefault();
        });
        cell.addEventListener("click", (event) => {
            event.stopPropagation();
            openMenu = null;
            activeCell = { col: colIndex, row: rowIndex, section };
            renderAll(true);
        });
        cell.appendChild(preview);
        return cell;
    };

    const renderGrid = () => {
        const colCount = getColumnCount(model);
        const frame = documentObject.createElement("div");
        frame.className = "table-editor-canvas-wrap";

        const topRow = documentObject.createElement("div");
        topRow.className = "table-editor-top-band";

        const scrollWrap = documentObject.createElement("div");
        scrollWrap.className = "table-editor-scroll";

        const table = documentObject.createElement("table");
        table.className = "table-editor-table";

        const thead = documentObject.createElement("thead");
        const gripRow = documentObject.createElement("tr");
        gripRow.className = "table-editor-col-grips";

        const cornerTh = documentObject.createElement("th");
        cornerTh.className = "table-editor-corner-cell";
        gripRow.appendChild(cornerTh);

        for (let col = 0; col < colCount; col += 1) {
            const th = documentObject.createElement("th");
            th.className = "table-editor-col-grip-cell";
            const gripBtn = documentObject.createElement("button");
            gripBtn.type = "button";
            gripBtn.className = "table-grip-btn";
            const isColMenuOpen = openMenu?.kind === "col" && openMenu.index === col;
            gripBtn.title = `Column ${col + 1} options`;
            gripBtn.setAttribute("aria-label", `Column ${col + 1} options`);
            gripBtn.setAttribute("aria-haspopup", "menu");
            gripBtn.setAttribute("aria-expanded", String(isColMenuOpen));
            gripBtn.setAttribute("data-col-grip", String(col));
            gripBtn.textContent = "\u22EF";
            guardMouseDown(gripBtn);
            gripBtn.addEventListener("click", (event) => {
                event.stopPropagation();
                openMenu = isColMenuOpen ? null : { index: col, kind: "col" };
                renderAll(false);
            });
            th.appendChild(gripBtn);
            if (isColMenuOpen) {
                th.appendChild(renderColumnGripMenu(col, colCount));
            }
            gripRow.appendChild(th);
        }
        thead.appendChild(gripRow);

        if (model.hasHeader) {
            const headerRow = documentObject.createElement("tr");
            headerRow.className = "table-editor-header-row";
            const headerSpacer = documentObject.createElement("th");
            headerSpacer.className = "table-editor-row-grip-cell table-editor-header-badge-cell";
            headerSpacer.textContent = "H";
            headerSpacer.title = "Header row";
            headerRow.appendChild(headerSpacer);

            for (let col = 0; col < colCount; col += 1) {
                headerRow.appendChild(
                    buildEditableCell(
                        "header",
                        0,
                        col,
                        model.header[col] ?? "",
                        model.align[col] ?? "left"
                    )
                );
            }
            thead.appendChild(headerRow);
        }
        table.appendChild(thead);

        const tbody = documentObject.createElement("tbody");
        for (let rowIdx = 0; rowIdx < model.rows.length; rowIdx += 1) {
            const tr = documentObject.createElement("tr");
            tr.className = "table-editor-body-row";

            const rowGripTd = documentObject.createElement("td");
            rowGripTd.className = "table-editor-row-grip-cell";
            const rowGripBtn = documentObject.createElement("button");
            rowGripBtn.type = "button";
            rowGripBtn.className = "table-grip-btn";
            const isRowMenuOpen = openMenu?.kind === "row" && openMenu.index === rowIdx;
            rowGripBtn.title = `Row ${rowIdx + 1} options`;
            rowGripBtn.setAttribute("aria-label", `Row ${rowIdx + 1} options`);
            rowGripBtn.setAttribute("aria-haspopup", "menu");
            rowGripBtn.setAttribute("aria-expanded", String(isRowMenuOpen));
            rowGripBtn.setAttribute("data-row-grip", String(rowIdx));
            rowGripBtn.textContent = "\u22EE";
            guardMouseDown(rowGripBtn);
            rowGripBtn.addEventListener("click", (event) => {
                event.stopPropagation();
                openMenu = isRowMenuOpen ? null : { index: rowIdx, kind: "row" };
                renderAll(false);
            });
            rowGripTd.appendChild(rowGripBtn);
            if (isRowMenuOpen) {
                rowGripTd.appendChild(renderRowGripMenu(rowIdx));
            }
            tr.appendChild(rowGripTd);

            const rowCells = model.rows[rowIdx];
            for (let col = 0; col < colCount; col += 1) {
                tr.appendChild(
                    buildEditableCell(
                        "body",
                        rowIdx,
                        col,
                        rowCells[col] ?? "",
                        model.align[col] ?? "left"
                    )
                );
            }
            tbody.appendChild(tr);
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
            openMenu = null;
            const updated = insertColumn(model, colCount);
            commitModelUpdate(
                updated,
                {
                    col: colCount,
                    row: 0,
                    section: updated.hasHeader ? "header" : "body",
                },
                true
            );
        });

        topRow.append(scrollWrap, addColRail);

        const addRowRail = documentObject.createElement("button");
        addRowRail.type = "button";
        addRowRail.className = "table-add-row-rail";
        addRowRail.textContent = "+ Add row";
        addRowRail.title = "Add row";
        addRowRail.setAttribute("aria-label", "Add row");
        addRowRail.setAttribute("data-table-action", "add-row");
        addRowRail.disabled = model.rows.length >= MAX_TABLE_ROWS;
        guardMouseDown(addRowRail);
        addRowRail.addEventListener("click", (event) => {
            event.stopPropagation();
            openMenu = null;
            const updated = insertRow(model, model.rows.length);
            commitModelUpdate(
                updated,
                { col: 0, row: updated.rows.length - 1, section: "body" },
                true
            );
        });

        frame.append(topRow, addRowRail);
        gridHost.replaceChildren(frame);
    };

    const renderAll = (shouldFocus) => {
        if (disposed) {
            return;
        }
        activeInputElement = null;
        clampActiveCell();
        renderToolbar();
        renderCaptionRow();
        renderPasteDrawer();
        renderGrid();
        registerFormatHandler();
        if (shouldFocus) {
            focusActiveInput();
        }
    };

    renderAll(true);

    return {
        dispose() {
            disposed = true;
            activeInputElement = null;
            openMenu = null;
        },
        getFocusTarget() {
            return activeInputElement;
        },
        syncExternalModel(nextModel) {
            if (disposed) {
                return;
            }
            model = nextModel;
            if (model.caption.trim().length > 0) {
                showCaptionInput = true;
            }
            clampActiveCell();
        },
    };
}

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
 * Creates a focus-safe compact toolbar button inside the table editor.
 * @param {Document} documentObject DOM document factory.
 * @param {{ active?: boolean, ariaLabel?: string, icon?: SVGElement | null, label?: string, onClick: () => void, primary?: boolean, title?: string }} spec Button spec.
 * @returns {HTMLButtonElement}
 */
function buildEditorToolbarButton(documentObject, spec) {
    const btn = documentObject.createElement("button");
    btn.type = "button";
    const classes = ["btn", "btn-xs", spec.primary ? "btn-primary" : "btn-ghost", "table-editor-btn"];
    if (spec.active) {
        classes.push("is-active");
    }
    btn.className = classes.join(" ");
    if (spec.title) {
        btn.title = spec.title;
    }
    if (spec.ariaLabel) {
        btn.setAttribute("aria-label", spec.ariaLabel);
    }
    if (spec.icon) {
        btn.appendChild(spec.icon);
    }
    if (spec.label) {
        const span = documentObject.createElement("span");
        span.textContent = spec.label;
        btn.appendChild(span);
    }
    guardMouseDown(btn);
    btn.addEventListener("click", (event) => {
        event.stopPropagation();
        spec.onClick();
    });
    return btn;
}

/**
 * Safely creates a monochrome Shell SVG icon when `nom.createIcon` is available.
 * @param {Readonly<NomHandlerViewContext>} nom Host context.
 * @param {Document} _documentObject Unused document parameter kept for clarity.
 * @param {string} iconName Icon key.
 * @returns {SVGElement | null}
 */
function createOptionalIcon(nom, _documentObject, iconName) {
    return typeof nom.createIcon === "function" ? nom.createIcon(iconName, "table-btn-icon") : null;
}

/**
 * Prevents `mousedown` focus loss so clicks on editor chrome stay inside `.block-card`.
 * @param {HTMLElement} element Interactive element.
 */
function guardMouseDown(element) {
    element.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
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
            ? Math.max(0, Math.min(Math.max(0, model.rows.length - 1), /** @type {number} */ (focusHint.row)))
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
