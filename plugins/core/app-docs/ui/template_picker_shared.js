// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable safe-DOM picker list, prompt-variable renderer, and entity lookup helpers shared
 * across `app-docs` template creation, application, and conversion modals.
 */

import {
    extractTemplatePrompts,
    formatDirectiveLabel,
    getTemplateFieldMetadata,
} from "./nom_ast_helpers.js";
import { formatErrorMessage, normalizeVaultRelativePath } from "./workspace_helpers.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").AppBaseState} AppBaseState
 * @typedef {import("./template_placeholders.js").TemplatePromptVariable} TemplatePromptVariable
 */

/**
 * Picks a collision-free starter template filename stem inside `folderPath`.
 * @param {Array<EntitySummary>} allEntities Indexed vault entities.
 * @param {string} folderPath Target folder prefix.
 * @param {string} baseTitle Source document title.
 * @returns {string}
 */
export function allocateUniqueTemplateTitle(allEntities, folderPath, baseTitle) {
    const existingLower = new Set(
        (allEntities ?? []).map((entry) =>
            normalizeVaultRelativePath(entry?.relativePath).toLowerCase()
        )
    );
    const prefix = normalizeVaultRelativePath(folderPath);
    const makePath = (stem) => (prefix.length > 0 ? `${prefix}/${stem}.nom` : `${stem}.nom`);

    if (!existingLower.has(makePath(baseTitle).toLowerCase())) {
        return baseTitle;
    }
    const baseTemplateName = `${baseTitle} template`;
    if (!existingLower.has(makePath(baseTemplateName).toLowerCase())) {
        return baseTemplateName;
    }
    for (let suffix = 2; suffix <= 999; suffix += 1) {
        const candidate = `${baseTemplateName} ${suffix}`;
        if (!existingLower.has(makePath(candidate).toLowerCase())) {
            return candidate;
        }
    }
    return baseTemplateName;
}

/**
 * Collects and ranks template summaries from `allEntities`.
 * @param {Array<EntitySummary>} allEntities Indexed vault entity summaries.
 * @param {{ compatibleDirective?: string | null, preferredFolder?: string }} [options] Filtering and sort options.
 * @returns {Array<EntitySummary>}
 */
export function collectTemplates(allEntities, options = {}) {
    const compatibleDirective = options.compatibleDirective ?? null;
    const preferredFolder = normalizeVaultRelativePath(options.preferredFolder ?? "").toLowerCase();
    /** @type {Array<{ priority: number, sortKey: string, summary: EntitySummary }>} */
    const entries = [];

    for (const summary of allEntities ?? []) {
        if (summary?.directive !== "template") {
            continue;
        }
        const meta = getTemplateFieldMetadata(summary);
        if (compatibleDirective !== null && meta.targetEntity !== compatibleDirective) {
            continue;
        }
        let priority = 1;
        if (preferredFolder.length > 0 && meta.defaultFolder.length > 0) {
            const normalizedDefault = normalizeVaultRelativePath(meta.defaultFolder).toLowerCase();
            if (
                normalizedDefault === preferredFolder ||
                preferredFolder.startsWith(`${normalizedDefault}/`)
            ) {
                priority = 0;
            }
        }
        entries.push({
            priority,
            sortKey: String(summary.titlePlain || summary.id).toLowerCase(),
            summary,
        });
    }

    entries.sort(
        (left, right) =>
            left.priority - right.priority || left.sortKey.localeCompare(right.sortKey)
    );
    return entries.map((entry) => entry.summary);
}

/**
 * Mounts the shared searchable template picker + async `getEntity` loader + `{{prompt:...}}` form
 * section used by both "New from template" and "Apply template" modals.
 * @param {{
 *   capturedGeneration: number,
 *   documentObject: Document,
 *   errorBanner: HTMLElement,
 *   form: HTMLFormElement,
 *   initialTemplateDetail?: EntityDetail | null,
 *   initialTemplateId?: string | null,
 *   isDisposed: () => boolean,
 *   listAriaLabel: string,
 *   lockedTemplate?: boolean,
 *   onDetailReady?: (detail: EntityDetail) => void,
 *   onPromptChange?: () => void,
 *   onSelectionChanged?: () => void,
 *   promptValues: Map<string, string>,
 *   runtime: AppBaseRuntime,
 *   submitButton: HTMLButtonElement,
 *   templates: Array<EntitySummary>,
 *   transport: Readonly<ScopedPluginTransport>,
 * }} params Picker mount configuration.
 * @returns {{
 *   filterInput: HTMLInputElement | null,
 *   getSelectedDetail: () => EntityDetail | null,
 *   startInitialLoad: () => void,
 * }}
 */
