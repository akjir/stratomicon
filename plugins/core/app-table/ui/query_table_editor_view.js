// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Visual query builder editor for `app-table::query` embedded live vault query table blocks.
 */

import {
    DEFAULT_QUERY_TABLE_LIMIT,
    MAX_QUERY_TABLE_COLUMNS,
    MAX_QUERY_TABLE_FILTERS,
    MAX_QUERY_TABLE_LIMIT,
    MAX_QUERY_TABLE_SORTS,
    QUERY_FILTER_OPERATORS,
    QUERY_RENDERERS,
    parseFieldReference,
} from "./query_table_model.js";
import { VALID_ALIGNMENTS, normalizeAlignment } from "./table_model.js";

/**
 * @typedef {import("./query_table_model.js").QueryColumnRenderer} QueryColumnRenderer
 * @typedef {import("./query_table_model.js").QueryTableSpec} QueryTableSpec
 * @typedef {import("./table_model.js").TableAlignment} TableAlignment
 */

/**
 * Mounts the visual query table builder inside `container`.
 * @param {HTMLElement} container Mount host inside `<stratomicon-query-table-block>`.
 * @param {{
 *   availableViews?: Array<{ id: string, label: string }>,
 *   documentObject: Document,
 *   initialSpec: QueryTableSpec,
 *   nom: Readonly<NomHandlerViewContext>,
 *   onSpecChange: (nextSpec: QueryTableSpec) => void,
 * }} options Builder options.
 * @returns {{ dispose: () => void, getFocusTarget: () => HTMLElement | null, setAvailableViews: (views: Array<{ id: string, label: string }>) => void, syncExternalSpec: (nextSpec: QueryTableSpec) => void }}
 */
