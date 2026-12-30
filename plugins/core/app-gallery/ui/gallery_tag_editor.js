// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM single-image and multi-select batch hierarchical tag editor widgets for
 * `app-gallery` Right `Details` drawer.
 */

import {
    MAX_TAGS_PER_FILE,
    collectSelectedImagesTagSummary,
    formatTagSourceLabel,
    normalizeTagKey,
    parseTagInputList,
    suggestHierarchicalTags,
} from "./gallery_tags_model.js";

/**
 * Builds the batch hierarchical tag editing panel rendered when 2+ Gallery images are selected.
 * @param {{
 *   allTagCounts: ReadonlyArray<VaultTagCount>,
 *   documentObject: Document,
 *   isSaving?: boolean,
 *   onBatchUpdate: (addTags: Array<string>, removeTags: Array<string>) => void,
 *   onClearSelection: () => void,
 *   selectedPaths: ReadonlyArray<string>,
 *   tagsByPath: Map<string, VaultFileTagDetail>,
 * }} options Batch tag section parameters.
 * @returns {HTMLDivElement}
 */
export function buildBatchTagSection(options) {
    const {
        allTagCounts,
        documentObject,
        isSaving = false,
        onBatchUpdate,
        onClearSelection,
        selectedPaths,
        tagsByPath,
    } = options;

    const section = documentObject.createElement("div");
    section.className = "app-gallery-drawer-section app-gallery-batch-tags";
    section.setAttribute("data-section", "batch-tags");

    const title = documentObject.createElement("div");
    title.className = "app-gallery-detail-title";
    title.textContent = `${selectedPaths.length} images selected`;

    const summaryNote = documentObject.createElement("p");
    summaryNote.className = "app-gallery-drawer-empty";
    summaryNote.textContent = "Add or remove hierarchical tags across all selected images.";

    const existingHeading = documentObject.createElement("div");
    existingHeading.className = "app-gallery-drawer-heading";
    existingHeading.textContent = "Tags on selected images";

    const existingSummary = collectSelectedImagesTagSummary(selectedPaths, tagsByPath);
    const chipList = documentObject.createElement("div");
    chipList.className = "app-gallery-tag-chips";
    if (existingSummary.length === 0) {
        const noneLabel = documentObject.createElement("span");
        noneLabel.className = "app-gallery-drawer-empty";
        noneLabel.textContent = "No tags on selected images.";
        chipList.appendChild(noneLabel);
    } else {
        for (const item of existingSummary) {
            const label =
                item.count === selectedPaths.length
                    ? `#${item.tag}`
                    : `#${item.tag} (${item.count}/${selectedPaths.length})`;
            chipList.appendChild(
                buildTagChip(documentObject, {
                    disabled: isSaving,
                    label,
                    onRemove: () => onBatchUpdate([], [item.tag]),
                    removeAriaLabel: `Remove tag ${item.tag} from selected images`,
                    tag: item.tag,
                })
            );
        }
    }

    const addInputBlock = buildAutocompleteTagInput(documentObject, {
        allTagCounts,
        buttonAction: "batch-add-tags",
        buttonLabel: isSaving ? "Saving..." : "Add to selected",
        disabled: isSaving,
        excludeKeys: new Set(),
        inputAction: "batch-tag-input",
        onSubmitTags: (tags) => onBatchUpdate(tags, []),
        placeholder: "Add #tag/subtag...",
    });

    const clearButton = documentObject.createElement("button");
    clearButton.type = "button";
    clearButton.className = "btn btn-xs";
    clearButton.setAttribute("data-action", "clear-multi-select");
    clearButton.textContent = "Clear selection";
    clearButton.addEventListener("click", onClearSelection);

    section.append(title, summaryNote, existingHeading, chipList, addInputBlock, clearButton);
    return section;
}

/**
 * Builds the single-image hierarchical tag editor section rendered inside the Details drawer.
 * @param {{
 *   allTagCounts: ReadonlyArray<VaultTagCount>,
 *   detail: VaultFileTagDetail | null,
 *   documentObject: Document,
 *   isSaving?: boolean,
 *   onChangeTags: (nextTags: Array<string>) => void,
 * }} options Single-image tag editor parameters.
 * @returns {HTMLDivElement}
 */