export function createTemplatePickerController(params) {
    const {
        capturedGeneration,
        documentObject,
        errorBanner,
        form,
        initialTemplateDetail = null,
        initialTemplateId = null,
        isDisposed,
        listAriaLabel,
        lockedTemplate = false,
        onDetailReady,
        onPromptChange,
        onSelectionChanged,
        promptValues,
        runtime,
        submitButton,
        templates,
        transport,
    } = params;

    let detailRequestSeq = 0;
    let selectedTemplateId =
        initialTemplateId ??
        initialTemplateDetail?.file.entity.id ??
        templates[0]?.id ??
        "";
    /** @type {EntityDetail | null} */
    let selectedDetail = initialTemplateDetail;
    let filteredTemplates = templates;

    /** @type {HTMLInputElement | null} */
    let filterInput = null;
    /** @type {HTMLDivElement | null} */
    let listContainer = null;

    if (!lockedTemplate) {
        filterInput = documentObject.createElement("input");
        filterInput.type = "search";
        filterInput.className = "text-input template-dialog-search";
        filterInput.dataset.nomPlainInput = "true";
        filterInput.placeholder = "Filter templates...";
        filterInput.setAttribute("aria-label", "Filter templates");
        form.appendChild(filterInput);

        listContainer = documentObject.createElement("div");
        listContainer.className = "template-picker-list";
        listContainer.setAttribute("role", "listbox");
        listContainer.setAttribute("aria-label", listAriaLabel);
        form.appendChild(listContainer);
    }

    const promptContainer = documentObject.createElement("div");
    promptContainer.className = "template-dialog-prompts";
    promptContainer.hidden = true;
    form.appendChild(promptContainer);

    const notifyPromptChange = () => {
        onPromptChange?.();
    };

    const applyLoadedDetail = (detail) => {
        selectedDetail = detail;
        submitButton.disabled = false;
        const prompts = extractTemplatePrompts(detail);
        renderPromptVariablesSection(
            documentObject,
            promptContainer,
            prompts,
            promptValues,
            notifyPromptChange
        );
        onDetailReady?.(detail);
    };

    const loadSelectedDetail = async (templateId) => {
        detailRequestSeq += 1;
        const seq = detailRequestSeq;
        errorBanner.hidden = true;
        promptValues.clear();
        if (initialTemplateDetail && initialTemplateDetail.file.entity.id === templateId) {
            applyLoadedDetail(initialTemplateDetail);
            return;
        }
        selectedDetail = null;
        submitButton.disabled = true;
        renderPromptVariablesSection(documentObject, promptContainer, [], promptValues, () => {});
        try {
            const detail = await transport.getEntity(templateId);
            if (
                isDisposed() ||
                runtime.disposed ||
                runtime.state.vaultGeneration !== capturedGeneration ||
                seq !== detailRequestSeq
            ) {
                return;
            }
            applyLoadedDetail(detail);
        } catch (error) {
            if (!isDisposed() && seq === detailRequestSeq) {
                errorBanner.textContent = formatErrorMessage(error);
                errorBanner.hidden = false;
            }
        }
    };

    const selectTemplateById = (nextTemplateId) => {
        if (selectedTemplateId === nextTemplateId) {
            return;
        }
        selectedTemplateId = nextTemplateId;
        onSelectionChanged?.();
        renderTemplateList();
        void loadSelectedDetail(nextTemplateId);
    };

    const renderTemplateList = () => {
        if (listContainer === null) {
            return;
        }
        if (filteredTemplates.length === 0) {
            const empty = documentObject.createElement("p");
            empty.className = "muted-note template-picker-empty";
            empty.textContent = "No matching templates.";
            listContainer.replaceChildren(empty);
            submitButton.disabled = true;
            return;
        }
        if (!filteredTemplates.some((entry) => entry.id === selectedTemplateId)) {
            selectedTemplateId = filteredTemplates[0].id;
            onSelectionChanged?.();
            void loadSelectedDetail(selectedTemplateId);
        } else if (selectedDetail !== null && selectedDetail.file.entity.id === selectedTemplateId) {
            submitButton.disabled = false;
        }
        const fragment = documentObject.createDocumentFragment();
        for (const summary of filteredTemplates) {
            fragment.appendChild(
                buildTemplatePickerOptionRow(
                    documentObject,
                    summary,
                    summary.id === selectedTemplateId,
                    () => selectTemplateById(summary.id)
                )
            );
        }
        listContainer.replaceChildren(fragment);
    };

    if (filterInput !== null) {
        filterInput.addEventListener("input", () => {
            filteredTemplates = filterTemplateSummaries(templates, filterInput.value);
            renderTemplateList();
        });
        filterInput.addEventListener("keydown", (event) => {
            if (
                (event.key !== "ArrowDown" && event.key !== "ArrowUp") ||
                filteredTemplates.length === 0
            ) {
                return;
            }
            event.preventDefault();
            const currentIndex = filteredTemplates.findIndex(
                (entry) => entry.id === selectedTemplateId
            );
            const delta = event.key === "ArrowDown" ? 1 : -1;
            const nextIndex =
                currentIndex === -1
                    ? 0
                    : (currentIndex + delta + filteredTemplates.length) % filteredTemplates.length;
            selectTemplateById(filteredTemplates[nextIndex].id);
        });
    }

    return {
        filterInput,
        getSelectedDetail: () => selectedDetail,
        startInitialLoad: () => {
            if (!lockedTemplate) {
                renderTemplateList();
            }
            if (selectedTemplateId.length > 0) {
                void loadSelectedDetail(selectedTemplateId);
            }
        },
    };
}

