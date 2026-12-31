// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM single-item and multi-select batch hierarchical tag editor widgets with persistent
 * incremental handles (preserving live `<input>` focus across async refreshes) for `app-gallery`.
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
 * @typedef {{
 *   allTagCounts: ReadonlyArray<VaultTagCount>,
 *   disabled: boolean,
 *   excludeKeys: Set<string>,
 *   onSubmitTags: (tags: Array<string>) => void,
 * }} TagInputRuntimeState
 */

/**
 * @typedef {{
 *   addButton: HTMLButtonElement,
 *   input: HTMLInputElement,
 *   root: HTMLDivElement,
 *   update: (next: {
 *     allTagCounts: ReadonlyArray<VaultTagCount>,
 *     buttonLabel: string,
 *     disabled: boolean,
 *     excludeKeys: Set<string>,
 *     onSubmitTags: (tags: Array<string>) => void,
 *   }) => void,
 * }} PersistentTagInputHandle
 */

/**
 * @typedef {{
 *   root: HTMLDivElement,
 *   update: (options: {
 *     allTagCounts: ReadonlyArray<VaultTagCount>,
 *     isSaving?: boolean,
 *     onBatchUpdate: (addTags: Array<string>, removeTags: Array<string>) => void,
 *     onClearSelection: () => void,
 *     selectedPaths: ReadonlyArray<string>,
 *     tagsByPath: Map<string, VaultFileTagDetail>,
 *   }) => void,
 * }} PersistentBatchTagSectionHandle
 */

/**
 * @typedef {{
 *   root: HTMLDivElement,
 *   update: (options: {
 *     allTagCounts: ReadonlyArray<VaultTagCount>,
 *     detail: VaultFileTagDetail | null,
 *     isSaving?: boolean,
 *     onChangeTags: (nextTags: Array<string>) => void,
 *   }) => void,
 * }} PersistentSingleTagSectionHandle
 */

/**
 * Builds the batch hierarchical tag editing panel rendered when 2+ Gallery items are selected.
 * @param {{
 *   allTagCounts: ReadonlyArray<VaultTagCount>,
 *   components?: Readonly<StratomiconUiComponentsApi> | null,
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
    const handle = createPersistentBatchTagSection(options.documentObject, options.components ?? null);
    handle.update(options);
    return handle.root;
}

/**
 * Builds the single-item hierarchical tag editor section rendered inside the Details drawer.
 * @param {{
 *   allTagCounts: ReadonlyArray<VaultTagCount>,
 *   components?: Readonly<StratomiconUiComponentsApi> | null,
 *   detail: VaultFileTagDetail | null,
 *   documentObject: Document,
 *   isSaving?: boolean,
 *   onChangeTags: (nextTags: Array<string>) => void,
 * }} options Single-item tag editor parameters.
 * @returns {HTMLDivElement}
 */
export function buildSingleImageTagSection(options) {
    const handle = createPersistentSingleTagSection(options.documentObject, options.components ?? null);
    handle.update(options);
    return handle.root;
}

/**
 * Creates a persistent batch hierarchical tag editor whose chips and labels update in place without
 * ever recreating the live `[data-action="batch-tag-input"]` field.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiComponentsApi> | null} [components] Optional UI kit components.
 * @returns {PersistentBatchTagSectionHandle}
 */
