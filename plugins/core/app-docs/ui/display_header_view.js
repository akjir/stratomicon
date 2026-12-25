// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Display/Edit mode entity title header and Layer 2 validation banner renderers for `display_view.js`.
 */

import { preventMouseDownFocusLoss } from "./block_ui_helpers.js";
import { extractTitleFromRelativePath } from "./editor_model.js";
import { hasSelectedText } from "./inline.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseDisplayCallbacks} AppBaseDisplayCallbacks
 * @typedef {import("./workspace_model.js").AppBaseInlineTarget} AppBaseInlineTarget
 */

/**
 * Renders the inline filename-stem title header (editable in Edit mode, plain `<h1>` in Display mode).
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} titleContainer Target title slot element.
 * @param {EntityDetail} detail Active entity detail.
 * @param {string | null} draftTitle Uncommitted title draft when editing.
 * @param {AppBaseInlineTarget | null} editingTarget Active inline target.
 * @param {boolean} readOnly True in Display mode.
 * @param {AppBaseDisplayCallbacks} callbacks Inline edit callbacks.
 * @param {StratomiconGlobalObject | null} [globalObject] Optional host window/global scope.
 * @returns {HTMLElement | null}
 */
export function renderInlineTitle(
    documentObject,
    titleContainer,
    detail,
    draftTitle,
    editingTarget,
    readOnly,
    callbacks,
    globalObject = null
) {
    const resolvedTitle =
        typeof detail.title === "string" && detail.title.length > 0
            ? detail.title
            : extractTitleFromRelativePath(detail.relativePath);
    const isEditingTitle = !readOnly && editingTarget?.kind === "title";

    if (isEditingTitle) {
        return renderInlineTitleEditor(
            documentObject,
            titleContainer,
            draftTitle ?? resolvedTitle,
            callbacks
        );
    }

    const heading = documentObject.createElement("h1");
    heading.className = readOnly
        ? "doc-title doc-title-readonly"
        : "doc-title inline-editable-surface";
    heading.textContent = resolvedTitle || detail.file.entity.id;
    if (!readOnly) {
        heading.tabIndex = 0;
        heading.title = "Click to rename .nom file";
        heading.addEventListener("click", (event) => {
            event.stopPropagation();
            if (hasSelectedText(documentObject, globalObject)) {
                return;
            }
            callbacks.onStartInlineTitle();
        });
        heading.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === "F2") {
                event.preventDefault();
                event.stopPropagation();
                callbacks.onStartInlineTitle();
            }
        });
    }
    titleContainer.replaceChildren(heading);
    return null;
}

/**
 * Renders a compact non-blocking Layer 2 validation or `ruleset` authoring error banner in Display view.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement | null} container Target banner container.
 * @param {EntityDetail} detail Active entity detail.
 */
export function renderValidationBanner(documentObject, container, detail) {
    if (!container) {
        return;
    }
    const diagnostics = detail.validation?.diagnostics ?? [];
    const rulesetErrors = detail.rulesetErrors ?? [];
    if (diagnostics.length === 0 && rulesetErrors.length === 0) {
        container.hidden = true;
        container.replaceChildren();
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    const summary = documentObject.createElement("div");
    summary.className =
        detail.validation?.hasErrors || rulesetErrors.length > 0
            ? "validation-banner-summary validation-banner-error"
            : "validation-banner-summary validation-banner-warning";
    const totalCount = diagnostics.length + rulesetErrors.length;
    summary.textContent =
        rulesetErrors.length > 0
            ? `Ruleset authoring diagnostics (${totalCount})`
            : `Schema validation diagnostics (${totalCount})`;
    fragment.appendChild(summary);

    const list = documentObject.createElement("ul");
    list.className = "validation-banner-list";
    for (const diagnostic of diagnostics.slice(0, 8)) {
        const item = documentObject.createElement("li");
        item.textContent = `[${diagnostic.severity}] ${diagnostic.code} (${diagnostic.address}): ${diagnostic.message}`;
        list.appendChild(item);
    }
    for (const compileError of rulesetErrors.slice(0, 8)) {
        const item = documentObject.createElement("li");
        item.textContent = `[error] ${compileError.code} (line ${compileError.line}): ${compileError.message}`;
        list.appendChild(item);
    }
    fragment.appendChild(list);

    container.hidden = false;
    container.replaceChildren(fragment);
}

/**
 * Renders the inline filename rename input and action controls into `titleContainer`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} titleContainer Target title slot element.
 * @param {string} initialValue Initial filename stem value.
 * @param {AppBaseDisplayCallbacks} callbacks Inline edit callbacks.
 * @returns {HTMLInputElement}
 */
function renderInlineTitleEditor(documentObject, titleContainer, initialValue, callbacks) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "inline-title-editor";
    wrapper.dataset.inlineEditorRoot = "title";

    const input = documentObject.createElement("input");
    input.type = "text";
    input.className = "text-input inline-title-input";
    input.placeholder = "File name";
    input.setAttribute("aria-label", "File name");
    input.value = initialValue;
    input.addEventListener("input", () => {
        callbacks.onDraftTitleChange(input.value);
    });
    input.addEventListener("keydown", (event) => {
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            callbacks.onCancelInline();
        } else if (event.key === "Enter") {
            event.preventDefault();
            callbacks.onCommitInline();
        }
    });
    wrapper.addEventListener("focusout", (event) => {
        callbacks.onInlineFocusOut(wrapper, event, () => callbacks.onCommitInline());
    });
    wrapper.appendChild(input);

    const actions = documentObject.createElement("div");
    actions.className = "inline-group";
    const cancelButton = documentObject.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "btn btn-xs btn-subtle";
    cancelButton.textContent = "Cancel";
    preventMouseDownFocusLoss(cancelButton);
    cancelButton.addEventListener("click", () => callbacks.onCancelInline());
    const doneButton = documentObject.createElement("button");
    doneButton.type = "button";
    doneButton.className = "btn btn-xs btn-primary";
    doneButton.textContent = "Done";
    preventMouseDownFocusLoss(doneButton);
    doneButton.addEventListener("click", () => callbacks.onCommitInline());
    actions.append(cancelButton, doneButton);
    wrapper.appendChild(actions);

    titleContainer.replaceChildren(wrapper);
    return input;
}
