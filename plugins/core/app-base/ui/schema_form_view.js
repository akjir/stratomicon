// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Generic `ActiveSchema`-driven resting and inline-edit renderer for any `STRAT-RULESET 0.5.0`
 * entity, Top-Level Block, Nested Sub-Block, or unrecognized Layer 1 `.nom` structure (`NOM-EXT-001`).
 */

import { hasSelectedText, renderInlineFragment } from "./inline.js";
import {
    allocateBase62BlockId,
    defaultArgTokenForSlot,
    findSubBlockRule,
    findSubBlockRulesForParent,
    formatDirectiveLabel,
    getBlockDirectFields,
    getBlockSubBlocks,
    isValidDirectiveName,
    parseNodeAddress,
    scaffoldBlockFromRule,
} from "./nom_ast_helpers.js";
import { autoSizeTextarea } from "./views.js";

const PRIMITIVE_PLACEHOLDERS = new Map([
    ["date", "YYYY-MM-DD"],
    ["entity_id", "10-char Base62 ID"],
    ["float", "0.0"],
    ["ident", "lowercase_ident"],
    ["int", "0"],
    ["node_address", "entityId[:blockId]"],
    ["semver", "0.1.0"],
    ["url", "https://example.org"],
    ["utc_timestamp", "2026-01-01T00:00:00Z"],
]);

/**
 * Renders an entity's direct fields and Top-Level Blocks when no active `entity_handler`
 * Web Component claims `file.entity.directive` (ruleset-only plugins and `UnrecognizedEntity`).
 * @param {HTMLElement} container Mount target element.
 * @param {NomHandlerViewContext} nomContext Entity view context.
 */
