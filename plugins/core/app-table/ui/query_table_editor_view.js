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
 * @typedef {{ entryIndex?: number, field?: string }} QueryEditorFocusHint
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
 * @returns {{
 *   dispose: () => void,
 *   getFocusTarget: () => HTMLElement | null,
 *   rerender: (focusHint?: QueryEditorFocusHint | null, nextNom?: Readonly<NomHandlerViewContext> | null) => void,
 *   setAvailableViews: (views: Array<{ id: string, label: string }>) => void,
 *   syncExternalSpec: (nextSpec: QueryTableSpec) => void,
 * }}
 */
export function mountQueryTableEditorView(container, options) {
    const { documentObject, onSpecChange } = options;
    let activeNom = options.nom;
    let spec = cloneQuerySpec(options.initialSpec);
    let availableViews = Array.isArray(options.availableViews) ? [...options.availableViews] : [];
    let disposed = false;
    let handledByHostRerender = false;
    let suppressFocusOut = false;
    /** @type {HTMLElement | null} */
    let primaryFocusTarget = null;
    /** @type {HTMLDivElement | null} */
    let sourceGridElement = null;
    /** @type {HTMLLabelElement | null} */
    let viewSelectWrap = null;
    /** @type {HTMLSelectElement | null} */
    let viewSelectElement = null;

    const root = documentObject.createElement("div");
    root.className = "query-table-editor-root";
    root.setAttribute("data-query-table-editor", "true");
    root.addEventListener(
        "focusout",
        (event) => {
            if (suppressFocusOut) {
                event.stopPropagation();
            }
        },
        true
    );
    root.addEventListener("keydown", (event) => {
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            activeNom.onCommitInline?.();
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

    /**
     * @param {boolean} shouldRerender
     * @param {QueryEditorFocusHint | null} [focusHint]
     */
    const emitChange = (shouldRerender, focusHint = null) => {
        if (disposed) {
            return;
        }
        onSpecChange(cloneQuerySpec(spec));
        if (!shouldRerender) {
            return;
        }
        if (typeof activeNom.onRerender === "function") {
            handledByHostRerender = false;
            activeNom.onRerender(focusHint);
            if (handledByHostRerender) {
                return;
            }
        }
        render(focusHint, true);
    };

    const syncDeclarativeViewSlot = () => {
        if (disposed || sourceGridElement === null) {
            return;
        }
        const shouldShow = availableViews.length > 0 || spec.viewRef.length > 0;
        if (!shouldShow) {
            if (viewSelectWrap !== null && viewSelectWrap.parentNode === sourceGridElement) {
                runWithFocusGuard(() => {
                    const activeElement = documentObject.activeElement ?? null;
                    if (activeElement !== null && viewSelectWrap?.contains(activeElement)) {
                        primaryFocusTarget?.focus?.();
                    }
                    viewSelectWrap?.remove();
                });
                viewSelectWrap = null;
                viewSelectElement = null;
            }
            return;
        }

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

        if (
            viewSelectWrap === null ||
            viewSelectElement === null ||
            viewSelectWrap.parentNode !== sourceGridElement
        ) {
            const viewSelect = buildLabeledSelect(documentObject, {
                fieldKey: "view-ref",
                label: "Declarative view",
                onChange: (value) => {
                    spec.viewRef = value;
                    emitChange(true, { field: "view-ref" });
                },
                options: viewOptions,
                value: spec.viewRef,
            });
            viewSelectWrap = viewSelect.wrap;
            viewSelectElement = viewSelect.select;
            sourceGridElement.appendChild(viewSelectWrap);
            return;
        }

        const optionNodes = viewOptions.map((optionSpec) => {
            const optionElement = documentObject.createElement("option");
            optionElement.value = optionSpec.value;
            optionElement.textContent = optionSpec.label;
            optionElement.selected = optionSpec.value === spec.viewRef;
            return optionElement;
        });
        viewSelectElement.replaceChildren(...optionNodes);
        viewSelectElement.value = spec.viewRef;
    };

    const renderSourceSection = () => {
        const section = documentObject.createElement("div");
        section.className = "query-editor-section";

        const grid = documentObject.createElement("div");
        grid.className = "query-editor-source-grid";
        sourceGridElement = grid;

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
            fieldKey: "target",
            label: "Target",
            onChange: (value) => {
                spec.target = value === "blocks" ? "blocks" : "entities";
                emitChange(true, { field: "target" });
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
            fieldKey: "links-to",
            label: "Links to",
            onInput: (value) => {
                spec.linksTo = value.trim();
                emitChange(false);
            },
            onSetSelf: () => {
                spec.linksTo = spec.linksTo.toLowerCase() === "self" ? "" : "self";
                emitChange(true, { field: "links-to-self" });
            },
            placeholder: "self or 10-char entity ID",
            value: spec.linksTo,
        });
        grid.appendChild(linksToWrap);

        const linkedFromWrap = buildLabeledInputWithSelfButton(documentObject, {
            fieldKey: "linked-from",
            label: "Linked from",
            onInput: (value) => {
                spec.linkedFrom = value.trim();
                emitChange(false);
            },
            onSetSelf: () => {
                spec.linkedFrom = spec.linkedFrom.toLowerCase() === "self" ? "" : "self";
                emitChange(true, { field: "linked-from-self" });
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

        syncDeclarativeViewSlot();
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
                const nextIndex = spec.filters.length;
                spec.filters.push({
                    blockDirective: "properties",
                    field: "typ",
                    fieldRef: "properties.typ",
                    op: "eq",
                    valueKinds: ["bare"],
                    values: [""],
                });
                emitChange(true, { entryIndex: nextIndex, field: "filter-field" });
            },
            "add-filter"
        );
        section.appendChild(header);

        const list = documentObject.createElement("div");
        list.className = "query-editor-rows";
        for (let index = 0; index < spec.filters.length; index += 1) {
            const filter = spec.filters[index];
            const row = documentObject.createElement("div");
            row.className = "query-editor-row query-editor-filter-row";

            const fieldInput = documentObject.createElement("input");
            fieldInput.type = "text";
            fieldInput.className = "text-input query-editor-input";
            fieldInput.placeholder = "properties.sektor or field";
            fieldInput.setAttribute("aria-label", `Filter ${index + 1} field`);
            fieldInput.setAttribute("data-query-filter-field", String(index));
            fieldInput.value = filter.fieldRef;
            fieldInput.addEventListener("input", () => {
                const parsed = parseFieldReference(fieldInput.value);
                spec.filters[index] = {
                    ...spec.filters[index],
                    blockDirective: parsed.blockDirective,
                    field: parsed.field,
                    fieldRef: fieldInput.value.trim(),
                };
                emitChange(false);
            });

            const opSelect = documentObject.createElement("select");
            opSelect.className = "select-input query-editor-select";
            opSelect.setAttribute("aria-label", `Filter ${index + 1} operator`);
            opSelect.setAttribute("data-query-filter-op", String(index));
            for (const op of QUERY_FILTER_OPERATORS) {
                const optionElement = documentObject.createElement("option");
                optionElement.value = op;
                optionElement.textContent = op;
                optionElement.selected = filter.op === op;
                opSelect.appendChild(optionElement);
            }
            opSelect.addEventListener("change", () => {
                spec.filters[index] = {
                    ...spec.filters[index],
                    op: /** @type {FieldFilterOp} */ (opSelect.value),
                };
                emitChange(true, { entryIndex: index, field: "filter-op" });
            });

            row.append(fieldInput, opSelect);

            if (filter.op !== "exists" && filter.op !== "missing") {
                const valueInput = documentObject.createElement("input");
                valueInput.type = "text";
                valueInput.className = "text-input query-editor-input";
                valueInput.placeholder = filter.op === "in" ? "Comma-separated values" : "Value";
                valueInput.setAttribute("aria-label", `Filter ${index + 1} value`);
                valueInput.value =
                    filter.op === "in" ? filter.values.join(", ") : (filter.values[0] ?? "");
                valueInput.addEventListener("input", () => {
                    const nextValues =
                        filter.op === "in"
                            ? valueInput.value
                                  .split(",")
                                  .map((part) => part.trim())
                                  .filter((part) => part.length > 0)
                            : [valueInput.value];
                    const nextKinds =
                        filter.op === "in"
                            ? nextValues.map(() => /** @type {"bare" | "quoted"} */ ("bare"))
                            : [
                                  /** @type {"bare" | "quoted"} */ (
                                      spec.filters[index].valueKinds?.[0] === "quoted"
                                          ? "quoted"
                                          : "bare"
                                  ),
                              ];
                    spec.filters[index] = {
                        ...spec.filters[index],
                        valueKinds: nextKinds,
                        values: nextValues,
                    };
                    emitChange(false);
                });
                row.appendChild(valueInput);
            }

            const removeButton = buildMiniButton(documentObject, "Remove", true, () => {
                spec.filters.splice(index, 1);
                emitChange(
                    true,
                    spec.filters.length > 0
                        ? {
                              entryIndex: Math.min(index, spec.filters.length - 1),
                              field: "filter-field",
                          }
                        : { field: "add-filter" }
                );
            });
            row.appendChild(removeButton);
            list.appendChild(row);
        }
        if (spec.filters.length === 0) {
            const hint = documentObject.createElement("p");
            hint.className = "query-editor-empty-hint";
            hint.textContent =
                "No field filters. Use block.field (for example properties.sektor) to filter block fields.";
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
                const nextIndex = spec.columns.length;
                spec.columns.push({
                    align: "left",
                    blockDirective: "properties",
                    field: "typ",
                    fieldRef: "properties.typ",
                    label: "Type",
                    renderer: "inline",
                    sortable: true,
                });
                emitChange(true, { entryIndex: nextIndex, field: "column-field" });
            },
            "add-column"
        );
        section.appendChild(header);

        const list = documentObject.createElement("div");
        list.className = "query-editor-rows";
        for (let index = 0; index < spec.columns.length; index += 1) {
            const column = spec.columns[index];
            const row = documentObject.createElement("div");
            row.className = "query-editor-row query-editor-column-row";

            const fieldInput = documentObject.createElement("input");
            fieldInput.type = "text";
            fieldInput.className = "text-input query-editor-input";
            fieldInput.placeholder = "title or properties.typ";
            fieldInput.setAttribute("aria-label", `Column ${index + 1} field`);
            fieldInput.setAttribute("data-query-column-field", String(index));
            fieldInput.value = column.fieldRef;
            fieldInput.addEventListener("input", () => {
                const parsed = parseFieldReference(fieldInput.value);
                spec.columns[index] = {
                    ...spec.columns[index],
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
            labelInput.setAttribute("aria-label", `Column ${index + 1} label`);
            labelInput.value = column.label;
            labelInput.addEventListener("input", () => {
                spec.columns[index] = {
                    ...spec.columns[index],
                    label: labelInput.value,
                };
                emitChange(false);
            });

            const alignSelect = documentObject.createElement("select");
            alignSelect.className = "select-input query-editor-select";
            alignSelect.setAttribute("aria-label", `Column ${index + 1} alignment`);
            for (const alignValue of VALID_ALIGNMENTS) {
                const optionElement = documentObject.createElement("option");
                optionElement.value = alignValue;
                optionElement.textContent = alignValue;
                optionElement.selected = column.align === alignValue;
                alignSelect.appendChild(optionElement);
            }
            alignSelect.addEventListener("change", () => {
                spec.columns[index] = {
                    ...spec.columns[index],
                    align: normalizeAlignment(alignSelect.value),
                };
                emitChange(false);
            });

            const rendererSelect = documentObject.createElement("select");
            rendererSelect.className = "select-input query-editor-select";
            rendererSelect.setAttribute("aria-label", `Column ${index + 1} renderer`);
            for (const renderer of QUERY_RENDERERS) {
                const optionElement = documentObject.createElement("option");
                optionElement.value = renderer;
                optionElement.textContent = renderer;
                optionElement.selected = column.renderer === renderer;
                rendererSelect.appendChild(optionElement);
            }
            rendererSelect.addEventListener("change", () => {
                spec.columns[index] = {
                    ...spec.columns[index],
                    renderer: /** @type {QueryColumnRenderer} */ (rendererSelect.value),
                };
                emitChange(false);
            });

            const removeButton = buildMiniButton(documentObject, "Remove", true, () => {
                spec.columns.splice(index, 1);
                emitChange(
                    true,
                    spec.columns.length > 0
                        ? {
                              entryIndex: Math.min(index, spec.columns.length - 1),
                              field: "column-field",
                          }
                        : { field: "add-column" }
                );
            });
            row.append(fieldInput, labelInput, alignSelect, rendererSelect, removeButton);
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
                const nextIndex = spec.sorts.length;
                spec.sorts.push({
                    blockDirective: null,
                    direction: "asc",
                    field: "title",
                    fieldRef: "title",
                });
                emitChange(true, { entryIndex: nextIndex, field: "sort-field" });
            },
            "add-sort"
        );
        section.appendChild(header);

        const list = documentObject.createElement("div");
        list.className = "query-editor-rows";
        for (let index = 0; index < spec.sorts.length; index += 1) {
            const sortClause = spec.sorts[index];
            const row = documentObject.createElement("div");
            row.className = "query-editor-row query-editor-sort-row";

            const fieldInput = documentObject.createElement("input");
            fieldInput.type = "text";
            fieldInput.className = "text-input query-editor-input";
            fieldInput.placeholder = "title, modified, or properties.system";
            fieldInput.setAttribute("aria-label", `Sort ${index + 1} field`);
            fieldInput.setAttribute("data-query-sort-field", String(index));
            fieldInput.value = sortClause.fieldRef;
            fieldInput.addEventListener("input", () => {
                const parsed = parseFieldReference(fieldInput.value);
                spec.sorts[index] = {
                    ...spec.sorts[index],
                    blockDirective: parsed.blockDirective,
                    field: parsed.field,
                    fieldRef: fieldInput.value.trim(),
                };
                emitChange(false);
            });

            const directionSelect = documentObject.createElement("select");
            directionSelect.className = "select-input query-editor-select";
            directionSelect.setAttribute("aria-label", `Sort ${index + 1} direction`);
            for (const [value, label] of [
                ["asc", "Ascending"],
                ["desc", "Descending"],
            ]) {
                const optionElement = documentObject.createElement("option");
                optionElement.value = value;
                optionElement.textContent = label;
                optionElement.selected = sortClause.direction === value;
                directionSelect.appendChild(optionElement);
            }
            directionSelect.addEventListener("change", () => {
                spec.sorts[index] = {
                    ...spec.sorts[index],
                    direction: directionSelect.value === "desc" ? "desc" : "asc",
                };
                emitChange(false);
            });

            const removeButton = buildMiniButton(documentObject, "Remove", true, () => {
                spec.sorts.splice(index, 1);
                emitChange(
                    true,
                    spec.sorts.length > 0
                        ? {
                              entryIndex: Math.min(index, spec.sorts.length - 1),
                              field: "sort-field",
                          }
                        : { field: "add-sort" }
                );
            });
            row.append(fieldInput, directionSelect, removeButton);
            list.appendChild(row);
        }
        section.appendChild(list);
        return section;
    };

    /**
     * @param {QueryEditorFocusHint | null} [focusHint]
     * @param {boolean} [shouldRestoreFocus]
     */
    const render = (focusHint = null, shouldRestoreFocus = false) => {
        if (disposed) {
            return;
        }
        runWithFocusGuard(() => {
            sourceGridElement = null;
            viewSelectWrap = null;
            viewSelectElement = null;
            root.replaceChildren(
                renderSourceSection(),
                renderFiltersSection(),
                renderColumnsSection(),
                renderSortSection()
            );
            const focusTarget = resolveEditorFocusTarget(root, focusHint, primaryFocusTarget);
            activeNom.onRegisterFocusTarget?.(focusTarget);
            if (shouldRestoreFocus && focusTarget !== null) {
                focusTarget.focus?.();
            }
        });
    };

    render(null, false);

    return {
        dispose() {
            disposed = true;
            primaryFocusTarget = null;
            sourceGridElement = null;
            viewSelectWrap = null;
            viewSelectElement = null;
        },
        getFocusTarget() {
            return primaryFocusTarget;
        },
        rerender(focusHint = null, nextNom = null) {
            if (disposed) {
                return;
            }
            if (nextNom !== null) {
                activeNom = nextNom;
            }
            handledByHostRerender = true;
            render(focusHint, true);
        },
        setAvailableViews(views) {
            if (disposed) {
                return;
            }
            availableViews = Array.isArray(views) ? [...views] : [];
            syncDeclarativeViewSlot();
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
 * @param {{ fieldKey: string, label: string, onInput: (value: string) => void, onSetSelf: () => void, placeholder: string, value: string }} spec Field config.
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
    input.setAttribute("data-query-field", spec.fieldKey);
    input.value = spec.value;
    input.addEventListener("input", () => spec.onInput(input.value));

    const selfButton = documentObject.createElement("button");
    selfButton.type = "button";
    const isSelf = spec.value.trim().toLowerCase() === "self";
    selfButton.className = isSelf
        ? "btn btn-xs btn-ghost table-editor-btn is-active"
        : "btn btn-xs btn-ghost table-editor-btn";
    selfButton.textContent = "This doc";
    selfButton.title = "Filter relative to this document (self)";
    selfButton.setAttribute("data-query-field", `${spec.fieldKey}-self`);
    selfButton.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
    selfButton.addEventListener("click", (event) => {
        event.stopPropagation();
        spec.onSetSelf();
    });

    row.append(input, selfButton);
    wrap.append(title, row);
    return wrap;
}

/**
 * Builds a labeled select element for the query builder source grid.
 * @param {Document} documentObject DOM document factory.
 * @param {{ fieldKey?: string, label: string, onChange: (value: string) => void, options: Array<{ label: string, value: string }>, value: string }} spec Select config.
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
    if (spec.fieldKey) {
        select.setAttribute("data-query-field", spec.fieldKey);
    }
    for (const optionSpec of spec.options) {
        const optionElement = documentObject.createElement("option");
        optionElement.value = optionSpec.value;
        optionElement.textContent = optionSpec.label;
        optionElement.selected = optionSpec.value === spec.value;
        select.appendChild(optionElement);
    }
    select.value = spec.value;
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
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = isDanger ? "btn btn-xs btn-ghost btn-ghost-danger" : "btn btn-xs btn-ghost";
    button.textContent = label;
    button.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
    button.addEventListener("click", (event) => {
        event.stopPropagation();
        onClick();
    });
    return button;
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
    const addButton = buildMiniButton(documentObject, addLabel, false, onAdd);
    addButton.disabled = disabled;
    addButton.setAttribute("data-query-action", actionName);
    header.append(heading, addButton);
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
        filters: source.filters.map((filter) => ({
            ...filter,
            ...(Array.isArray(filter.valueKinds) ? { valueKinds: [...filter.valueKinds] } : {}),
            values: [...filter.values],
        })),
        sorts: source.sorts.map((sort) => ({ ...sort })),
        unknownMembers: [...source.unknownMembers],
    };
}

/**
 * Resolves the post-rerender focus target inside `rootElement` from `focusHint` with fallback.
 * @param {HTMLElement} rootElement Mounted editor root.
 * @param {QueryEditorFocusHint | null} focusHint Target focus hint.
 * @param {HTMLElement | null} fallbackElement Default focusable control.
 * @returns {HTMLElement | null}
 */
function resolveEditorFocusTarget(rootElement, focusHint, fallbackElement) {
    if (!focusHint || typeof focusHint.field !== "string") {
        return fallbackElement;
    }
    const entryIndex = Number.isInteger(focusHint.entryIndex) ? focusHint.entryIndex : 0;
    /** @type {string | null} */
    let selector = null;
    switch (focusHint.field) {
        case "target":
            selector = 'select[data-query-field="target"]';
            break;
        case "view-ref":
            selector = 'select[data-query-field="view-ref"]';
            break;
        case "links-to-self":
            selector = 'button[data-query-field="links-to-self"]';
            break;
        case "linked-from-self":
            selector = 'button[data-query-field="linked-from-self"]';
            break;
        case "filter-field":
            selector = `[data-query-filter-field="${entryIndex}"]`;
            break;
        case "filter-op":
            selector = `[data-query-filter-op="${entryIndex}"]`;
            break;
        case "add-filter":
            selector = 'button[data-query-action="add-filter"]';
            break;
        case "column-field":
            selector = `[data-query-column-field="${entryIndex}"]`;
            break;
        case "add-column":
            selector = 'button[data-query-action="add-column"]';
            break;
        case "sort-field":
            selector = `[data-query-sort-field="${entryIndex}"]`;
            break;
        case "add-sort":
            selector = 'button[data-query-action="add-sort"]';
            break;
        default:
            break;
    }
    if (selector !== null) {
        const candidate = /** @type {HTMLButtonElement | HTMLInputElement | HTMLSelectElement | null} */ (
            rootElement.querySelector(selector)
        );
        if (candidate !== null && !candidate.disabled) {
            return candidate;
        }
    }
    return fallbackElement;
}
