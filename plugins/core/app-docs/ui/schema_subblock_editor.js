// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Recursive Nested Sub-Block editor and add-bar builders bounded by `MAX_BLOCK_DEPTH = 8`.
 */

import { preventMouseDownFocusLoss } from "./block_ui_helpers.js";
import {
    allocateBase62BlockId,
    findBlockRuleForEntityNode,
    findSubBlockRule,
    findSubBlockRulesForParent,
    formatDirectiveLabel,
    getBlockDirectFields,
    scaffoldBlockFromRule,
} from "./nom_ast_helpers.js";
import {
    appendAddFieldControls,
    buildEditableFieldRow,
    countFieldsByName,
    indexFieldRulesByName,
} from "./schema_field_controls.js";

export const MAX_BLOCK_DEPTH = 8;

/**
 * Appends "Add field" and bounded "Add sub-block" controls to a generic block or sub-block editor.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} wrapper Target editor wrapper.
 * @param {NomBlock} block Mutable block node.
 * @param {BlockRule | SubBlockRule | null} blockRule Compiled rule for `block`.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @param {number} [depth] Current block depth (`1` for Top-Level Block, `2..8` for nested sub-blocks).
 */
export function appendBlockEditorAddBar(
    documentObject,
    wrapper,
    block,
    blockRule,
    nomContext,
    depth = 1
) {
    const directFields = getBlockDirectFields(block);
    const fakeFieldList = [...directFields];
    appendAddFieldControls(documentObject, wrapper, fakeFieldList, blockRule, () => {
        const added = fakeFieldList[fakeFieldList.length - 1];
        if (added) {
            if (!Array.isArray(block.children)) {
                block.children = [];
            }
            block.children.push({
                arguments: added.arguments,
                kind: "field",
                name: added.name,
            });
            nomContext.onDirtyChange?.();
            nomContext.onRerender?.(null);
        }
    });

    if (depth >= MAX_BLOCK_DEPTH) {
        return;
    }

    const allowedSubBlocks = findSubBlockRulesForParent(nomContext.activeSchema, blockRule);
    if (allowedSubBlocks.length === 0) {
        return;
    }
    const subBar = documentObject.createElement("div");
    subBar.className = "inline-group schema-add-subblock-bar";
    for (const subRule of allowedSubBlocks) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "btn btn-xs";
        button.textContent = `+ ${formatDirectiveLabel(subRule.directive)}`;
        preventMouseDownFocusLoss(button);
        button.addEventListener("click", () => {
            if (!Array.isArray(block.children)) {
                block.children = [];
            }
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
 * Builds an editable card for one Nested Sub-Block inside a generic block editor, recursively
 * rendering nested sub-blocks across depths `2..8` bounded by `MAX_BLOCK_DEPTH`.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} parentBlock Enclosing parent block.
 * @param {NomBlock} subBlock Nested sub-block node.
 * @param {number} memberIndex Member position inside `parentBlock.children`.
 * @param {BlockRule | SubBlockRule | null} parentRule Compiled parent rule.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @param {{ firstControl: HTMLElement | null, lastTextControl: HTMLInputElement | HTMLTextAreaElement | null }} tracker Focus tracker.
 * @param {number} [depth] Nesting depth (`2` for direct child of a Top-Level Block, up to `MAX_BLOCK_DEPTH`).
 * @returns {HTMLDivElement}
 */
export function buildEditableSubBlockCard(
    documentObject,
    parentBlock,
    subBlock,
    memberIndex,
    parentRule,
    nomContext,
    tracker,
    depth = 2
) {
    const subRule =
        findSubBlockRule(nomContext.activeSchema, parentRule, subBlock.directive) ??
        (parentRule?.embedBlocks && !nomContext.embedded
            ? findBlockRuleForEntityNode(
                  nomContext.activeSchema,
                  nomContext.file?.entity,
                  subBlock.directive
              )
            : null);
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
    preventMouseDownFocusLoss(removeButton);
    removeButton.addEventListener("click", () => {
        const liveIndex = parentBlock.children.indexOf(/** @type {NomBlockMember} */ (subBlock));
        const removeIndex = liveIndex !== -1 ? liveIndex : memberIndex;
        if (removeIndex >= 0 && removeIndex < parentBlock.children.length) {
            parentBlock.children.splice(removeIndex, 1);
            nomContext.onDirtyChange?.();
            nomContext.onRerender?.(null);
        }
    });
    header.appendChild(removeButton);
    card.appendChild(header);

    const ruleByName = indexFieldRulesByName(subRule?.fields ?? []);
    const subFields = getBlockDirectFields(subBlock);
    const children = subBlock.children ?? [];
    for (let childIndex = 0; childIndex < children.length; childIndex += 1) {
        const child = children[childIndex];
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
                      const liveIndex = subBlock.children.indexOf(child);
                      if (liveIndex !== -1) {
                          subBlock.children.splice(liveIndex, 1);
                          nomContext.onDirtyChange?.();
                          nomContext.onRerender?.(null);
                      }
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
        } else if (child.kind === "sub_block" && depth < MAX_BLOCK_DEPTH) {
            card.appendChild(
                buildEditableSubBlockCard(
                    documentObject,
                    subBlock,
                    child,
                    childIndex,
                    subRule,
                    nomContext,
                    tracker,
                    depth + 1
                )
            );
        }
    }

    appendBlockEditorAddBar(documentObject, card, subBlock, subRule, nomContext, depth);
    return card;
}