export function renderGenericEntityView(container, nomContext) {
    const documentObject = container.ownerDocument;
    const file = nomContext.file;
    if (!file || !file.entity) {
        container.replaceChildren();
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    const fieldsPanel = buildGenericEntityFieldsSection(documentObject, nomContext);
    if (fieldsPanel !== null) {
        fragment.appendChild(fieldsPanel);
    }

    const blocksHost = documentObject.createElement("div");
    blocksHost.className = "blocks-stack generic-entity-blocks";
    fragment.appendChild(blocksHost);
    container.replaceChildren(fragment);

    mountOrderedBlocks(documentObject, blocksHost, file.entity.blocks ?? [], nomContext);
}

/**
 * Renders any Top-Level Block's resting view or inline editor driven strictly by `blockRule`
 * (or lossless Layer 1 token editing when `blockRule` is null).
 * @param {HTMLElement} container Mount target element inside `.block-card`.
 * @param {NomHandlerViewContext} nomContext Block view context.
 */
export function renderGenericBlockView(container, nomContext) {
    const documentObject = container.ownerDocument;
    const block = nomContext.block;
    if (!block) {
        container.replaceChildren();
        return;
    }

    const wrapper = documentObject.createElement("div");
    wrapper.className = nomContext.isEditing
        ? "schema-form-editor field-stack"
        : "schema-form-resting";

    if (nomContext.isEditing && !nomContext.readOnly) {
        renderBlockEditorContents(documentObject, wrapper, block, nomContext);
    } else {
        renderBlockRestingContents(documentObject, wrapper, block, nomContext);
    }

    appendDiagnosticCallouts(documentObject, wrapper, nomContext.diagnostics ?? []);
    container.replaceChildren(wrapper);
}

/**
 * Renders a compact resting or editable section for unrecognized extra direct fields (`NOM-EXT-001`)
 * that a custom Web Component handler does not explicitly manage.
 * @param {Document} documentObject DOM document factory.
 * @param {Array<NomField>} fields Full direct field array.
 * @param {Set<string>} handledNames Field names already rendered by the custom handler.
 * @param {NomHandlerViewContext} nomContext Entity or block view context.
 * @returns {HTMLDivElement | null}
 */
export function buildUnrecognizedFieldsSection(documentObject, fields, handledNames, nomContext) {
    const extraFields = (fields ?? []).filter((field) => !handledNames.has(field.name));
    if (extraFields.length === 0) {
        return null;
    }
    const section = documentObject.createElement("div");
    section.className = "schema-extra-fields";
    const heading = documentObject.createElement("div");
    heading.className = "schema-extra-fields-heading muted-note";
    heading.textContent = "Additional fields";
    section.appendChild(heading);

    const list = documentObject.createElement("dl");
    list.className = "properties-grid";
    for (const field of extraFields) {
        appendRestingFieldRow(documentObject, list, field, null, nomContext);
    }
    section.appendChild(list);
    return section;
}

/**
 * Appends inline Layer 2 diagnostic badges to `parent` when diagnostics exist for the node.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} parent Target container element.
 * @param {Array<ValidationDiagnostic>} diagnostics Diagnostics scoped to this node.
 */
function appendDiagnosticCallouts(documentObject, parent, diagnostics) {
    if (!Array.isArray(diagnostics) || diagnostics.length === 0) {
        return;
    }
    const list = documentObject.createElement("div");
    list.className = "schema-diagnostics-list";
    for (const diagnostic of diagnostics) {
        const badge = documentObject.createElement("div");
        badge.className =
            diagnostic.severity === "error"
                ? "schema-diagnostic-item schema-diagnostic-error"
                : "schema-diagnostic-item schema-diagnostic-warning";
        badge.textContent = `${diagnostic.code}: ${diagnostic.message}`;
        list.appendChild(badge);
    }
    parent.appendChild(list);
}

/**
 * Appends one editable argument control inside `row` matching `slotRule` (or raw token form).
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} row Target row element.
 * @param {NomField} field Mutable field node.
 * @param {number} argIndex Argument position index.
 * @param {ArgSlotRule | null} slotRule Compiled argument slot rule, if known.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @param {{ firstControl: HTMLElement | null, lastTextControl: HTMLInputElement | HTMLTextAreaElement | null }} tracker Focus and format tracker.
 */
function appendEditableArgControl(
    documentObject,
    row,
    field,
    argIndex,
    slotRule,
    nomContext,
    tracker
) {
    const token = field.arguments[argIndex];
    const primitiveType = slotRule?.primitiveType ?? (token.kind === "quoted" ? "string" : "any_scalar");

    if (primitiveType === "bool") {
        const checkbox = buildBoolControl(documentObject, token, nomContext);
        row.appendChild(checkbox);
        if (tracker.firstControl === null) {
            tracker.firstControl = checkbox;
        }
        return;
    }

    if (primitiveType === "enum" && Array.isArray(slotRule?.enumValues) && slotRule.enumValues.length > 0) {
        const select = buildEnumControl(documentObject, token, slotRule.enumValues, nomContext);
        row.appendChild(select);
        if (tracker.firstControl === null) {
            tracker.firstControl = select;
        }
        return;
    }

    const input = buildScalarInputControl(documentObject, token, primitiveType, slotRule, nomContext, tracker);
    row.appendChild(input);
    if (tracker.firstControl === null) {
        tracker.firstControl = input;
    }
}

/**
 * Appends one read-only `<dt>`/`<dd>` field pair into `grid`, rendering interlinks and node addresses safely.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLDListElement} grid Definition list container.
 * @param {NomField} field Direct field statement.
 * @param {FieldRule | WildcardFieldRule | null} fieldRule Matching field rule, if any.
 * @param {NomHandlerViewContext} nomContext Active view context.
 */
function appendRestingFieldRow(documentObject, grid, field, fieldRule, nomContext) {
    const term = documentObject.createElement("dt");
    term.textContent = field.name;
    grid.appendChild(term);

    const definition = documentObject.createElement("dd");
    const tokens = field.arguments ?? [];
    if (tokens.length === 0) {
        const empty = documentObject.createElement("span");
        empty.className = "inline-placeholder";
        empty.textContent = "Empty";
        definition.appendChild(empty);
        grid.appendChild(definition);
        return;
    }

    for (let index = 0; index < tokens.length; index += 1) {
        if (index > 0) {
            definition.appendChild(documentObject.createTextNode(" · "));
        }
        const slotRule = resolveSlotRuleForIndex(fieldRule, index);
        appendRestingTokenNode(documentObject, definition, tokens[index], slotRule, nomContext);
    }
    grid.appendChild(definition);
}

/**
 * Appends one formatted token value into `parent` (clickable entity link, rich text, or plain code).
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} parent Parent element.
 * @param {NomArgToken} token Argument token DTO.
 * @param {ArgSlotRule | null} slotRule Optional compiled slot rule.
 * @param {NomHandlerViewContext} nomContext Active view context.
 */
function appendRestingTokenNode(documentObject, parent, token, slotRule, nomContext) {
    const primitiveType = slotRule?.primitiveType ?? null;
    if (
        (primitiveType === "entity_id" || primitiveType === "node_address") &&
        token.kind === "bare"
    ) {
        const parsed = parseNodeAddress(token.value);
        if (parsed !== null) {
            parent.appendChild(buildAddressLinkChip(documentObject, parsed, nomContext));
            return;
        }
    }

    if (token.kind === "quoted") {
        const lookup = resolveEntityLookup(nomContext);
        parent.appendChild(
            renderInlineFragment(
                documentObject,
                token.value,
                lookup,
                (targetId, blockPath) => nomContext.onNavigateEntity?.(targetId, blockPath),
                { globalObject: nomContext.globalObject ?? null }
            )
        );
        return;
    }

    const code = documentObject.createElement("code");
    code.className = "schema-bare-token";
    code.textContent = token.value;
    parent.appendChild(code);
}

/**
 * Attaches Enter/Ctrl+Enter commit and Escape cancel handlers on a generic schema input element.
 * @param {HTMLInputElement | HTMLTextAreaElement} control Target input element.
 * @param {boolean} multiline Whether Ctrl+Enter commits instead of Enter.
 * @param {NomHandlerViewContext} nomContext Active view context.
 */
function attachEditorKeyHandlers(control, multiline, nomContext) {
    control.addEventListener("keydown", (rawEvent) => {
        const event = /** @type {KeyboardEvent} */ (rawEvent);
        if (event.key === "Escape") {
            event.preventDefault();
            nomContext.onCancelInline?.();
            return;
        }
        const shouldCommit = multiline
            ? event.key === "Enter" && (event.ctrlKey || event.metaKey)
            : event.key === "Enter" && !event.shiftKey;
        if (shouldCommit) {
            event.preventDefault();
            nomContext.onCommitInline?.();
        }
    });
}

/**
 * Builds a clickable entity/node address chip for `entity_id` and `node_address` fields.
 * @param {Document} documentObject DOM document factory.
 * @param {{ blockPath: string | null, entityId: string }} parsed Parsed `NOM-ADDR-001` address.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @returns {HTMLSpanElement}
 */
function buildAddressLinkChip(documentObject, parsed, nomContext) {
    const lookup = resolveEntityLookup(nomContext);
    const resolved = lookup.get(parsed.entityId) ?? null;
    const chip = documentObject.createElement("span");
    chip.className = resolved !== null ? "nom-link" : "nom-link nom-link-broken";
    chip.setAttribute("role", "link");
    chip.tabIndex = 0;
    const labelBase = resolved ? resolved.titlePlain || resolved.id : `${parsed.entityId} (missing)`;
    chip.textContent = parsed.blockPath ? `${labelBase} :${parsed.blockPath}` : labelBase;
    chip.title = parsed.blockPath ? `${parsed.entityId}:${parsed.blockPath}` : parsed.entityId;
    chip.addEventListener("click", (event) => {
        event.stopPropagation();
        if (hasSelectedText(documentObject, nomContext.globalObject ?? null)) {
            return;
        }
        nomContext.onNavigateEntity?.(parsed.entityId, parsed.blockPath);
    });
    return chip;
}

/**
 * Builds a boolean checkbox control bound directly to a `bare` `"true"`/`"false"` argument token.
 * @param {Document} documentObject DOM document factory.
 * @param {NomArgToken} token Mutable argument token.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @returns {HTMLInputElement}
 */
function buildBoolControl(documentObject, token, nomContext) {
    const checkbox = documentObject.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "checkbox-control";
    checkbox.checked = token.value === "true";
    checkbox.addEventListener("change", () => {
        token.kind = "bare";
        token.value = checkbox.checked ? "true" : "false";
        notifyFieldChanged(nomContext);
    });
    return checkbox;
}

/**
 * Builds a `<select>` control for closed `enum` argument slots.
 * @param {Document} documentObject DOM document factory.
 * @param {NomArgToken} token Mutable argument token.
 * @param {Array<string>} enumValues Allowed enum values.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @returns {HTMLSelectElement}
 */
function buildEnumControl(documentObject, token, enumValues, nomContext) {
    const select = documentObject.createElement("select");
    select.className = "select-input";
    const options = enumValues.includes(token.value) ? enumValues : [token.value, ...enumValues];
    for (const candidate of options) {
        const option = documentObject.createElement("option");
        option.value = candidate;
        option.textContent = candidate;
        option.selected = token.value === candidate;
        select.appendChild(option);
    }
    select.addEventListener("change", () => {
        token.kind = "bare";
        token.value = select.value;
        notifyFieldChanged(nomContext);
    });
    return select;
}

/**
 * Builds an editable field row inside a block or entity editor.
 * @param {Document} documentObject DOM document factory.
 * @param {NomField} field Mutable field node.
 * @param {FieldRule | WildcardFieldRule | null} fieldRule Matching compiled rule, if any.
 * @param {boolean} allowNameEdit True when the field key may be renamed (`anyField` or unknown).
 * @param {() => void | null} onRemove Optional callback to remove this field statement.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @param {{ firstControl: HTMLElement | null, lastTextControl: HTMLInputElement | HTMLTextAreaElement | null }} tracker Focus tracker.
 * @returns {HTMLDivElement}
 */
function buildEditableFieldRow(
    documentObject,
    field,
    fieldRule,
    allowNameEdit,
    onRemove,
    nomContext,
    tracker
) {
    const row = documentObject.createElement("div");
    row.className = "field-row schema-field-row";

    if (allowNameEdit) {
        const nameInput = documentObject.createElement("input");
        nameInput.type = "text";
        nameInput.className = "text-input prop-key-input mono-input";
        nameInput.placeholder = "field_name";
        nameInput.setAttribute("aria-label", "Field name");
        nameInput.value = field.name ?? "";
        nameInput.addEventListener("input", () => {
            field.name = nameInput.value.trim();
            nameInput.classList.toggle("input-invalid", !isValidDirectiveName(field.name));
            notifyFieldChanged(nomContext);
        });
        attachEditorKeyHandlers(nameInput, false, nomContext);
        row.appendChild(nameInput);
    } else {
        const label = documentObject.createElement("span");
        label.className = "schema-field-label";
        label.textContent = formatDirectiveLabel(field.name);
        if (fieldRule?.description) {
            label.title = fieldRule.description;
        }
        row.appendChild(label);
    }

    const argsWrap = documentObject.createElement("div");
    argsWrap.className = "schema-field-args";
    appendEditableFieldArgs(documentObject, argsWrap, field, fieldRule, nomContext, tracker);
    row.appendChild(argsWrap);

    if (typeof onRemove === "function") {
        const removeButton = documentObject.createElement("button");
        removeButton.type = "button";
        removeButton.className = "btn btn-xs btn-ghost btn-ghost-danger";
        removeButton.textContent = "Remove";
        removeButton.addEventListener("mousedown", (event) => event.preventDefault());
        removeButton.addEventListener("click", onRemove);
        row.appendChild(removeButton);
    }

    return row;
}

/**
 * Builds the direct entity fields panel for generic entities (without a custom `entity_handler`).
 * @param {Document} documentObject DOM document factory.
 * @param {NomHandlerViewContext} nomContext Entity view context.
 * @returns {HTMLElement | null}
 */
function buildGenericEntityFieldsSection(documentObject, nomContext) {
    const entity = nomContext.file?.entity ?? null;
    const entityRule = nomContext.entityRule ?? null;
    if (!entity) {
        return null;
    }

    const fields = entity.fields ?? [];
    const showEditor = !nomContext.readOnly;
    const section = documentObject.createElement("section");
    section.className = "schema-entity-fields-panel";

    if (entityRule === null) {
        section.appendChild(
            buildUnsupportedNotice(
                documentObject,
                "entity",
                entity.directive,
                nomContext.inactiveHandler ?? null,
                nomContext
            )
        );
    } else {
        const header = documentObject.createElement("div");
        header.className = "schema-entity-meta-header";
        const directiveBadge = documentObject.createElement("span");
        directiveBadge.className = "pill";
        directiveBadge.textContent = entity.directive;
        header.appendChild(directiveBadge);
        if (entityRule.description) {
            const description = documentObject.createElement("span");
            description.className = "muted-note";
            description.textContent = entityRule.description;
            header.appendChild(description);
        }
        section.appendChild(header);
    }

    const ruleByName = indexFieldRulesByName(entityRule?.fields ?? []);
    if (showEditor) {
        const stack = documentObject.createElement("div");
        stack.className = "field-stack";
        renderGenericEntityFieldsStack(documentObject, stack, entity, entityRule, ruleByName, nomContext, -1);
        section.appendChild(stack);
    } else if (fields.length > 0) {
        const grid = documentObject.createElement("dl");
        grid.className = "properties-grid";
        for (const field of fields) {
            const rule = ruleByName.get(field.name) ?? entityRule?.anyField ?? null;
            appendRestingFieldRow(documentObject, grid, field, rule, nomContext);
        }
        section.appendChild(grid);
    }

    return section;
}

/**
 * Builds an `<input>` or `<textarea>` bound to a scalar or string argument token.
 * @param {Document} documentObject DOM document factory.
 * @param {NomArgToken} token Mutable argument token.
 * @param {string} primitiveType Resolved `STRAT-RULESET` primitive type name.
 * @param {ArgSlotRule | null} slotRule Compiled slot rule, if known.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @param {{ firstControl: HTMLElement | null, lastTextControl: HTMLInputElement | HTMLTextAreaElement | null }} tracker Focus tracker.
 * @returns {HTMLInputElement | HTMLTextAreaElement}
 */
function buildScalarInputControl(documentObject, token, primitiveType, slotRule, nomContext, tracker) {
    const useTextarea = primitiveType === "string" && (token.value.includes("\n") || token.value.length > 80);
    const control = useTextarea
        ? documentObject.createElement("textarea")
        : documentObject.createElement("input");

    if (useTextarea) {
        const textarea = /** @type {HTMLTextAreaElement} */ (control);
        textarea.className = "text-area block-auto-textarea";
        textarea.rows = 1;
        textarea.value = token.value ?? "";
    } else {
        const input = /** @type {HTMLInputElement} */ (control);
        input.type = resolveHtmlInputType(primitiveType);
        input.className =
            primitiveType === "string" ? "text-input" : "text-input mono-input";
        input.value = token.value ?? "";
        applyNumericBounds(input, primitiveType, slotRule);
    }

    control.placeholder =
        slotRule?.description ?? PRIMITIVE_PLACEHOLDERS.get(primitiveType) ?? "Value";

    const updateToken = (nextValue) => {
        token.value = nextValue;
        token.kind = resolveTokenKindForPrimitive(primitiveType, token.kind, nextValue);
        if (useTextarea) {
            autoSizeTextarea(/** @type {HTMLTextAreaElement} */ (control));
        }
        notifyFieldChanged(nomContext);
    };

    if (primitiveType === "string") {
        nomContext.registerInlineField?.(control, updateToken);
        control.addEventListener("focus", () => {
            tracker.lastTextControl = control;
        });
        if (tracker.lastTextControl === null) {
            tracker.lastTextControl = control;
        }
    }
    control.addEventListener("input", () => updateToken(control.value));
    attachEditorKeyHandlers(control, useTextarea, nomContext);
    return control;
}

/**
 * Appends an "Add field" control bar when schema rules allow additional optional, repeatable, or wildcard fields.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} parent Target stack container.
 * @param {Array<NomField>} fields Mutable direct field array.
 * @param {EntityRule | BlockRule | SubBlockRule | null} ownerRule Owning entity/block rule, or `null`.
 * @param {() => void} onAdded Callback invoked after appending a field.
 */
function appendAddFieldControls(documentObject, parent, fields, ownerRule, onAdded) {
    const bar = documentObject.createElement("div");
    bar.className = "inline-group schema-add-field-bar";

    for (const rule of ownerRule?.fields ?? []) {
        const existingCount = countFieldsByName(fields, rule.name);
        if (existingCount >= rule.maxOccurrences) {
            continue;
        }
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "btn btn-xs btn-subtle";
        button.textContent = `+ ${formatDirectiveLabel(rule.name)}`;
        button.addEventListener("mousedown", (event) => event.preventDefault());
        button.addEventListener("click", () => {
            fields.push({
                arguments: buildInitialArgsForRule(rule),
                name: rule.name,
            });
            onAdded();
        });
        bar.appendChild(button);
    }

    const canAddWildcard =
        ownerRule === null ||
        ownerRule.anyField !== null ||
        ownerRule.unknownFields === "preserve";
    if (canAddWildcard) {
        const customButton = documentObject.createElement("button");
        customButton.type = "button";
        customButton.className = "btn btn-xs btn-subtle";
        customButton.textContent = "Add field";
        customButton.addEventListener("mousedown", (event) => event.preventDefault());
        customButton.addEventListener("click", () => {
            /** @type {Array<NomArgToken>} */
            const starterArgs = ownerRule?.anyField
                ? buildInitialArgsForRule(ownerRule.anyField)
                : [{ kind: "quoted", value: "" }];
            fields.push({ arguments: starterArgs, name: "field" });
            onAdded();
        });
        bar.appendChild(customButton);
    }

    if (bar.childNodes.length > 0) {
        parent.appendChild(bar);
    }
}

/**
 * Applies inclusive `min` / `max` HTML attributes for `int` and `float` inputs.
 * @param {HTMLInputElement} input Target input element.
 * @param {string} primitiveType Primitive type token.
 * @param {ArgSlotRule | null} slotRule Optional slot rule.
 */
function applyNumericBounds(input, primitiveType, slotRule) {
    if (primitiveType === "int") {
        input.step = "1";
        if (slotRule?.intRange) {
            input.min = String(slotRule.intRange.min);
            input.max = String(slotRule.intRange.max);
        }
    } else if (primitiveType === "float") {
        input.step = "any";
        if (slotRule?.floatRange) {
            input.min = String(slotRule.floatRange.min);
            input.max = String(slotRule.floatRange.max);
        }
    }
}

/**
 * Builds initial argument tokens for a newly added field matching `rule`.
 * @param {FieldRule | WildcardFieldRule} rule Compiled field rule.
 * @returns {Array<NomArgToken>}
 */
function buildInitialArgsForRule(rule) {
    const tokens = [];
    for (const slot of rule?.fixedArgs ?? []) {
        if (!slot.optional) {
            tokens.push(defaultArgTokenForSlot(slot));
        }
    }
    if (rule?.restArg && tokens.length === 0) {
        tokens.push(defaultArgTokenForSlot(rule.restArg));
    }
    return tokens.length > 0 ? tokens : [{ kind: "quoted", value: "" }];
}

/**
 * Counts how many fields in `fields` have `field.name === fieldName`.
 * @param {Array<NomField>} fields Direct field statements.
 * @param {string} fieldName Target `<field_name>`.
 * @returns {number}
 */
function countFieldsByName(fields, fieldName) {
    let count = 0;
    for (const field of fields) {
        if (field?.name === fieldName) {
            count += 1;
        }
    }
    return count;
}

/**
 * Indexes an array of `FieldRule`s by `<field_name>`.
 * @param {Array<FieldRule>} rules Compiled direct field rules.
 * @returns {Map<string, FieldRule>}
 */
function indexFieldRulesByName(rules) {
    /** @type {Map<string, FieldRule>} */
    const map = new Map();
    for (const rule of rules ?? []) {
        if (rule?.name) {
            map.set(rule.name, rule);
        }
    }
    return map;
}

/**
 * Mounts every Top-Level Block sequentially into `blocksHost` via `nomContext.mountBlock`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} blocksHost Stack container.
 * @param {Array<NomBlock>} blocks Ordered Top-Level Blocks.
 * @param {NomHandlerViewContext} nomContext Entity view context.
 */
function mountOrderedBlocks(documentObject, blocksHost, blocks, nomContext) {
    if (blocks.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note empty-blocks-hint";
        empty.textContent = nomContext.readOnly
            ? "This entity has no building blocks yet."
            : "This entity has no building blocks yet. Add a block below to start writing.";
        blocksHost.appendChild(empty);
        return;
    }
    for (let index = 0; index < blocks.length; index += 1) {
        const slot = documentObject.createElement("div");
        slot.className = "block-mount-slot";
        blocksHost.appendChild(slot);
        void nomContext.mountBlock?.(slot, blocks[index], index);
    }
}

/**
 * Notifies the host that a draft field mutated.
 * @param {NomHandlerViewContext} nomContext Active view context.
 */
function notifyFieldChanged(nomContext) {
    nomContext.onDirtyChange?.();
}

/**
 * Renders the editable field and nested sub-block controls for one `NomBlock`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} wrapper Target editor wrapper element.
 * @param {NomBlock} block Mutable draft block node.
 * @param {NomHandlerViewContext} nomContext Active block context.
 */
function renderBlockEditorContents(documentObject, wrapper, block, nomContext) {
    const blockRule = nomContext.blockRule ?? null;
    if (blockRule === null) {
        wrapper.classList.add("schema-unsupported-block");
        wrapper.appendChild(
            buildUnsupportedNotice(
                documentObject,
                "block",
                block.directive,
                nomContext.inactiveHandler ?? null,
                nomContext
            )
        );
    }
    const ruleByName = indexFieldRulesByName(blockRule?.fields ?? []);
    const tracker = { firstControl: null, lastTextControl: null };
    const directFields = getBlockDirectFields(block);

    for (let memberIndex = 0; memberIndex < (block.children ?? []).length; memberIndex += 1) {
        const member = block.children[memberIndex];
        if (member.kind === "field") {
            const rule = ruleByName.get(member.name) ?? blockRule?.anyField ?? null;
            const allowNameEdit = !ruleByName.has(member.name);
            const isRequiredMin =
                rule !== null &&
                "name" in rule &&
                rule.minOccurrences >= 1 &&
                countFieldsByName(directFields, member.name) <= rule.minOccurrences;
            const onRemove = isRequiredMin
                ? null
                : () => {
                      block.children.splice(memberIndex, 1);
                      nomContext.onDirtyChange?.();
                      nomContext.onRerender?.(null);
                  };
            wrapper.appendChild(
                buildEditableFieldRow(
                    documentObject,
                    member,
                    rule,
                    allowNameEdit,
                    onRemove,
                    nomContext,
                    tracker
                )
            );
        } else if (member.kind === "sub_block") {
            wrapper.appendChild(
                buildEditableSubBlockCard(documentObject, block, member, memberIndex, blockRule, nomContext, tracker)
            );
        }
    }

    appendBlockEditorAddBar(documentObject, wrapper, block, blockRule, nomContext);

    if (tracker.firstControl !== null) {
        nomContext.onRegisterFocusTarget?.(tracker.firstControl);
    }
    if (tracker.lastTextControl !== null) {
        nomContext.onRegisterFormatHandler?.((formatKind) => {
            if (tracker.lastTextControl !== null) {
                nomContext.onApplyFormat?.(tracker.lastTextControl, formatKind);
            }
        });
    }
}

/**
 * Appends "Add field" and "Add sub-block" controls to a generic block editor.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} wrapper Target editor wrapper.
 * @param {NomBlock} block Mutable block node.
 * @param {BlockRule | SubBlockRule | null} blockRule Compiled rule for `block`.
 * @param {NomHandlerViewContext} nomContext Active view context.
 */
function appendBlockEditorAddBar(documentObject, wrapper, block, blockRule, nomContext) {
    const directFields = getBlockDirectFields(block);
    const fakeFieldList = [...directFields];
    appendAddFieldControls(documentObject, wrapper, fakeFieldList, blockRule, () => {
        const added = fakeFieldList[fakeFieldList.length - 1];
        if (added) {
            block.children.push({
                arguments: added.arguments,
                kind: "field",
                name: added.name,
            });
            nomContext.onDirtyChange?.();
            nomContext.onRerender?.(null);
        }
    });

    const allowedSubBlocks = findSubBlockRulesForParent(nomContext.activeSchema, blockRule);
    if (allowedSubBlocks.length === 0) {
        return;
    }
    const subBar = documentObject.createElement("div");
    subBar.className = "inline-group schema-add-subblock-bar";
    for (const subRule of allowedSubBlocks) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "btn btn-xs btn-subtle";
        button.textContent = `+ ${formatDirectiveLabel(subRule.directive)}`;
        button.addEventListener("mousedown", (event) => event.preventDefault());
        button.addEventListener("click", () => {
            const subId = allocateBase62BlockId(nomContext.file);
            const created = scaffoldBlockFromRule(subRule, subId, subRule.directive);
            block.children.push({ ...created, kind: "sub_block" });
            nomContext.onDirtyChange?.();
            nomContext.onRerender?.(null);
        });
        subBar.appendChild(button);
    }
    wrapper.appendChild(subBar);
}

