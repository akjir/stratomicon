// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Column and row grip context menus, viewport-clamped fixed positioning, and focus-safe
 * clipboard/structural actions for `table_editor_view.js`.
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
    setColumnAlignment,
    sortRowsByColumn,
} from "./table_model.js";

const GRIP_MENU_ESTIMATED_HEIGHT_PX = 280;
const GRIP_MENU_ESTIMATED_WIDTH_PX = 168;
const GRIP_MENU_GAP_PX = 4;
const GRIP_MENU_VIEWPORT_MARGIN_PX = 8;
const TABLE_COLUMN_CLIPBOARD_TYPE = "plugin:app-table/column";
const TABLE_ROW_CLIPBOARD_TYPE = "plugin:app-table/row";

/**
 * @typedef {import("./table_model.js").TableModel} TableModel
 * @typedef {{ col: number, row: number, section: "body" | "caption" | "header" }} GripCellLocation
 * @typedef {{ danger?: boolean, disabled?: boolean, label: string, onSelect: () => void }} GripMenuItemSpec
 * @typedef {{ colIndex: number, kind: "align-column" } | { kind: "delete-row", rowIndex: number } | { kind: "insert-row", rowIndex: number }} TableCommitPatchHint
 */

/**
 * Builds the column grip options menu (`Align`, `Sort`, `Insert`, `Move`, `Cut`/`Copy`/`Paste`,
 * `Delete`) and returns both the menu container and its first enabled focusable button.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   activeCell: GripCellLocation,
 *   clipboard: Readonly<Partial<ShellClipboardApi>> | null,
 *   colCount: number,
 *   colIndex: number,
 *   getModel: () => TableModel,
 *   isDisposed: () => boolean,
 *   log?: Readonly<PluginLogApi> | null,
 *   nom: Readonly<NomHandlerViewContext>,
 *   onCloseMenu: (shouldRestoreFocus?: boolean) => void,
 *   onCommitModel: (nextModel: TableModel, nextCell?: GripCellLocation | null, patchHint?: TableCommitPatchHint | null) => void,
 *   onNotice?: ((message: string) => void) | null,
 * }} options Column grip menu bindings.
 * @returns {{ firstFocusableItem: HTMLButtonElement | null, menu: HTMLDivElement }}
 */