export function mountQueryTableEditorView(container, options) {
    const { documentObject, nom, onSpecChange } = options;
    let spec = cloneQuerySpec(options.initialSpec);
    let availableViews = Array.isArray(options.availableViews) ? [...options.availableViews] : [];
    let disposed = false;
    /** @type {HTMLElement | null} */
    let primaryFocusTarget = null;

    const root = documentObject.createElement("div");
    root.className = "query-table-editor-root";
    root.setAttribute("data-query-table-editor", "true");
    root.addEventListener("keydown", (event) => {
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            nom.onCommitInline?.();
        }
    });
    container.replaceChildren(root);

    const emitChange = (shouldRerender) => {
        if (disposed) {
            return;
        }
        onSpecChange(cloneQuerySpec(spec));
        if (shouldRerender) {
            render();
        }
    };

    const renderSourceSection = () => {
        const section = documentObject.createElement("div");
        section.className = "query-editor-section";

        const grid = documentObject.createElement("div");
        grid.className = "query-editor-source-grid";

        const captionField = buildLabeledInput(documentObject, {
            label: "Caption",
            onInput: (value) => {
                spec.caption = value;
                emitChange(false);
            },
            placeholder: "Optional table title...",
            value: spec.caption,
        });
        primaryFocusTarget = captionField.input;
        grid.appendChild(captionField.wrap);

        const targetSelect = buildLabeledSelect(documentObject, {
            label: "Target",
            onChange: (value) => {
                spec.target = value === "blocks" ? "blocks" : "entities";
                emitChange(true);
            },
            options: [
                { label: "Entities", value: "entities" },
                { label: "Top-level blocks", value: "blocks" },
            ],
            value: spec.target,
        });
        grid.appendChild(targetSelect.wrap);

        const entityTypeField = buildLabeledInput(documentObject, {
            label: "Entity type",
            onInput: (value) => {
                spec.entityType = value.trim();
                emitChange(false);
            },
            placeholder: "document",
            value: spec.entityType,
        });
        grid.appendChild(entityTypeField.wrap);

        const pathPrefixField = buildLabeledInput(documentObject, {
            label: "Folder prefix",
            onInput: (value) => {
                spec.pathPrefix = value.trim();
                emitChange(false);
            },
            placeholder: "Galaxie/Planeten",
            value: spec.pathPrefix,
        });
        grid.appendChild(pathPrefixField.wrap);

        const linksToWrap = buildLabeledInputWithSelfButton(documentObject, {
            label: "Links to",
            onInput: (value) => {
                spec.linksTo = value.trim();
                emitChange(false);
            },
            onSetSelf: () => {
                spec.linksTo = spec.linksTo.toLowerCase() === "self" ? "" : "self";
                emitChange(true);
            },
            placeholder: "self or 10-char entity ID",
            value: spec.linksTo,
        });
        grid.appendChild(linksToWrap);

        const linkedFromWrap = buildLabeledInputWithSelfButton(documentObject, {
            label: "Linked from",
            onInput: (value) => {
                spec.linkedFrom = value.trim();
                emitChange(false);
            },
            onSetSelf: () => {
                spec.linkedFrom = spec.linkedFrom.toLowerCase() === "self" ? "" : "self";
                emitChange(true);
            },
            placeholder: "self or 10-char entity ID",
            value: spec.linkedFrom,
        });
        grid.appendChild(linkedFromWrap);

        if (spec.target === "blocks" || spec.blockType.length > 0) {
            const blockTypeField = buildLabeledInput(documentObject, {
                label: "Block type",
                onInput: (value) => {
                    spec.blockType = value.trim();
                    emitChange(false);
                },
                placeholder: "properties",
                value: spec.blockType,
            });
            grid.appendChild(blockTypeField.wrap);
        }

        const limitField = buildLabeledInput(documentObject, {
            label: "Page size",
            onInput: (value) => {
                const parsed = Number.parseInt(value, 10);
                spec.limit = Number.isFinite(parsed)
                    ? Math.min(MAX_QUERY_TABLE_LIMIT, Math.max(1, parsed))
                    : DEFAULT_QUERY_TABLE_LIMIT;
                emitChange(false);
            },
            placeholder: String(DEFAULT_QUERY_TABLE_LIMIT),
            type: "number",
            value: String(spec.limit),
        });
        grid.appendChild(limitField.wrap);

        if (availableViews.length > 0 || spec.viewRef.length > 0) {
            const viewOptions = [{ label: "None (custom inline query)", value: "" }];
            for (const view of availableViews) {
                viewOptions.push({ label: view.label, value: view.id });
            }
            if (
                spec.viewRef.length > 0 &&
                !viewOptions.some((option) => option.value === spec.viewRef)
            ) {
                viewOptions.push({ label: spec.viewRef, value: spec.viewRef });
            }
            const viewSelect = buildLabeledSelect(documentObject, {
                label: "Declarative view",
                onChange: (value) => {
                    spec.viewRef = value;
                    emitChange(true);
                },
                options: viewOptions,
                value: spec.viewRef,
            });
            grid.appendChild(viewSelect.wrap);
        }

        section.appendChild(grid);
        return section;
    };

    const renderFiltersSection = () => {
        const section = documentObject.createElement("div");
        section.className = "query-editor-section";

        const header = buildSectionHeader(
            documentObject,
            "Filters",
            "+ Add filter",
            spec.filters.length >= MAX_QUERY_TABLE_FILTERS,
            () => {
                spec.filters.push({
                    blockDirective: "properties",
                    field: "typ",
                    fieldRef: "properties.typ",
                    op: "eq",
                    values: [""],
                });
                emitChange(true);
            },
            "add-filter"
        );
        section.appendChild(header);

        const list = documentObject.createElement("div");
        list.className = "query-editor-rows";
        for (let idx = 0; idx < spec.filters.length; idx += 1) {
            const filter = spec.filters[idx];
            const row = documentObject.createElement("div");
            row.className = "query-editor-row query-editor-filter-row";

            const fieldInput = documentObject.createElement("input");
            fieldInput.type = "text";
            fieldInput.className = "text-input query-editor-input";
            fieldInput.placeholder = "properties.sektor or field";
            fieldInput.setAttribute("aria-label", `Filter ${idx + 1} field`);
            fieldInput.value = filter.fieldRef;
            fieldInput.addEventListener("input", () => {
                const parsed = parseFieldReference(fieldInput.value);
                spec.filters[idx] = {
                    ...spec.filters[idx],
                    blockDirective: parsed.blockDirective,
                    field: parsed.field,
                    fieldRef: fieldInput.value.trim(),
                };
                emitChange(false);
            });

            const opSelect = documentObject.createElement("select");
            opSelect.className = "select-input query-editor-select";
            opSelect.setAttribute("aria-label", `Filter ${idx + 1} operator`);
            for (const op of QUERY_FILTER_OPERATORS) {
                const opt = documentObject.createElement("option");
                opt.value = op;
                opt.textContent = op;
                opt.selected = filter.op === op;
                opSelect.appendChild(opt);
            }
            opSelect.addEventListener("change", () => {
                spec.filters[idx] = {
                    ...spec.filters[idx],
                    op: /** @type {FieldFilterOp} */ (opSelect.value),
                };
                emitChange(true);
            });

            row.append(fieldInput, opSelect);

            if (filter.op !== "exists" && filter.op !== "missing") {
                const valueInput = documentObject.createElement("input");
                valueInput.type = "text";
                valueInput.className = "text-input query-editor-input";
                valueInput.placeholder = filter.op === "in" ? "Comma-separated values" : "Value";
                valueInput.setAttribute("aria-label", `Filter ${idx + 1} value`);
                valueInput.value =
                    filter.op === "in" ? filter.values.join(", ") : (filter.values[0] ?? "");
                valueInput.addEventListener("input", () => {
                    spec.filters[idx] = {
                        ...spec.filters[idx],
                        values:
                            filter.op === "in"
                                ? valueInput.value
                                      .split(",")
                                      .map((part) => part.trim())
                                      .filter((part) => part.length > 0)
                                : [valueInput.value],
                    };
                    emitChange(false);
                });
                row.appendChild(valueInput);
            }

            const removeBtn = buildMiniButton(documentObject, "Remove", true, () => {
                spec.filters.splice(idx, 1);
                emitChange(true);
            });
            row.appendChild(removeBtn);
            list.appendChild(row);
        }
        if (spec.filters.length === 0) {
            const hint = documentObject.createElement("p");
            hint.className = "query-editor-empty-hint";
            hint.textContent = "No field filters. Use block.field (for example properties.sektor) to filter block fields.";
            list.appendChild(hint);
        }
        section.appendChild(list);
        return section;
    };

    const renderColumnsSection = () => {
        const section = documentObject.createElement("div");
        section.className = "query-editor-section";

        const header = buildSectionHeader(
            documentObject,
            "Columns",
            "+ Add column",
            spec.columns.length >= MAX_QUERY_TABLE_COLUMNS,
            () => {
                spec.columns.push({
                    align: "left",
                    blockDirective: "properties",
                    field: "typ",
                    fieldRef: "properties.typ",
                    label: "Type",
                    renderer: "inline",
                    sortable: true,
                });
                emitChange(true);
            },
            "add-column"
        );
        section.appendChild(header);

        const list = documentObject.createElement("div");
        list.className = "query-editor-rows";
        for (let idx = 0; idx < spec.columns.length; idx += 1) {
            const column = spec.columns[idx];
            const row = documentObject.createElement("div");
            row.className = "query-editor-row query-editor-column-row";

            const fieldInput = documentObject.createElement("input");
            fieldInput.type = "text";
            fieldInput.className = "text-input query-editor-input";
            fieldInput.placeholder = "title or properties.typ";
            fieldInput.setAttribute("aria-label", `Column ${idx + 1} field`);
            fieldInput.value = column.fieldRef;
            fieldInput.addEventListener("input", () => {
                const parsed = parseFieldReference(fieldInput.value);
                spec.columns[idx] = {
                    ...spec.columns[idx],
                    blockDirective: parsed.blockDirective,
                    field: parsed.field,
                    fieldRef: fieldInput.value.trim(),
                };
                emitChange(false);
            });

            const labelInput = documentObject.createElement("input");
            labelInput.type = "text";
            labelInput.className = "text-input query-editor-input";
            labelInput.placeholder = "Header label";
            labelInput.setAttribute("aria-label", `Column ${idx + 1} label`);
            labelInput.value = column.label;
            labelInput.addEventListener("input", () => {
                spec.columns[idx] = {
                    ...spec.columns[idx],
                    label: labelInput.value,
                };
                emitChange(false);
            });

            const alignSelect = documentObject.createElement("select");
            alignSelect.className = "select-input query-editor-select";
            alignSelect.setAttribute("aria-label", `Column ${idx + 1} alignment`);
            for (const alignValue of VALID_ALIGNMENTS) {
                const opt = documentObject.createElement("option");
                opt.value = alignValue;
                opt.textContent = alignValue;
                opt.selected = column.align === alignValue;
                alignSelect.appendChild(opt);
            }
            alignSelect.addEventListener("change", () => {
                spec.columns[idx] = {
                    ...spec.columns[idx],
                    align: normalizeAlignment(alignSelect.value),
                };
                emitChange(false);
            });

            const rendererSelect = documentObject.createElement("select");
            rendererSelect.className = "select-input query-editor-select";
            rendererSelect.setAttribute("aria-label", `Column ${idx + 1} renderer`);
            for (const renderer of QUERY_RENDERERS) {
                const opt = documentObject.createElement("option");
                opt.value = renderer;
                opt.textContent = renderer;
                opt.selected = column.renderer === renderer;
                rendererSelect.appendChild(opt);
            }
            rendererSelect.addEventListener("change", () => {
                spec.columns[idx] = {
                    ...spec.columns[idx],
                    renderer: /** @type {QueryColumnRenderer} */ (rendererSelect.value),
                };
                emitChange(false);
            });

            const removeBtn = buildMiniButton(documentObject, "Remove", true, () => {
                spec.columns.splice(idx, 1);
                emitChange(true);
            });
            row.append(fieldInput, labelInput, alignSelect, rendererSelect, removeBtn);
            list.appendChild(row);
        }
        section.appendChild(list);
        return section;
    };

    const renderSortSection = () => {
        const section = documentObject.createElement("div");
        section.className = "query-editor-section";

        const header = buildSectionHeader(
            documentObject,
            "Default sort",
            "+ Add sort",
            spec.sorts.length >= MAX_QUERY_TABLE_SORTS,
            () => {
                spec.sorts.push({
                    blockDirective: null,
                    direction: "asc",
                    field: "title",
                    fieldRef: "title",
                });
                emitChange(true);
            },
            "add-sort"
        );
        section.appendChild(header);

        const list = documentObject.createElement("div");
        list.className = "query-editor-rows";
        for (let idx = 0; idx < spec.sorts.length; idx += 1) {
            const sortClause = spec.sorts[idx];
            const row = documentObject.createElement("div");
            row.className = "query-editor-row query-editor-sort-row";

            const fieldInput = documentObject.createElement("input");
            fieldInput.type = "text";
            fieldInput.className = "text-input query-editor-input";
            fieldInput.placeholder = "title, modified, or properties.system";
            fieldInput.setAttribute("aria-label", `Sort ${idx + 1} field`);
            fieldInput.value = sortClause.fieldRef;
            fieldInput.addEventListener("input", () => {
                const parsed = parseFieldReference(fieldInput.value);
                spec.sorts[idx] = {
                    ...spec.sorts[idx],
                    blockDirective: parsed.blockDirective,
                    field: parsed.field,
                    fieldRef: fieldInput.value.trim(),
                };
                emitChange(false);
            });

            const dirSelect = documentObject.createElement("select");
            dirSelect.className = "select-input query-editor-select";
            dirSelect.setAttribute("aria-label", `Sort ${idx + 1} direction`);
            for (const [value, label] of [
                ["asc", "Ascending"],
                ["desc", "Descending"],
            ]) {
                const opt = documentObject.createElement("option");
                opt.value = value;
                opt.textContent = label;
                opt.selected = sortClause.direction === value;
                dirSelect.appendChild(opt);
            }
            dirSelect.addEventListener("change", () => {
                spec.sorts[idx] = {
                    ...spec.sorts[idx],
                    direction: dirSelect.value === "desc" ? "desc" : "asc",
                };
                emitChange(false);
            });

            const removeBtn = buildMiniButton(documentObject, "Remove", true, () => {
                spec.sorts.splice(idx, 1);
                emitChange(true);
            });
            row.append(fieldInput, dirSelect, removeBtn);
            list.appendChild(row);
        }
        section.appendChild(list);
        return section;
    };

    const render = () => {
        if (disposed) {
            return;
        }
        root.replaceChildren(
            renderSourceSection(),
            renderFiltersSection(),
            renderColumnsSection(),
            renderSortSection()
        );
        nom.onRegisterFocusTarget?.(primaryFocusTarget);
    };

    render();

    return {
        dispose() {
            disposed = true;
            primaryFocusTarget = null;
        },
        getFocusTarget() {
            return primaryFocusTarget;
        },
        setAvailableViews(views) {
            if (disposed) {
                return;
            }
            availableViews = Array.isArray(views) ? [...views] : [];
            render();
        },
        syncExternalSpec(nextSpec) {
            if (disposed) {
                return;
            }
            spec = cloneQuerySpec(nextSpec);
        },
    };
}