/**
 * Builds an editable card for one Nested Sub-Block inside a generic block editor.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} parentBlock Enclosing parent block.
 * @param {NomBlock} subBlock Nested sub-block node.
 * @param {number} memberIndex Member position inside `parentBlock.children`.
 * @param {BlockRule | SubBlockRule | null} parentRule Compiled parent rule.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @param {{ firstControl: HTMLElement | null, lastTextControl: HTMLInputElement | HTMLTextAreaElement | null }} tracker Focus tracker.
 * @returns {HTMLDivElement}
 */
function buildEditableSubBlockCard(
    documentObject,
    parentBlock,
    subBlock,
    memberIndex,
    parentRule,
    nomContext,
    tracker
) {
    const subRule = findSubBlockRule(nomContext.activeSchema, parentRule, subBlock.directive);
    const card = documentObject.createElement("div");
    card.className = "schema-subblock-card";

    const header = documentObject.createElement("div");
    header.className = "schema-subblock-header";
    const title = documentObject.createElement("span");
    title.className = "pill";
    title.textContent = `${formatDirectiveLabel(subBlock.directive)} :${subBlock.id}`;
    header.appendChild(title);

    const removeButton = documentObject.createElement("button");
    removeButton.type = "button";
    removeButton.className = "btn btn-xs btn-ghost btn-ghost-danger";
    removeButton.textContent = "Remove";
    removeButton.addEventListener("mousedown", (event) => event.preventDefault());
    removeButton.addEventListener("click", () => {
        parentBlock.children.splice(memberIndex, 1);
        nomContext.onDirtyChange?.();
        nomContext.onRerender?.(null);
    });
    header.appendChild(removeButton);
    card.appendChild(header);

    const ruleByName = indexFieldRulesByName(subRule?.fields ?? []);
    const subFields = getBlockDirectFields(subBlock);
    for (let childIndex = 0; childIndex < (subBlock.children ?? []).length; childIndex += 1) {
        const child = subBlock.children[childIndex];
        if (child.kind === "field") {
            const rule = ruleByName.get(child.name) ?? subRule?.anyField ?? null;
            const isRequiredMin =
                rule !== null &&
                "name" in rule &&
                rule.minOccurrences >= 1 &&
                countFieldsByName(subFields, child.name) <= rule.minOccurrences;
            const onRemoveChild = isRequiredMin
                ? null
                : () => {
                      subBlock.children.splice(childIndex, 1);
                      nomContext.onDirtyChange?.();
                      nomContext.onRerender?.(null);
                  };
            card.appendChild(
                buildEditableFieldRow(
                    documentObject,
                    child,
                    rule,
                    !ruleByName.has(child.name),
                    onRemoveChild,
                    nomContext,
                    tracker
                )
            );
        }
    }
    return card;
}