export function buildColumnGripMenu(documentObject, options) {
    const {
        activeCell,
        clipboard,
        colCount,
        colIndex,
        getModel,
        isDisposed,
        log = null,
        nom,
        onCloseMenu,
        onCommitModel,
        onNotice = null,
    } = options;
    const model = getModel();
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
    const clipboardInfo = clipboard?.getInfo?.() ?? null;
    const canPasteColumn = Boolean(
        colCount < MAX_TABLE_COLUMNS &&
            clipboardInfo?.hasContent &&
            Array.isArray(clipboardInfo.types) &&
            clipboardInfo.types.includes(TABLE_COLUMN_CLIPBOARD_TYPE)
    );

    const writeColumnToClipboard = async (effect) => {
        const currentModel = getModel();
        const columnData = extractColumnData(currentModel, colIndex);
        if (columnData === null || typeof clipboard?.write !== "function") {
            return;
        }
        const lines =
            columnData.header !== null ? [columnData.header, ...columnData.cells] : [...columnData.cells];
        try {
            const written = await clipboard.write({
                dataByType: {
                    [TABLE_COLUMN_CLIPBOARD_TYPE]: columnData,
                    "text/plain": lines.join("\n"),
                },
                effect,
                types: [TABLE_COLUMN_CLIPBOARD_TYPE, "text/plain"],
            });
            const latestModel = getModel();
            if (written !== null && effect === "cut" && !isDisposed() && getColumnCount(latestModel) > 1) {
                onCommitModel(deleteColumn(latestModel, colIndex), {
                    ...activeCell,
                    col: Math.min(colIndex, getColumnCount(latestModel) - 2),
                });
            }
        } catch (error) {
            emitGripClipboardWarning(log, effect === "cut" ? "cut_column" : "copy_column", error);
            if (!isDisposed()) {
                onNotice?.(
                    effect === "cut"
                        ? "Could not cut column to clipboard."
                        : "Could not copy column to clipboard."
                );
            }
        }
    };

    const pasteColumnRight = async () => {
        const currentModel = getModel();
        if (typeof clipboard?.read !== "function" || getColumnCount(currentModel) >= MAX_TABLE_COLUMNS) {
            return;
        }
        try {
            const payload = await clipboard.read();
            if (isDisposed() || !payload) {
                return;
            }
            const columnData = payload.dataByType?.[TABLE_COLUMN_CLIPBOARD_TYPE];
            if (!columnData || typeof columnData !== "object") {
                return;
            }
            onCommitModel(insertColumnWithData(getModel(), colIndex + 1, columnData), {
                ...activeCell,
                col: colIndex + 1,
            });
            if (payload.effect === "cut" && typeof clipboard.consumeCut === "function") {
                clipboard.consumeCut(payload.id);
            }
        } catch (error) {
            emitGripClipboardWarning(log, "paste_column", error);
            if (!isDisposed()) {
                onNotice?.("Could not paste column from clipboard.");
            }
        }
    };

    /** @type {Array<GripMenuItemSpec>} */
    const items = [
        {
            label: "Align left",
            onSelect: () =>
                onCommitModel(setColumnAlignment(getModel(), colIndex, "left"), null, {
                    colIndex,
                    kind: "align-column",
                }),
        },
        {
            label: "Align center",
            onSelect: () =>
                onCommitModel(setColumnAlignment(getModel(), colIndex, "center"), null, {
                    colIndex,
                    kind: "align-column",
                }),
        },
        {
            label: "Align right",
            onSelect: () =>
                onCommitModel(setColumnAlignment(getModel(), colIndex, "right"), null, {
                    colIndex,
                    kind: "align-column",
                }),
        },
        {
            disabled: model.rows.length <= 1,
            label: "Sort A to Z",
            onSelect: () =>
                onCommitModel(sortRowsByColumn(getModel(), colIndex, "asc", toDisplayText)),
        },
        {
            disabled: model.rows.length <= 1,
            label: "Sort Z to A",
            onSelect: () =>
                onCommitModel(sortRowsByColumn(getModel(), colIndex, "desc", toDisplayText)),
        },
        {
            disabled: colCount >= MAX_TABLE_COLUMNS,
            label: "Insert column left",
            onSelect: () =>
                onCommitModel(insertColumn(getModel(), colIndex), {
                    ...activeCell,
                    col: colIndex,
                }),
        },
        {
            disabled: colCount >= MAX_TABLE_COLUMNS,
            label: "Insert column right",
            onSelect: () =>
                onCommitModel(insertColumn(getModel(), colIndex + 1), {
                    ...activeCell,
                    col: colIndex + 1,
                }),
        },
        {
            disabled: colIndex === 0,
            label: "Move column left",
            onSelect: () =>
                onCommitModel(moveColumn(getModel(), colIndex, colIndex - 1), {
                    ...activeCell,
                    col: colIndex - 1,
                }),
        },
        {
            disabled: colIndex >= colCount - 1,
            label: "Move column right",
            onSelect: () =>
                onCommitModel(moveColumn(getModel(), colIndex, colIndex + 1), {
                    ...activeCell,
                    col: colIndex + 1,
                }),
        },
        {
            disabled: colCount <= 1 || typeof clipboard?.write !== "function",
            label: "Cut column",
            onSelect: () => {
                onCloseMenu(true);
                void writeColumnToClipboard("cut");
            },
        },
        {
            disabled: typeof clipboard?.write !== "function",
            label: "Copy column",
            onSelect: () => {
                onCloseMenu(true);
                void writeColumnToClipboard("copy");
            },
        },
        {
            disabled: !canPasteColumn,
            label: "Paste column right",
            onSelect: () => {
                onCloseMenu(true);
                void pasteColumnRight();
            },
        },
        {
            danger: true,
            disabled: colCount <= 1,
            label: "Delete column",
            onSelect: () =>
                onCommitModel(deleteColumn(getModel(), colIndex), {
                    ...activeCell,
                    col: Math.min(colIndex, colCount - 2),
                }),
        },
    ];

    const firstFocusableItem = populateGripMenuItems(documentObject, menu, items, onCloseMenu);
    attachMenuKeyboardNavigation(menu);
    return { firstFocusableItem, menu };
}

/**
 * Builds the row grip options menu (`Insert`, `Move`, `Cut`/`Copy`/`Paste`, `Delete`) and returns
 * both the menu container and its first enabled focusable button.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   activeCell: GripCellLocation,
 *   clipboard: Readonly<Partial<ShellClipboardApi>> | null,
 *   getModel: () => TableModel,
 *   isDisposed: () => boolean,
 *   log?: Readonly<PluginLogApi> | null,
 *   onCloseMenu: (shouldRestoreFocus?: boolean) => void,
 *   onCommitModel: (nextModel: TableModel, nextCell?: GripCellLocation | null, patchHint?: TableCommitPatchHint | null) => void,
 *   onNotice?: ((message: string) => void) | null,
 *   rowIndex: number,
 * }} options Row grip menu bindings.
 * @returns {{ firstFocusableItem: HTMLButtonElement | null, menu: HTMLDivElement }}
 */
