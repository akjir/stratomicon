// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Typed resting and inline-edit field row controls driven by `STRAT-RULESET 0.5.0` `FieldRule`s.
 */

import {
    attachInlineKeyHandlers,
    bindRoleLinkActivation,
    createAppDocsToggle,
    preventMouseDownFocusLoss,
    resolveEntityLookup,
} from "./block_ui_helpers.js";
import { renderInlineFragment } from "./inline.js";
import {
    defaultArgTokenForSlot,
    formatDirectiveLabel,
    isValidDirectiveName,
    parseNodeAddress,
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
 * Appends an "Add field" control bar when schema rules allow additional optional, repeatable, or wildcard fields.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} parent Target stack container.
 * @param {Array<NomField>} fields Mutable direct field array.
 * @param {EntityRule | BlockRule | SubBlockRule | null} ownerRule Owning entity/block rule, or `null`.
 * @param {() => void} onAdded Callback invoked after appending a field.
 */
export function appendAddFieldControls(documentObject, parent, fields, ownerRule, onAdded) {
    const bar = documentObject.createElement("div");
    bar.className = "inline-group schema-add-field-bar";

    for (const rule of ownerRule?.fields ?? []) {
        const existingCount = countFieldsByName(fields, rule.name);
        if (existingCount >= rule.maxOccurrences) {
            continue;
        }
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "btn btn-xs";
        button.textContent = `+ ${formatDirectiveLabel(rule.name)}`;
        preventMouseDownFocusLoss(button);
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
        customButton.className = "btn btn-xs";
        customButton.textContent = "Add field";
        preventMouseDownFocusLoss(customButton);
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
 * Appends editable argument controls for `field`, including `+ Value` and remove buttons for variadic `arg rest` slots.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} argsWrap Target arguments wrapper element.
 * @param {NomField} field Mutable field node.
 * @param {FieldRule | WildcardFieldRule | null} fieldRule Matching compiled rule, if any.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @param {{ firstControl: HTMLElement | null, lastTextControl: HTMLInputElement | HTMLTextAreaElement | null }} tracker Focus tracker.
 */
export function appendEditableFieldArgs(documentObject, argsWrap, field, fieldRule, nomContext, tracker) {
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
        preventMouseDownFocusLoss(removeArgButton);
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
        addValueButton.className = "btn btn-xs";
        addValueButton.textContent = "+ Value";
        preventMouseDownFocusLoss(addValueButton);
        addValueButton.addEventListener("click", () => {
            field.arguments.push(defaultArgTokenForSlot(restArg));
            notifyFieldChanged(nomContext);
            nomContext.onRerender?.(null);
        });
        argsWrap.appendChild(addValueButton);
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
export function appendRestingFieldRow(documentObject, grid, field, fieldRule, nomContext) {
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
 * Builds an editable field row inside a block or entity editor.
 * @param {Document} documentObject DOM document factory.
 * @param {NomField} field Mutable field node.
 * @param {FieldRule | WildcardFieldRule | null} fieldRule Matching compiled rule, if any.
 * @param {boolean} allowNameEdit True when the field key may be renamed (`anyField` or unknown).
 * @param {(() => void) | null} onRemove Optional callback to remove this field statement.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @param {{ firstControl: HTMLElement | null, lastTextControl: HTMLInputElement | HTMLTextAreaElement | null }} tracker Focus tracker.
 * @returns {HTMLDivElement}
 */
export function buildEditableFieldRow(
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
        nameInput.dataset.nomPlainInput = "true";
        nameInput.placeholder = "field_name";
        nameInput.setAttribute("aria-label", "Field name");
        nameInput.value = field.name ?? "";
        nameInput.addEventListener("input", () => {
            field.name = nameInput.value.trim();
            nameInput.classList.toggle("input-invalid", !isValidDirectiveName(field.name));
            notifyFieldChanged(nomContext);
        });
        attachInlineKeyHandlers(nameInput, false, nomContext);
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
        preventMouseDownFocusLoss(removeButton);
        removeButton.addEventListener("click", onRemove);
        row.appendChild(removeButton);
    }

    return row;
}

/**
 * Counts how many fields in `fields` have `field.name === fieldName`.
 * @param {Array<NomField>} fields Direct field statements.
 * @param {string} fieldName Target `<field_name>`.
 * @returns {number}
 */
export function countFieldsByName(fields, fieldName) {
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
export function indexFieldRulesByName(rules) {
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
 * Notifies the host that a draft field mutated.
 * @param {NomHandlerViewContext} nomContext Active view context.
 */
export function notifyFieldChanged(nomContext) {
    nomContext.onDirtyChange?.();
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
        const toggle = buildBoolControl(documentObject, token, field.name, nomContext);
        row.appendChild(toggle.root);
        if (tracker.firstControl === null) {
            tracker.firstControl = toggle.button;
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
                {
                    globalObject: nomContext.globalObject ?? null,
                    onOpenExternalLink: nomContext.onOpenExternalLink ?? null,
                }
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
 * Builds a keyboard- and click-accessible entity/node address chip for `entity_id` and `node_address` fields.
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
    chip.dataset.linkTargetId = parsed.entityId;
    if (parsed.blockPath) {
        chip.dataset.linkBlockId = parsed.blockPath;
    }
    const labelBase = resolved ? resolved.titlePlain || resolved.id : `${parsed.entityId} (missing)`;
    chip.textContent = parsed.blockPath ? `${labelBase} :${parsed.blockPath}` : labelBase;
    chip.title = parsed.blockPath ? `${parsed.entityId}:${parsed.blockPath}` : parsed.entityId;
    bindRoleLinkActivation(
        chip,
        () => nomContext.onNavigateEntity?.(parsed.entityId, parsed.blockPath),
        nomContext.globalObject ?? null
    );
    return chip;
}

/**
 * Builds a boolean bubble toggle switch (`role="switch"`, `.skit-toggle`) bound directly to a
 * `bare` `"true"`/`"false"` argument token.
 * @param {Document} documentObject DOM document factory.
 * @param {NomArgToken} token Mutable argument token.
 * @param {string} fieldName Owning schema field name for accessible switch labeling.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @returns {{ button: HTMLButtonElement & { checked: boolean }, root: HTMLElement }}
 */
function buildBoolControl(documentObject, token, fieldName, nomContext) {
    const ui = /** @type {Readonly<StratomiconUiApi> | null} */ (nomContext?.ui ?? null);
    const label = fieldName ? formatDirectiveLabel(fieldName) : "Boolean value";
    const toggle = createAppDocsToggle(documentObject, ui, {
        ariaLabel: label,
        checked: token.value === "true",
        onChange: (checked) => {
            token.kind = "bare";
            token.value = checked ? "true" : "false";
            notifyFieldChanged(nomContext);
        },
        preventFocusLoss: true,
    });
    return { button: toggle.button, root: toggle.root };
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
    if (rule?.restArg) {
        const minRest = Number.isSafeInteger(rule.restArg.minArgs) && rule.restArg.minArgs > 0
            ? rule.restArg.minArgs
            : tokens.length === 0
              ? 1
              : 0;
        for (let count = 0; count < minRest; count += 1) {
            tokens.push(defaultArgTokenForSlot(rule.restArg));
        }
    }
    return tokens.length > 0 ? tokens : [{ kind: "quoted", value: "" }];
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
        if (primitiveType !== "string") {
            input.dataset.nomPlainInput = "true";
        }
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
    attachInlineKeyHandlers(control, useTextarea, nomContext);
    return control;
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