/**
 * Renders the minimal resting Display view for one generic `NomBlock` and its nested sub-blocks.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} wrapper Target resting container.
 * @param {NomBlock} block Block AST node.
 * @param {NomHandlerViewContext} nomContext Active block context.
 * @param {boolean} [isSubBlock] True when rendering a nested sub-block inside a Top-Level Block.
 */
function renderBlockRestingContents(documentObject, wrapper, block, nomContext, isSubBlock = false) {
    const blockRule = nomContext.blockRule ?? null;
    const ruleByName = indexFieldRulesByName(blockRule?.fields ?? []);
    const fields = getBlockDirectFields(block);
    const subBlocks = getBlockSubBlocks(block);

    if (blockRule === null && !isSubBlock) {
        wrapper.classList.add("schema-unsupported-block");
        wrapper.appendChild(
            buildUnsupportedNotice(
                documentObject,
                "block",
                block.directive,
                nomContext.inactiveHandler ?? null,
                nomContext
            )
        );
    } else {
        const header = documentObject.createElement("div");
        header.className = "schema-resting-header";
        const badge = documentObject.createElement("span");
        badge.className = "pill";
        badge.textContent = formatDirectiveLabel(block.directive);
        header.appendChild(badge);
        wrapper.appendChild(header);
    }

    if (fields.length === 0 && subBlocks.length === 0) {
        const empty = documentObject.createElement("span");
        empty.className = "inline-placeholder";
        empty.textContent = nomContext.readOnly ? "Empty block" : "Empty block. Click to edit...";
        wrapper.appendChild(empty);
        return;
    }

    if (fields.length > 0) {
        const grid = documentObject.createElement("dl");
        grid.className = "properties-grid";
        for (const field of fields) {
            const rule = ruleByName.get(field.name) ?? blockRule?.anyField ?? null;
            appendRestingFieldRow(documentObject, grid, field, rule, nomContext);
        }
        wrapper.appendChild(grid);
    }

    for (const subBlock of subBlocks) {
        const subRule = findSubBlockRule(nomContext.activeSchema, blockRule, subBlock.directive);
        const subBox = documentObject.createElement("div");
        subBox.className = "schema-subblock-resting";
        renderBlockRestingContents(
            documentObject,
            subBox,
            subBlock,
            {
                ...nomContext,
                block: subBlock,
                blockRule: /** @type {BlockRule | null} */ (/** @type {unknown} */ (subRule)),
            },
            true
        );
        wrapper.appendChild(subBox);
    }
}

