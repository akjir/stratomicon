// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Generic `ActiveSchema`-driven resting and inline-edit renderer for any `STRAT-RULESET 0.5.0`
 * entity, Top-Level Block, Nested Sub-Block, or unrecognized Layer 1 `.nom` structure (`NOM-EXT-001`).
 */

import { mountEntityBlockSlots } from "./block_ui_helpers.js";
import {
    findBlockRuleForEntityNode,
    findSubBlockRule,
    formatDirectiveLabel,
    getBlockDirectFields,
    getBlockSubBlocks,
} from "./nom_ast_helpers.js";
import {
    appendDiagnosticCallouts,
    buildUnsupportedNotice,
} from "./schema_fallback_cards.js";
import {
    appendAddFieldControls,
    appendRestingFieldRow,
    buildEditableFieldRow,
    countFieldsByName,
    indexFieldRulesByName,
} from "./schema_field_controls.js";
import {
    MAX_BLOCK_DEPTH,
    appendBlockEditorAddBar,
    buildEditableSubBlockCard,
} from "./schema_subblock_editor.js";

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

    const canEditVisually =
        nomContext.isEditing && !nomContext.readOnly && (nomContext.blockRule ?? null) !== null;
    const wrapper = documentObject.createElement("div");
    wrapper.className = canEditVisually
        ? "schema-form-editor field-stack"
        : "schema-form-resting";

    if (canEditVisually) {
        renderBlockEditorContents(documentObject, wrapper, block, nomContext);
    } else {
        renderBlockRestingContents(documentObject, wrapper, block, nomContext, false, 1);
    }

    appendDiagnosticCallouts(documentObject, wrapper, nomContext.diagnostics ?? []);
    container.replaceChildren(wrapper);
}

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

    mountEntityBlockSlots(documentObject, blocksHost, file.entity.blocks ?? [], nomContext, "entity");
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
                      const liveIndex = block.children.indexOf(member);
                      if (liveIndex !== -1) {
                          block.children.splice(liveIndex, 1);
                          nomContext.onDirtyChange?.();
                          nomContext.onRerender?.(null);
                      }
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
                buildEditableSubBlockCard(
                    documentObject,
                    block,
                    member,
                    memberIndex,
                    blockRule,
                    nomContext,
                    tracker,
                    2
                )
            );
        }
    }

    appendBlockEditorAddBar(documentObject, wrapper, block, blockRule, nomContext, 1);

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
 * Renders the minimal resting Display view for one generic `NomBlock` and its nested sub-blocks.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} wrapper Target resting container.
 * @param {NomBlock} block Block AST node.
 * @param {NomHandlerViewContext} nomContext Active block context.
 * @param {boolean} [isSubBlock] True when rendering a nested sub-block inside a Top-Level Block.
 * @param {number} [depth] Current block nesting depth (`1..=MAX_BLOCK_DEPTH`).
 */
function renderBlockRestingContents(
    documentObject,
    wrapper,
    block,
    nomContext,
    isSubBlock = false,
    depth = 1
) {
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

    if (depth >= MAX_BLOCK_DEPTH) {
        return;
    }
    for (const subBlock of subBlocks) {
        const subRule =
            findSubBlockRule(nomContext.activeSchema, blockRule, subBlock.directive) ??
            (blockRule?.embedBlocks && !nomContext.embedded
                ? findBlockRuleForEntityNode(
                      nomContext.activeSchema,
                      nomContext.file?.entity,
                      subBlock.directive
                  )
                : null);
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
                embedded: Boolean(
                    nomContext.embedded ||
                        (blockRule?.embedBlocks && subRule !== null && "appliesTo" in subRule)
                ),
            },
            true,
            depth + 1
        );
        wrapper.appendChild(subBox);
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