/**
 * Builds a labeled text/number field cell for the query builder source grid.
 * @param {Document} documentObject DOM document factory.
 * @param {{ label: string, onInput: (value: string) => void, placeholder?: string, type?: string, value: string }} spec Field config.
 * @returns {{ input: HTMLInputElement, wrap: HTMLLabelElement }}
 */
function buildLabeledInput(documentObject, spec) {
    const wrap = documentObject.createElement("label");
    wrap.className = "query-editor-field";
    const title = documentObject.createElement("span");
    title.className = "query-editor-field-label";
    title.textContent = spec.label;
    const input = documentObject.createElement("input");
    input.type = spec.type ?? "text";
    input.className = "text-input query-editor-input";
    input.value = spec.value;
    if (spec.placeholder) {
        input.placeholder = spec.placeholder;
    }
    input.addEventListener("input", () => spec.onInput(input.value));
    wrap.append(title, input);
    return { input, wrap };
}

/**
 * Builds a labeled link input paired with a one-click `This doc` (`self`) toggle button.
 * @param {Document} documentObject DOM document factory.
 * @param {{ label: string, onInput: (value: string) => void, onSetSelf: () => void, placeholder: string, value: string }} spec Field config.
 * @returns {HTMLDivElement}
 */
function buildLabeledInputWithSelfButton(documentObject, spec) {
    const wrap = documentObject.createElement("div");
    wrap.className = "query-editor-field";
    const title = documentObject.createElement("span");
    title.className = "query-editor-field-label";
    title.textContent = spec.label;

    const row = documentObject.createElement("div");
    row.className = "query-editor-inline-field";
    const input = documentObject.createElement("input");
    input.type = "text";
    input.className = "text-input query-editor-input";
    input.placeholder = spec.placeholder;
    input.setAttribute("aria-label", spec.label);
    input.value = spec.value;
    input.addEventListener("input", () => spec.onInput(input.value));

    const selfBtn = documentObject.createElement("button");
    selfBtn.type = "button";
    const isSelf = spec.value.trim().toLowerCase() === "self";
    selfBtn.className = isSelf ? "btn btn-xs btn-ghost table-editor-btn is-active" : "btn btn-xs btn-ghost table-editor-btn";
    selfBtn.textContent = "This doc";
    selfBtn.title = "Filter relative to this document (self)";
    selfBtn.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
    selfBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        spec.onSetSelf();
    });

    row.append(input, selfBtn);
    wrap.append(title, row);
    return wrap;
}