/**
 * Finds an existing entity in `state` occupying `candidateRelativePath` (case-insensitive match).
 * @param {AppBaseState} state Shared workspace state.
 * @param {string} candidateRelativePath Normalized vault-relative `.nom` path.
 * @returns {EntitySummary | null}
 */
export function findExistingEntityAtPath(state, candidateRelativePath) {
    const normalized = normalizeVaultRelativePath(candidateRelativePath);
    if (normalized.length === 0) {
        return null;
    }
    const exact = state.entityPathLookup?.get(normalized) ?? null;
    if (exact !== null) {
        return exact;
    }
    const lowered = normalized.toLowerCase();
    for (const summary of state.allEntities ?? []) {
        if (normalizeVaultRelativePath(summary?.relativePath).toLowerCase() === lowered) {
            return summary;
        }
    }
    return null;
}

/**
 * Builds one selectable template list item row for searchable Create / Apply modals.
 * @param {Document} documentObject DOM document factory.
 * @param {EntitySummary} summary Template entity summary.
 * @param {boolean} isSelected Whether this template is currently selected.
 * @param {() => void} onSelect Click selection callback.
 * @returns {HTMLButtonElement}
 */
function buildTemplatePickerOptionRow(documentObject, summary, isSelected, onSelect) {
    const meta = getTemplateFieldMetadata(summary);
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = isSelected
        ? "template-picker-item template-picker-item-active"
        : "template-picker-item";
    button.dataset.templateId = summary.id;
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", String(isSelected));

    const topRow = documentObject.createElement("div");
    topRow.className = "template-picker-item-top";

    const titleSpan = documentObject.createElement("span");
    titleSpan.className = "template-picker-item-title";
    titleSpan.textContent = summary.titlePlain || summary.id;
    topRow.appendChild(titleSpan);

    const badges = documentObject.createElement("div");
    badges.className = "template-picker-item-badges";
    if (meta.targetEntity !== "document") {
        const targetBadge = documentObject.createElement("span");
        targetBadge.className = "pill pill-template";
        targetBadge.textContent = formatDirectiveLabel(meta.targetEntity);
        badges.appendChild(targetBadge);
    }
    if (meta.defaultFolder.length > 0) {
        const folderBadge = documentObject.createElement("span");
        folderBadge.className = "template-picker-meta-chip";
        folderBadge.textContent = `${meta.defaultFolder}/`;
        badges.appendChild(folderBadge);
    }
    const blockBadge = documentObject.createElement("span");
    blockBadge.className = "template-picker-meta-chip";
    const blockCount = Number.isSafeInteger(summary.blockCount) ? summary.blockCount : 0;
    blockBadge.textContent = blockCount === 1 ? "1 block" : `${blockCount} blocks`;
    badges.appendChild(blockBadge);
    topRow.appendChild(badges);
    button.appendChild(topRow);

    if (meta.description.length > 0) {
        const desc = documentObject.createElement("span");
        desc.className = "template-picker-item-desc muted-note";
        desc.textContent = meta.description;
        button.appendChild(desc);
    }

    if (meta.tags.length > 0) {
        const tagLine = documentObject.createElement("div");
        tagLine.className = "template-picker-item-tags";
        for (const tag of meta.tags.slice(0, 6)) {
            const chip = documentObject.createElement("span");
            chip.className = "tag-chip tag-chip-readonly";
            chip.textContent = `#${tag}`;
            tagLine.appendChild(chip);
        }
        button.appendChild(tagLine);
    }

    button.addEventListener("click", onSelect);
    return button;
}