export function buildRowGripMenu(documentObject, options) {
    const {
        activeCell,
        clipboard,
        getModel,
        isDisposed,
        log = null,
        onCloseMenu,
        onCommitModel,
        onNotice = null,
        rowIndex,
    } = options;
    const model = getModel();
    const menu = documentObject.createElement("div");
    menu.className = "table-grip-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("data-table-menu", `row-${rowIndex}`);
    guardMouseDown(menu);

    const rowCount = model.rows.length;
    const clipboardInfo = clipboard?.getInfo?.() ?? null;
    const canPasteRow = Boolean(
        rowCount < MAX_TABLE_ROWS &&
            clipboardInfo?.hasContent &&
            Array.isArray(clipboardInfo.types) &&
            clipboardInfo.types.includes(TABLE_ROW_CLIPBOARD_TYPE)
    );

    const writeRowToClipboard = async (effect) => {
        const currentModel = getModel();
        const rowData = extractRowData(currentModel, rowIndex);
        if (rowData === null || typeof clipboard?.write !== "function") {
            return;
        }
        try {
            const written = await clipboard.write({
                dataByType: {
                    [TABLE_ROW_CLIPBOARD_TYPE]: rowData,
                    "text/plain": rowData.cells.join("\t"),
                },
                effect,
                types: [TABLE_ROW_CLIPBOARD_TYPE, "text/plain"],
            });
            const latestModel = getModel();
            if (
                written !== null &&
                effect === "cut" &&
                !isDisposed() &&
                (latestModel.hasHeader || latestModel.rows.length > 1)
            ) {
                onCommitModel(
                    deleteRow(latestModel, rowIndex),
                    {
                        col: activeCell.col,
                        row: Math.max(0, Math.min(rowIndex, latestModel.rows.length - 2)),
                        section: "body",
                    },
                    { kind: "delete-row", rowIndex }
                );
            }
        } catch (error) {
            emitGripClipboardWarning(log, effect === "cut" ? "cut_row" : "copy_row", error);
            if (!isDisposed()) {
                onNotice?.(
                    effect === "cut"
                        ? "Could not cut row to clipboard."
                        : "Could not copy row to clipboard."
                );
            }
        }
    };

    const pasteRowBelow = async () => {
        if (typeof clipboard?.read !== "function" || getModel().rows.length >= MAX_TABLE_ROWS) {
            return;
        }
        try {
            const payload = await clipboard.read();
            if (isDisposed() || !payload) {
                return;
            }
            const rowData = payload.dataByType?.[TABLE_ROW_CLIPBOARD_TYPE];
            if (!rowData || typeof rowData !== "object") {
                return;
            }
            onCommitModel(
                insertRowWithData(getModel(), rowIndex + 1, rowData),
                {
                    col: activeCell.col,
                    row: rowIndex + 1,
                    section: "body",
                },
                { kind: "insert-row", rowIndex: rowIndex + 1 }
            );
            if (payload.effect === "cut" && typeof clipboard.consumeCut === "function") {
                clipboard.consumeCut(payload.id);
            }
        } catch (error) {
            emitGripClipboardWarning(log, "paste_row", error);
            if (!isDisposed()) {
                onNotice?.("Could not paste row from clipboard.");
            }
        }
    };

    /** @type {Array<GripMenuItemSpec>} */
    const items = [
        {
            disabled: rowCount >= MAX_TABLE_ROWS,
            label: "Insert row above",
            onSelect: () =>
                onCommitModel(
                    insertRow(getModel(), rowIndex),
                    {
                        col: activeCell.col,
                        row: rowIndex,
                        section: "body",
                    },
                    { kind: "insert-row", rowIndex }
                ),
        },
        {
            disabled: rowCount >= MAX_TABLE_ROWS,
            label: "Insert row below",
            onSelect: () =>
                onCommitModel(
                    insertRow(getModel(), rowIndex + 1),
                    {
                        col: activeCell.col,
                        row: rowIndex + 1,
                        section: "body",
                    },
                    { kind: "insert-row", rowIndex: rowIndex + 1 }
                ),
        },
        {
            disabled: rowIndex === 0,
            label: "Move row up",
            onSelect: () =>
                onCommitModel(moveRow(getModel(), rowIndex, rowIndex - 1), {
                    col: activeCell.col,
                    row: rowIndex - 1,
                    section: "body",
                }),
        },
        {
            disabled: rowIndex >= rowCount - 1,
            label: "Move row down",
            onSelect: () =>
                onCommitModel(moveRow(getModel(), rowIndex, rowIndex + 1), {
                    col: activeCell.col,
                    row: rowIndex + 1,
                    section: "body",
                }),
        },
        {
            disabled: (!model.hasHeader && rowCount <= 1) || typeof clipboard?.write !== "function",
            label: "Cut row",
            onSelect: () => {
                onCloseMenu(true);
                void writeRowToClipboard("cut");
            },
        },
        {
            disabled: typeof clipboard?.write !== "function",
            label: "Copy row",
            onSelect: () => {
                onCloseMenu(true);
                void writeRowToClipboard("copy");
            },
        },
        {
            disabled: !canPasteRow,
            label: "Paste row below",
            onSelect: () => {
                onCloseMenu(true);
                void pasteRowBelow();
            },
        },
        {
            danger: true,
            disabled: !model.hasHeader && rowCount <= 1,
            label: "Delete row",
            onSelect: () =>
                onCommitModel(
                    deleteRow(getModel(), rowIndex),
                    {
                        col: activeCell.col,
                        row: Math.max(0, Math.min(rowIndex, rowCount - 2)),
                        section: "body",
                    },
                    { kind: "delete-row", rowIndex }
                ),
        },
    ];

    const firstFocusableItem = populateGripMenuItems(documentObject, menu, items, onCloseMenu);
    attachMenuKeyboardNavigation(menu);
    return { firstFocusableItem, menu };
}