export function createPersistentBatchTagSection(documentObject, components = null) {
    const section = documentObject.createElement("div");
    section.className = "app-gallery-drawer-section app-gallery-batch-tags";
    section.setAttribute("data-section", "batch-tags");

    const title = documentObject.createElement("div");
    title.className = "app-gallery-detail-title";

    const summaryNote = documentObject.createElement("p");
    summaryNote.className = "app-gallery-drawer-empty";
    summaryNote.textContent = "Add or remove hierarchical tags across all selected items.";

    const existingHeading = documentObject.createElement("div");
    existingHeading.className = "app-gallery-drawer-heading";
    existingHeading.textContent = "Tags on selected items";

    /** @type {{ onRemoveTag: (tag: string) => void }} */
    const chipCallbacks = { onRemoveTag: () => {} };
    const chipListHandle = createPersistentChipContainer(documentObject, components, {
        emptyLabel: "No tags on selected items.",
        onRemove: (tag) => chipCallbacks.onRemoveTag(tag),
    });

    const inputHandle = createPersistentTagInput(documentObject, {
        buttonAction: "batch-add-tags",
        inputAction: "batch-tag-input",
        placeholder: "Add #tag/subtag...",
    });

    let currentClearHandler = () => {};
    const clearButton = documentObject.createElement("button");
    clearButton.type = "button";
    clearButton.className = "btn btn-xs";
    clearButton.setAttribute("data-action", "clear-multi-select");
    clearButton.textContent = "Clear selection";
    clearButton.addEventListener("click", () => currentClearHandler());

    section.append(
        title,
        summaryNote,
        existingHeading,
        chipListHandle.root,
        inputHandle.root,
        clearButton
    );

    return {
        root: section,
        update(options) {
            const isSaving = Boolean(options.isSaving);
            const selectedPaths = options.selectedPaths;
            currentClearHandler = options.onClearSelection;
            chipCallbacks.onRemoveTag = (tag) => {
                if (!isSaving) {
                    options.onBatchUpdate([], [tag]);
                }
            };
            title.textContent = `${selectedPaths.length} items selected`;
            const existingSummary = collectSelectedImagesTagSummary(
                selectedPaths,
                options.tagsByPath
            );
            chipListHandle.setItems(
                existingSummary.map((item) => ({
                    disabled: isSaving,
                    id: item.tag,
                    label:
                        item.count === selectedPaths.length
                            ? `#${item.tag}`
                            : `#${item.tag} (${item.count}/${selectedPaths.length})`,
                    removeAriaLabel: `Remove tag ${item.tag} from selected items`,
                }))
            );
            inputHandle.update({
                allTagCounts: options.allTagCounts,
                buttonLabel: isSaving ? "Saving..." : "Add to selected",
                disabled: isSaving,
                excludeKeys: new Set(),
                onSubmitTags: (tags) => options.onBatchUpdate(tags, []),
            });
        },
    };
}

/**
 * Creates a persistent single-item hierarchical tag editor whose chips and source badge update in
 * place without ever recreating or blurring `[data-action="image-tag-input"]`.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiComponentsApi> | null} [components] Optional UI kit components.
 * @returns {PersistentSingleTagSectionHandle}
 */