/**
 * Builds a labeled select element for the query builder source grid.
 * @param {Document} documentObject DOM document factory.
 * @param {{ label: string, onChange: (value: string) => void, options: Array<{ label: string, value: string }>, value: string }} spec Select config.
 * @returns {{ select: HTMLSelectElement, wrap: HTMLLabelElement }}
 */
function buildLabeledSelect(documentObject, spec) {
    const wrap = documentObject.createElement("label");
    wrap.className = "query-editor-field";
    const title = documentObject.createElement("span");
    title.className = "query-editor-field-label";
    title.textContent = spec.label;
    const select = documentObject.createElement("select");
    select.className = "select-input query-editor-select";
    for (const optionSpec of spec.options) {
        const opt = documentObject.createElement("option");
        opt.value = optionSpec.value;
        opt.textContent = optionSpec.label;
        opt.selected = optionSpec.value === spec.value;
        select.appendChild(opt);
    }
    select.addEventListener("change", () => spec.onChange(select.value));
    wrap.append(title, select);
    return { select, wrap };
}

/**
 * Builds a compact focus-safe button inside repeatable builder rows.
 * @param {Document} documentObject DOM document factory.
 * @param {string} label Button text.
 * @param {boolean} isDanger Danger styling toggle.
 * @param {() => void} onClick Click handler.
 * @returns {HTMLButtonElement}
 */