/**
 * Prevents `mousedown` focus loss so clicks on editor chrome and menus stay inside `.block-card`.
 * @param {HTMLElement} element Interactive element.
 */
export function guardMouseDown(element) {
    element.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
}

/**
 * Positions a fixed-overlay grip menu relative to `triggerButton` with viewport clamping so short
 * 1-2 row tables never clip menus inside `.table-editor-scroll`.
 * @param {HTMLElement} menu Mounted `.table-grip-menu` node.
 * @param {HTMLElement | null} triggerButton Anchor grip button.
 * @param {StratomiconGlobalObject | null | undefined} globalObject Host window/global object.
 * @param {boolean} alignRight True to align menu right edge with trigger right edge.
 */
export function positionGripMenu(menu, triggerButton, globalObject, alignRight) {
    if (!menu?.style) {
        return;
    }
    const triggerRect =
        typeof triggerButton?.getBoundingClientRect === "function"
            ? triggerButton.getBoundingClientRect()
            : { bottom: 0, left: 0, right: 0, top: 0 };
    const viewportWidth =
        Number.isFinite(globalObject?.innerWidth) && globalObject.innerWidth > 0
            ? globalObject.innerWidth
            : 1024;
    const viewportHeight =
        Number.isFinite(globalObject?.innerHeight) && globalObject.innerHeight > 0
            ? globalObject.innerHeight
            : 768;
    const measuredRect =
        typeof menu.getBoundingClientRect === "function" ? menu.getBoundingClientRect() : null;
    const menuWidth =
        measuredRect && measuredRect.width > 0 ? measuredRect.width : GRIP_MENU_ESTIMATED_WIDTH_PX;
    const menuHeight =
        measuredRect && measuredRect.height > 0 ? measuredRect.height : GRIP_MENU_ESTIMATED_HEIGHT_PX;

    const rawLeft = alignRight ? triggerRect.right - menuWidth : triggerRect.left;
    const maxLeft = Math.max(
        GRIP_MENU_VIEWPORT_MARGIN_PX,
        viewportWidth - menuWidth - GRIP_MENU_VIEWPORT_MARGIN_PX
    );
    const clampedLeft = Math.min(maxLeft, Math.max(GRIP_MENU_VIEWPORT_MARGIN_PX, rawLeft));

    let rawTop = triggerRect.bottom + GRIP_MENU_GAP_PX;
    if (
        rawTop + menuHeight > viewportHeight - GRIP_MENU_VIEWPORT_MARGIN_PX &&
        triggerRect.top - menuHeight - GRIP_MENU_GAP_PX >= GRIP_MENU_VIEWPORT_MARGIN_PX
    ) {
        rawTop = triggerRect.top - menuHeight - GRIP_MENU_GAP_PX;
    }
    const maxTop = Math.max(
        GRIP_MENU_VIEWPORT_MARGIN_PX,
        viewportHeight - menuHeight - GRIP_MENU_VIEWPORT_MARGIN_PX
    );
    const clampedTop = Math.min(maxTop, Math.max(GRIP_MENU_VIEWPORT_MARGIN_PX, rawTop));

    menu.style.position = "fixed";
    menu.style.left = `${Math.round(clampedLeft)}px`;
    menu.style.top = `${Math.round(clampedTop)}px`;
    menu.style.right = "auto";
}