export function createPersistentSingleTagSection(documentObject, components = null) {
    const section = documentObject.createElement("div");
    section.className = "app-gallery-drawer-section app-gallery-tag-editor";
    section.setAttribute("data-section", "image-tags");

    const headerRow = documentObject.createElement("div");
    headerRow.className = "app-gallery-tag-header";

    const heading = documentObject.createElement("div");
    heading.className = "app-gallery-drawer-heading";
    heading.textContent = "Tags";

    const sourceBadge =
        typeof components?.createBadge === "function"
            ? components.createBadge(documentObject, {
                  attrs: { "data-tag-source": "none" },
                  className: "app-gallery-tag-source-badge",
                  label: formatTagSourceLabel("none"),
                  tone: "neutral",
              })
            : createFallbackSourceBadge(documentObject);

    headerRow.append(heading, sourceBadge);

    /** @type {{ onRemoveTag: (tag: string) => void }} */
    const chipCallbacks = { onRemoveTag: () => {} };
    const chipListHandle = createPersistentChipContainer(documentObject, components, {
        emptyLabel: "No tags yet.",
        onRemove: (tag) => chipCallbacks.onRemoveTag(tag),
    });

    const inputHandle = createPersistentTagInput(documentObject, {
        buttonAction: "add-image-tag",
        inputAction: "image-tag-input",
        placeholder: "Add #tag/subtag...",
    });

    section.append(headerRow, chipListHandle.root, inputHandle.root);

    return {
        root: section,
        update(options) {
            const isSaving = Boolean(options.isSaving);
            const detail = options.detail;
            const currentTags = Array.isArray(detail?.tags) ? [...detail.tags] : [];
            const currentKeys = new Set(currentTags.map((tag) => normalizeTagKey(tag)));

            sourceBadge.setAttribute("data-tag-source", detail?.source ?? "none");
            sourceBadge.textContent = formatTagSourceLabel(detail?.source ?? "none");
            if (typeof detail?.sidecarPath === "string" && detail.sidecarPath.length > 0) {
                sourceBadge.title = detail.sidecarPath;
            } else {
                sourceBadge.removeAttribute("title");
            }

            chipCallbacks.onRemoveTag = (tag) => {
                if (isSaving) {
                    return;
                }
                const targetKey = normalizeTagKey(tag);
                const next = currentTags.filter(
                    (existing) => normalizeTagKey(existing) !== targetKey
                );
                options.onChangeTags(next);
            };

            chipListHandle.setItems(
                currentTags.map((tag) => ({
                    disabled: isSaving,
                    id: tag,
                    label: `#${tag}`,
                    removeAriaLabel: `Remove tag ${tag}`,
                }))
            );

            inputHandle.update({
                allTagCounts: options.allTagCounts,
                buttonLabel: isSaving ? "Saving..." : "Add",
                disabled: isSaving || currentTags.length >= MAX_TAGS_PER_FILE,
                excludeKeys: currentKeys,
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
                        options.onChangeTags(next);
                    }
                },
            });
        },
    };
}

/**
 * Creates a fallback source badge element when `context.ui.components.createBadge` is unavailable.
 * @param {Document} documentObject DOM factory.
 * @returns {HTMLSpanElement}
 */
function createFallbackSourceBadge(documentObject) {
    const badge = documentObject.createElement("span");
    badge.className = "app-gallery-tag-source-badge";
    badge.setAttribute("data-tag-source", "none");
    badge.textContent = formatTagSourceLabel("none");
    return badge;
}

/**
 * Creates a persistent removable chip container preserving `[data-action="remove-tag"]` and
 * `[data-tag]` attributes across UI kit and bare-DOM test environments.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiComponentsApi> | null} components Optional UI kit components.
 * @param {{ emptyLabel: string, onRemove: (tagId: string) => void }} spec Container configuration.
 * @returns {{
 *   root: HTMLElement,
 *   setItems: (items: ReadonlyArray<{ disabled: boolean, id: string, label: string, removeAriaLabel: string }>) => void,
 * }}
 */