export function buildSingleImageTagSection(options) {
    const {
        allTagCounts,
        detail,
        documentObject,
        isSaving = false,
        onChangeTags,
    } = options;
    const currentTags = Array.isArray(detail?.tags) ? [...detail.tags] : [];
    const currentKeys = new Set(currentTags.map((tag) => normalizeTagKey(tag)));

    const section = documentObject.createElement("div");
    section.className = "app-gallery-drawer-section app-gallery-tag-editor";
    section.setAttribute("data-section", "image-tags");

    const headerRow = documentObject.createElement("div");
    headerRow.className = "app-gallery-tag-header";

    const heading = documentObject.createElement("div");
    heading.className = "app-gallery-drawer-heading";
    heading.textContent = "Tags";

    const sourceBadge = documentObject.createElement("span");
    sourceBadge.className = "app-gallery-tag-source-badge";
    sourceBadge.setAttribute("data-tag-source", detail?.source ?? "none");
    sourceBadge.textContent = formatTagSourceLabel(detail?.source ?? "none");
    if (typeof detail?.sidecarPath === "string" && detail.sidecarPath.length > 0) {
        sourceBadge.title = detail.sidecarPath;
    }

    headerRow.append(heading, sourceBadge);

    const chipList = documentObject.createElement("div");
    chipList.className = "app-gallery-tag-chips";
    if (currentTags.length === 0) {
        const emptyText = documentObject.createElement("span");
        emptyText.className = "app-gallery-drawer-empty";
        emptyText.textContent = "No tags yet.";
        chipList.appendChild(emptyText);
    } else {
        for (const tag of currentTags) {
            const targetKey = normalizeTagKey(tag);
            chipList.appendChild(
                buildTagChip(documentObject, {
                    disabled: isSaving,
                    label: `#${tag}`,
                    onRemove: () => {
                        const next = currentTags.filter(
                            (existing) => normalizeTagKey(existing) !== targetKey
                        );
                        onChangeTags(next);
                    },
                    removeAriaLabel: `Remove tag ${tag}`,
                    tag,
                })
            );
        }
    }

    const inputBlock = buildAutocompleteTagInput(documentObject, {
        allTagCounts,
        buttonAction: "add-image-tag",
        buttonLabel: isSaving ? "Saving..." : "Add",
        disabled: isSaving || currentTags.length >= MAX_TAGS_PER_FILE,
        excludeKeys: currentKeys,
        inputAction: "image-tag-input",
        onSubmitTags: (addedTags) => {
            const next = [...currentTags];
            const seen = new Set(currentKeys);
            for (const tag of addedTags) {
                const key = normalizeTagKey(tag);
                if (!seen.has(key) && next.length < MAX_TAGS_PER_FILE) {
                    seen.add(key);
                    next.push(tag);
                }
            }
            if (next.length !== currentTags.length) {
                onChangeTags(next);
            }
        },
        placeholder: "Add #tag/subtag...",
    });

    section.append(headerRow, chipList, inputBlock);
    return section;
}

/**
 * Creates a safe-DOM tag input with live hierarchical autocomplete suggestions and validation note.
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   allTagCounts: ReadonlyArray<VaultTagCount>,
 *   buttonAction: string,
 *   buttonLabel: string,
 *   disabled: boolean,
 *   excludeKeys: Set<string>,
 *   inputAction: string,
 *   onSubmitTags: (tags: Array<string>) => void,
 *   placeholder: string,
 * }} options Input widget options.
 * @returns {HTMLDivElement}
 */