/**
 * Filters template summaries by query across title, description, tags, default folder, and target directive.
 * @param {Array<EntitySummary>} templates Candidate templates.
 * @param {string} rawQuery Search string.
 * @returns {Array<EntitySummary>}
 */
function filterTemplateSummaries(templates, rawQuery) {
    const query = String(rawQuery ?? "").trim().toLowerCase();
    if (query.length === 0) {
        return templates;
    }
    return templates.filter((summary) => {
        const meta = getTemplateFieldMetadata(summary);
        const haystack = [
            summary.titlePlain || summary.id,
            meta.description,
            meta.defaultFolder,
            meta.targetEntity,
            ...meta.tags,
        ]
            .join(" ")
            .toLowerCase();
        return haystack.includes(query);
    });
}

/**
 * Builds the reusable prompt-variables input block inside Create / Apply template modals.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Target container.
 * @param {Array<TemplatePromptVariable>} prompts Extracted prompt descriptors.
 * @param {Map<string, string>} promptValues Mutable prompt values map.
 * @param {() => void} onPromptChange Change callback fired on user input.
 */
function renderPromptVariablesSection(
    documentObject,
    container,
    prompts,
    promptValues,
    onPromptChange
) {
    if (prompts.length === 0) {
        container.hidden = true;
        container.replaceChildren();
        return;
    }
    const fragment = documentObject.createDocumentFragment();
    const heading = documentObject.createElement("div");
    heading.className = "template-dialog-section-label";
    heading.textContent = "Template fields";
    fragment.appendChild(heading);

    const grid = documentObject.createElement("div");
    grid.className = "template-prompt-grid";
    for (const prompt of prompts) {
        if (!promptValues.has(prompt.label)) {
            promptValues.set(prompt.label, prompt.defaultValue);
        }
        const fieldWrap = documentObject.createElement("label");
        fieldWrap.className = "template-dialog-field";

        const labelSpan = documentObject.createElement("span");
        labelSpan.className = "template-dialog-field-label";
        labelSpan.textContent = prompt.label;

        const input = documentObject.createElement("input");
        input.type = "text";
        input.className = "text-input template-prompt-input";
        input.dataset.nomPlainInput = "true";
        input.dataset.promptLabel = prompt.label;
        input.value = promptValues.get(prompt.label) ?? prompt.defaultValue;
        input.placeholder = prompt.defaultValue || `Enter ${prompt.label}`;
        input.setAttribute("aria-label", prompt.label);
        input.addEventListener("input", () => {
            promptValues.set(prompt.label, input.value);
            onPromptChange();
        });

        fieldWrap.append(labelSpan, input);
        grid.appendChild(fieldWrap);
    }
    fragment.appendChild(grid);
    container.hidden = false;
    container.replaceChildren(fragment);
}