/**
 * Adds Arrow/Home/End keyboard navigation across enabled `.table-grip-menu-item` buttons.
 * @param {HTMLElement} menu Menu container.
 */
function attachMenuKeyboardNavigation(menu) {
    menu.addEventListener("keydown", (event) => {
        if (
            event.key !== "ArrowDown" &&
            event.key !== "ArrowUp" &&
            event.key !== "Home" &&
            event.key !== "End"
        ) {
            return;
        }
        const enabledButtons = Array.from(menu.querySelectorAll(".table-grip-menu-item")).filter(
            (candidate) => !/** @type {HTMLButtonElement} */ (candidate).disabled
        );
        if (enabledButtons.length === 0) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        const activeElement = menu.ownerDocument?.activeElement ?? null;
        const currentIndex = enabledButtons.indexOf(/** @type {Element} */ (activeElement));
        let nextIndex = 0;
        if (event.key === "ArrowDown") {
            nextIndex = currentIndex >= 0 ? (currentIndex + 1) % enabledButtons.length : 0;
        } else if (event.key === "ArrowUp") {
            nextIndex =
                currentIndex >= 0
                    ? (currentIndex - 1 + enabledButtons.length) % enabledButtons.length
                    : enabledButtons.length - 1;
        } else if (event.key === "End") {
            nextIndex = enabledButtons.length - 1;
        }
        /** @type {HTMLButtonElement} */ (enabledButtons[nextIndex]).focus?.();
    });
}

/**
 * Emits a sanitized structured `warn` log when a table grip clipboard operation rejects.
 * @param {Readonly<PluginLogApi> | null} log Scoped plugin log API.
 * @param {string} action Clipboard operation identifier.
 * @param {unknown} error Caught clipboard rejection.
 */
function emitGripClipboardWarning(log, action, error) {
    if (typeof log?.warn !== "function") {
        return;
    }
    const code = extractClipboardErrorCode(error);
    try {
        void Promise.resolve(
            log.warn(
                "table.clipboard_failed",
                { action, code },
                "Table clipboard operation failed."
            )
        ).catch(() => {});
    } catch {
        // Never allow logging failures to disrupt table editing.
    }
}

/**
 * Extracts a bounded, privacy-safe diagnostic error code from a clipboard rejection.
 * @param {unknown} error Caught error value.
 * @returns {string}
 */
function extractClipboardErrorCode(error) {
    if (error && typeof error === "object") {
        const record = /** @type {Record<string, unknown>} */ (error);
        if (typeof record.code === "string") {
            const cleaned = record.code.trim().replace(/[^A-Za-z0-9_.:-]/g, "_");
            if (cleaned.length > 0) {
                return cleaned.slice(0, 64);
            }
        }
        if (typeof record.name === "string") {
            const cleanedName = record.name.trim().replace(/[^A-Za-z0-9_.:-]/g, "_");
            if (cleanedName.length > 0 && cleanedName !== "Error") {
                return cleanedName.slice(0, 64);
            }
        }
    }
    return "clipboard_failed";
}

/**
 * Populates a grip menu container with focus-safe `<button role="menuitem">` entries.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} menu Target menu container.
 * @param {Array<GripMenuItemSpec>} items Menu item definitions.
 * @param {(shouldRestoreFocus?: boolean) => void} onCloseMenu Menu close callback.
 * @returns {HTMLButtonElement | null}
 */
function populateGripMenuItems(documentObject, menu, items, onCloseMenu) {
    /** @type {HTMLButtonElement | null} */
    let firstFocusableItem = null;
    for (const item of items) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = item.danger
            ? "table-grip-menu-item table-grip-menu-item-danger"
            : "table-grip-menu-item";
        button.setAttribute("role", "menuitem");
        button.textContent = item.label;
        button.disabled = Boolean(item.disabled);
        guardMouseDown(button);
        button.addEventListener("click", (event) => {
            event.stopPropagation();
            onCloseMenu(false);
            item.onSelect();
        });
        if (!button.disabled && firstFocusableItem === null) {
            firstFocusableItem = button;
        }
        menu.appendChild(button);
    }
    return firstFocusableItem;
}