function buildAutocompleteTagInput(documentObject, options) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "app-gallery-tag-input-wrap";

    const row = documentObject.createElement("div");
    row.className = "app-gallery-tag-input-row";

    const input = documentObject.createElement("input");
    input.type = "text";
    input.className = "text-input app-gallery-tag-input";
    input.placeholder = options.placeholder;
    input.disabled = options.disabled;
    input.setAttribute("data-action", options.inputAction);
    input.setAttribute("aria-label", "Add hierarchical tag");
    input.setAttribute("autocomplete", "off");

    const addButton = documentObject.createElement("button");
    addButton.type = "button";
    addButton.className = "btn btn-xs";
    addButton.disabled = options.disabled;
    addButton.setAttribute("data-action", options.buttonAction);
    addButton.textContent = options.buttonLabel;

    const suggestionsList = documentObject.createElement("div");
    suggestionsList.className = "app-gallery-tag-suggestions";
    suggestionsList.hidden = true;

    const errorNote = documentObject.createElement("div");
    errorNote.className = "app-gallery-tag-error";
    errorNote.setAttribute("role", "alert");
    errorNote.hidden = true;

    const renderSuggestions = () => {
        if (options.disabled) {
            suggestionsList.hidden = true;
            suggestionsList.replaceChildren();
            return;
        }
        const query = input.value.trim();
        if (query.length === 0) {
            suggestionsList.hidden = true;
            suggestionsList.replaceChildren();
            return;
        }
        const candidates = suggestHierarchicalTags(
            query,
            options.allTagCounts,
            options.excludeKeys,
            6
        );
        if (candidates.length === 0) {
            suggestionsList.hidden = true;
            suggestionsList.replaceChildren();
            return;
        }
        const fragment = documentObject.createDocumentFragment();
        for (const candidate of candidates) {
            const item = documentObject.createElement("button");
            item.type = "button";
            item.className = "app-gallery-tag-suggestion-item";
            item.setAttribute("data-suggested-tag", candidate.tag);
            const tagSpan = documentObject.createElement("span");
            tagSpan.textContent = `#${candidate.tag}`;
            const countSpan = documentObject.createElement("span");
            countSpan.className = "app-gallery-folder-count";
            countSpan.textContent = String(candidate.count);
            item.append(tagSpan, countSpan);
            item.addEventListener("click", () => {
                input.value = "";
                suggestionsList.hidden = true;
                errorNote.hidden = true;
                options.onSubmitTags([candidate.tag]);
            });
            fragment.appendChild(item);
        }
        suggestionsList.replaceChildren(fragment);
        suggestionsList.hidden = false;
    };

    const submitRawValue = () => {
        if (options.disabled) {
            return;
        }
        const { invalid, valid } = parseTagInputList(input.value);
        if (invalid.length > 0 && valid.length === 0) {
            errorNote.textContent =
                "Enter valid tags like #travel/italy (no spaces, max depth 32, max 256 bytes).";
            errorNote.hidden = false;
            return;
        }
        if (valid.length === 0) {
            return;
        }
        errorNote.hidden = true;
        input.value = "";
        suggestionsList.hidden = true;
        options.onSubmitTags(valid);
    };

    input.addEventListener("input", () => {
        errorNote.hidden = true;
        renderSuggestions();
    });
    input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            submitRawValue();
        } else if (event.key === "Escape") {
            suggestionsList.hidden = true;
        }
    });
    addButton.addEventListener("click", submitRawValue);

    row.append(input, addButton);
    wrapper.append(row, suggestionsList, errorNote);
    return wrapper;
}

/**
 * Creates one removable tag chip (`#tag/subtag` + `×` button).
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   disabled: boolean,
 *   label: string,
 *   onRemove: () => void,
 *   removeAriaLabel: string,
 *   tag: string,
 * }} options Chip options.
 * @returns {HTMLSpanElement}
 */
function buildTagChip(documentObject, options) {
    const chip = documentObject.createElement("span");
    chip.className = "app-gallery-tag-chip";
    chip.setAttribute("data-tag", options.tag);

    const text = documentObject.createElement("span");
    text.className = "app-gallery-tag-chip-label";
    text.textContent = options.label;

    const removeButton = documentObject.createElement("button");
    removeButton.type = "button";
    removeButton.className = "app-gallery-tag-chip-remove";
    removeButton.disabled = options.disabled;
    removeButton.setAttribute("data-action", "remove-tag");
    removeButton.setAttribute("data-tag", options.tag);
    removeButton.setAttribute("aria-label", options.removeAriaLabel);
    removeButton.textContent = "×";
    removeButton.addEventListener("click", options.onRemove);

    chip.append(text, removeButton);
    return chip;
}