function buildMiniButton(documentObject, label, isDanger, onClick) {
    const btn = documentObject.createElement("button");
    btn.type = "button";
    btn.className = isDanger ? "btn btn-xs btn-ghost btn-ghost-danger" : "btn btn-xs btn-ghost";
    btn.textContent = label;
    btn.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
    btn.addEventListener("click", (event) => {
        event.stopPropagation();
        onClick();
    });
    return btn;
}

/**
 * Builds a section title bar with an inline add button.
 * @param {Document} documentObject DOM document factory.
 * @param {string} title Section title.
 * @param {string} addLabel Add button label.
 * @param {boolean} disabled Add button disabled state.
 * @param {() => void} onAdd Add callback.
 * @param {string} actionName Data action identifier.
 * @returns {HTMLDivElement}
 */
function buildSectionHeader(documentObject, title, addLabel, disabled, onAdd, actionName) {
    const header = documentObject.createElement("div");
    header.className = "query-editor-section-header";
    const heading = documentObject.createElement("span");
    heading.className = "query-editor-section-title";
    heading.textContent = title;
    const addBtn = buildMiniButton(documentObject, addLabel, false, onAdd);
    addBtn.disabled = disabled;
    addBtn.setAttribute("data-query-action", actionName);
    header.append(heading, addBtn);
    return header;
}

/**
 * Deep-clones `QueryTableSpec` so the editor never mutates caller AST structures.
 * @param {QueryTableSpec} source Source spec.
 * @returns {QueryTableSpec}
 */
function cloneQuerySpec(source) {
    return {
        ...source,
        columns: source.columns.map((column) => ({ ...column })),
        filters: source.filters.map((filter) => ({ ...filter, values: [...filter.values] })),
        sorts: source.sorts.map((sort) => ({ ...sort })),
        unknownMembers: [...source.unknownMembers],
    };
}