/**
 * Builds a visually distinct notice banner for a block or entity whose schema and handler are
 * currently unavailable (disabled plugin, missing prefixed plugin, or unrecognized directive).
 * @param {Document} documentObject DOM document factory.
 * @param {"block" | "entity"} kind Node category.
 * @param {string} directive Raw `.nom` directive identifier.
 * @param {Readonly<InactiveNomHandlerMatch> | null} inactiveHandler Matching installed-but-inactive handler, if any.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @returns {HTMLDivElement}
 */
function buildUnsupportedNotice(documentObject, kind, directive, inactiveHandler, nomContext) {
    const noticeMeta = describeUnsupportedNode(kind, directive, inactiveHandler);
    const notice = documentObject.createElement("div");
    notice.className = "schema-unsupported-notice";
    notice.setAttribute("role", "status");
    notice.setAttribute("data-unsupported-reason", noticeMeta.reason);

    const header = documentObject.createElement("div");
    header.className = "schema-unsupported-header";

    const titleGroup = documentObject.createElement("div");
    titleGroup.className = "schema-unsupported-title";
    if (typeof nomContext.createIcon === "function") {
        titleGroup.appendChild(nomContext.createIcon("plug", "ui-icon-xs schema-unsupported-icon"));
    }

    const badge = documentObject.createElement("span");
    badge.className = "pill schema-unsupported-badge";
    badge.textContent = noticeMeta.badge;
    titleGroup.appendChild(badge);

    const directiveCode = documentObject.createElement("code");
    directiveCode.className = "schema-unsupported-directive";
    directiveCode.textContent = directive;
    titleGroup.appendChild(directiveCode);
    header.appendChild(titleGroup);

    if (typeof nomContext.onOpenPluginSettings === "function") {
        const settingsButton = documentObject.createElement("button");
        settingsButton.type = "button";
        settingsButton.className = "btn btn-xs btn-subtle schema-unsupported-action";
        settingsButton.textContent = "Open plugin settings";
        settingsButton.addEventListener("mousedown", (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        settingsButton.addEventListener("click", (event) => {
            event.stopPropagation();
            nomContext.onOpenPluginSettings?.();
        });
        header.appendChild(settingsButton);
    }

    notice.appendChild(header);

    const message = documentObject.createElement("p");
    message.className = "schema-unsupported-message";
    message.textContent = noticeMeta.message;
    notice.appendChild(message);
    return notice;
}

/**
 * Resolves the Sentence-case badge, reason code, and explanatory notice copy for an unsupported node.
 * @param {"block" | "entity"} kind Node category.
 * @param {string} directive Raw `.nom` directive identifier.
 * @param {Readonly<InactiveNomHandlerMatch> | null} inactiveHandler Matching installed-but-inactive handler, if any.
 * @returns {{ badge: string, message: string, reason: string }}
 */
function describeUnsupportedNode(kind, directive, inactiveHandler) {
    if (inactiveHandler !== null) {
        const pluginLabel = inactiveHandler.pluginName || inactiveHandler.pluginId;
        const pluginId = inactiveHandler.pluginId;
        const status = inactiveHandler.status || "disabled";
        if (status === "disabled_by_external_policy") {
            return {
                badge: "External plugins off",
                message: `Provided by external plugin "${pluginLabel}" (${pluginId}). Enable external plugins in Settings to render this ${kind}.`,
                reason: status,
            };
        }
        if (status === "disabled_by_wasm") {
            return {
                badge: "WASM disabled",
                message: `Provided by plugin "${pluginLabel}" (${pluginId}). Enable WebAssembly in Settings to render this ${kind}.`,
                reason: status,
            };
        }
        if (status === "pending_wasm_approval") {
            return {
                badge: "Approval required",
                message: `Provided by plugin "${pluginLabel}" (${pluginId}), which requires approval in Settings to render this ${kind}.`,
                reason: status,
            };
        }
        return {
            badge: "Plugin disabled",
            message: `Rendered by disabled plugin "${pluginLabel}" (${pluginId}). Raw fields are preserved below.`,
            reason: status,
        };
    }

    const underscoreIndex = directive.indexOf("_");
    const fallbackBadge = kind === "entity" ? "Unsupported entity" : "Unsupported block";
    if (underscoreIndex > 0) {
        const prefix = directive.slice(0, underscoreIndex);
        return {
            badge: fallbackBadge,
            message: `No active plugin handles "${directive}" (plugin prefix "${prefix}"). Raw fields are preserved below.`,
            reason: "missing_plugin",
        };
    }
    return {
        badge: fallbackBadge,
        message: `No active plugin or schema supports "${directive}". Raw fields are preserved below.`,
        reason: "unsupported",
    };
}

/**
 * Resolves an `EntitySummary` lookup map from `nomContext.entityLookup` or `nomContext.entities`.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @returns {Map<string, EntitySummary>}
 */
function resolveEntityLookup(nomContext) {
    if (nomContext.entityLookup instanceof Map) {
        return nomContext.entityLookup;
    }
    /** @type {Map<string, EntitySummary>} */
    const lookup = new Map();
    for (const summary of nomContext.entities ?? []) {
        if (summary?.id) {
            lookup.set(summary.id, summary);
        }
    }
    return lookup;
}

/**
 * Maps a `STRAT-RULESET 0.5.0` primitive type token to an HTML `<input type="...">`.
 * @param {string} primitiveType Lowercase primitive type token.
 * @returns {string}
 */
function resolveHtmlInputType(primitiveType) {
    if (primitiveType === "int" || primitiveType === "float") {
        return "number";
    }
    if (primitiveType === "date") {
        return "date";
    }
    if (primitiveType === "url") {
        return "url";
    }
    return "text";
}

/**
 * Resolves the `ArgSlotRule` governing zero-based argument position `argIndex` inside `fieldRule`.
 * @param {FieldRule | WildcardFieldRule | null} fieldRule Compiled field rule or `null`.
 * @param {number} argIndex Zero-based argument index.
 * @returns {ArgSlotRule | null}
 */
function resolveSlotRuleForIndex(fieldRule, argIndex) {
    if (!fieldRule) {
        return null;
    }
    const fixedArgs = fieldRule.fixedArgs ?? [];
    if (argIndex < fixedArgs.length) {
        return fixedArgs[argIndex] ?? null;
    }
    return fieldRule.restArg ?? null;
}

/**
 * Appends editable argument controls for `field`, including `+ Value` and remove buttons for variadic `arg rest` slots.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} argsWrap Target arguments wrapper element.
 * @param {NomField} field Mutable field node.
 * @param {FieldRule | WildcardFieldRule | null} fieldRule Matching compiled rule, if any.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @param {{ firstControl: HTMLElement | null, lastTextControl: HTMLInputElement | HTMLTextAreaElement | null }} tracker Focus tracker.
 */
function appendEditableFieldArgs(documentObject, argsWrap, field, fieldRule, nomContext, tracker) {
    const restArg = fieldRule?.restArg ?? null;
    const fixedCount = fieldRule?.fixedArgs?.length ?? 0;
    const minTotalArgs =
        restArg !== null
            ? fixedCount + (Number.isSafeInteger(restArg.minArgs) ? restArg.minArgs : 1)
            : fixedCount;
    const maxTotalArgs =
        restArg !== null
            ? fixedCount + (Number.isSafeInteger(restArg.maxArgs) ? restArg.maxArgs : 64)
            : fixedCount;

    for (let argIndex = 0; argIndex < field.arguments.length; argIndex += 1) {
        const slotRule = resolveSlotRuleForIndex(fieldRule, argIndex);
        const canRemoveArg =
            restArg !== null && argIndex >= fixedCount && field.arguments.length > minTotalArgs;
        if (!canRemoveArg) {
            appendEditableArgControl(documentObject, argsWrap, field, argIndex, slotRule, nomContext, tracker);
            continue;
        }
        const itemWrap = documentObject.createElement("div");
        itemWrap.className = "inline-group";
        appendEditableArgControl(documentObject, itemWrap, field, argIndex, slotRule, nomContext, tracker);
        const removeArgButton = documentObject.createElement("button");
        removeArgButton.type = "button";
        removeArgButton.className = "btn btn-xs btn-ghost btn-ghost-danger";
        removeArgButton.textContent = "×";
        removeArgButton.setAttribute("aria-label", `Remove ${field.name} value`);
        removeArgButton.addEventListener("mousedown", (event) => event.preventDefault());
        removeArgButton.addEventListener("click", () => {
            field.arguments.splice(argIndex, 1);
            notifyFieldChanged(nomContext);
            nomContext.onRerender?.(null);
        });
        itemWrap.appendChild(removeArgButton);
        argsWrap.appendChild(itemWrap);
    }

    if (restArg !== null && field.arguments.length < maxTotalArgs) {
        const addValueButton = documentObject.createElement("button");
        addValueButton.type = "button";
        addValueButton.className = "btn btn-xs btn-subtle";
        addValueButton.textContent = "+ Value";
        addValueButton.addEventListener("mousedown", (event) => event.preventDefault());
        addValueButton.addEventListener("click", () => {
            field.arguments.push(defaultArgTokenForSlot(restArg));
            nomContext.onRerender?.(null);
        });
        argsWrap.appendChild(addValueButton);
    }
}

/**
 * Renders and locally refreshes the editable direct-field stack for a generic entity view.
 * Adding optional or variadic fields renders an editable row immediately without forcing a
 * premature save on empty values that fail Layer 2 length constraints.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} stack Target `.field-stack` container.
 * @param {NomEntity} entity Mutable draft entity node.
 * @param {EntityRule | null} entityRule Matching compiled entity rule, if any.
 * @param {Map<string, FieldRule>} ruleByName Indexed named entity field rules.
 * @param {NomHandlerViewContext} nomContext Active entity view context.
 * @param {number} focusFieldIndex Optional row index whose first input should receive focus (`-1` for none).
 */
function renderGenericEntityFieldsStack(
    documentObject,
    stack,
    entity,
    entityRule,
    ruleByName,
    nomContext,
    focusFieldIndex
) {
    if (!Array.isArray(entity.fields)) {
        entity.fields = [];
    }
    const fields = entity.fields;
    stack.replaceChildren();
    const rerenderStack = (nextFocusIndex = -1) =>
        renderGenericEntityFieldsStack(
            documentObject,
            stack,
            entity,
            entityRule,
            ruleByName,
            nomContext,
            nextFocusIndex
        );
    const entityEditContext = {
        ...nomContext,
        onCommitInline: () => {
            if (nomContext.file) {
                nomContext.onMutateFile?.(nomContext.file);
            }
        },
        onDirtyChange: () => {
            if (nomContext.file) {
                nomContext.onInputFile?.(nomContext.file);
            }
        },
        onRerender: () => {
            rerenderStack(-1);
        },
    };

    /** @type {HTMLElement | null} */
    let focusElement = null;
    for (let index = 0; index < fields.length; index += 1) {
        const field = fields[index];
        const rule = ruleByName.get(field.name) ?? entityRule?.anyField ?? null;
        const isRequiredSingle =
            rule !== null &&
            "name" in rule &&
            rule.minOccurrences >= 1 &&
            countFieldsByName(fields, field.name) <= rule.minOccurrences;
        const allowNameEdit = !ruleByName.has(field.name);
        const onRemove = isRequiredSingle
            ? null
            : () => {
                  fields.splice(index, 1);
                  rerenderStack(-1);
                  if (nomContext.file) {
                      nomContext.onMutateFile?.(nomContext.file);
                  }
              };
        const rowTracker = { firstControl: null, lastTextControl: null };
        stack.appendChild(
            buildEditableFieldRow(
                documentObject,
                field,
                rule,
                allowNameEdit,
                onRemove,
                entityEditContext,
                rowTracker
            )
        );
        if (index === focusFieldIndex && rowTracker.firstControl !== null) {
            focusElement = rowTracker.firstControl;
        }
    }

    appendAddFieldControls(documentObject, stack, fields, entityRule, () => {
        rerenderStack(fields.length - 1);
    });

    if (focusElement !== null && typeof focusElement.focus === "function") {
        focusElement.focus();
    }
}

/**
 * Determines the canonical Layer 1 token kind (`bare` or `quoted`) for an edited value.
 * @param {string} primitiveType Resolved primitive type token.
 * @param {"bare" | "quoted"} currentKind Existing token form.
 * @param {string} nextValue Updated input value.
 * @returns {"bare" | "quoted"}
 */
function resolveTokenKindForPrimitive(primitiveType, currentKind, nextValue) {
    if (primitiveType === "string" || primitiveType === "url") {
        return "quoted";
    }
    if (primitiveType === "any_scalar") {
        if (currentKind === "quoted" || nextValue.length === 0 || /[\s{}#"]/.test(nextValue)) {
            return "quoted";
        }
        return "bare";
    }
    return "bare";
}