function createPersistentChipContainer(documentObject, components, spec) {
    if (typeof components?.createChipList === "function") {
        const chipList = components.createChipList(documentObject, {
            ariaLabel: "Tags",
            className: "app-gallery-tag-chips",
            emptyLabel: spec.emptyLabel,
            items: [],
            onRemove: (id) => spec.onRemove(id),
        });
        return {
            root: chipList.root,
            setItems(items) {
                chipList.setItems(
                    items.map((item) => ({
                        id: item.id,
                        label: item.label,
                        removable: !item.disabled,
                        removeLabel: item.removeAriaLabel,
                        tone: "neutral",
                    }))
                );
                // Stamp stable data-tag / data-action hooks for tests & styling coherence.
                const removeButtons = chipList.root.querySelectorAll?.("button") ?? [];
                let itemIndex = 0;
                for (const button of removeButtons) {
                    const entry = items[itemIndex];
                    if (entry) {
                        button.setAttribute("data-action", "remove-tag");
                        button.setAttribute("data-tag", entry.id);
                        itemIndex += 1;
                    }
                }
            },
        };
    }

    const root = documentObject.createElement("div");
    root.className = "app-gallery-tag-chips";
    return {
        root,
        setItems(items) {
            if (items.length === 0) {
                const emptyText = documentObject.createElement("span");
                emptyText.className = "app-gallery-drawer-empty";
                emptyText.textContent = spec.emptyLabel;
                root.replaceChildren(emptyText);
                return;
            }
            const fragment = documentObject.createDocumentFragment();
            for (const item of items) {
                const chip = documentObject.createElement("span");
                chip.className = "app-gallery-tag-chip";
                chip.setAttribute("data-tag", item.id);

                const text = documentObject.createElement("span");
                text.className = "app-gallery-tag-chip-label";
                text.textContent = item.label;

                const removeButton = documentObject.createElement("button");
                removeButton.type = "button";
                removeButton.className = "app-gallery-tag-chip-remove";
                removeButton.disabled = item.disabled;
                removeButton.setAttribute("data-action", "remove-tag");
                removeButton.setAttribute("data-tag", item.id);
                removeButton.setAttribute("aria-label", item.removeAriaLabel);
                removeButton.textContent = "×";
                removeButton.addEventListener("click", () => spec.onRemove(item.id));

                chip.append(text, removeButton);
                fragment.appendChild(chip);
            }
            root.replaceChildren(fragment);
        },
    };
}

/**
 * Creates a persistent tag input with live hierarchical autocomplete suggestions whose DOM nodes
 * survive metadata/tag updates without disturbing user focus or typing state.
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   buttonAction: string,
 *   inputAction: string,
 *   placeholder: string,
 * }} spec Static widget configuration.
 * @returns {PersistentTagInputHandle}
 */
function createPersistentTagInput(documentObject, spec) {
    /** @type {TagInputRuntimeState} */
    const state = {
        allTagCounts: [],
        disabled: false,
        excludeKeys: new Set(),
        onSubmitTags: () => {},
    };

    const wrapper = documentObject.createElement("div");
    wrapper.className = "app-gallery-tag-input-wrap";

    const row = documentObject.createElement("div");
    row.className = "app-gallery-tag-input-row";

    const input = documentObject.createElement("input");
    input.type = "text";
    input.className = "text-input app-gallery-tag-input";
    input.placeholder = spec.placeholder;
    input.setAttribute("data-action", spec.inputAction);
    input.setAttribute("aria-label", "Add hierarchical tag");
    input.setAttribute("autocomplete", "off");

    const addButton = documentObject.createElement("button");
    addButton.type = "button";
    addButton.className = "btn btn-xs";
    addButton.setAttribute("data-action", spec.buttonAction);
    addButton.textContent = "Add";

    const suggestionsList = documentObject.createElement("div");
    suggestionsList.className = "app-gallery-tag-suggestions";
    suggestionsList.hidden = true;

    const errorNote = documentObject.createElement("div");
    errorNote.className = "app-gallery-tag-error";
    errorNote.setAttribute("role", "alert");
    errorNote.hidden = true;

    const renderSuggestions = () => {
        if (state.disabled) {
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
        const candidates = suggestHierarchicalTags(query, state.allTagCounts, state.excludeKeys, 6);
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
                state.onSubmitTags([candidate.tag]);
            });
            fragment.appendChild(item);
        }
        suggestionsList.replaceChildren(fragment);
        suggestionsList.hidden = false;
    };

    const submitRawValue = () => {
        if (state.disabled) {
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
        state.onSubmitTags(valid);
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

    return {
        addButton,
        input,
        root: wrapper,
        update(next) {
            state.allTagCounts = next.allTagCounts;
            state.disabled = next.disabled;
            state.excludeKeys = next.excludeKeys;
            state.onSubmitTags = next.onSubmitTags;
            input.disabled = next.disabled;
            addButton.disabled = next.disabled;
            addButton.textContent = next.buttonLabel;
            if (input.value.trim().length > 0) {
                renderSuggestions();
            }
        },
    };
}
