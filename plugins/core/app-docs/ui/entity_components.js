// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * First-party `STRAT-PLUGIN 0.4.0` entity view renderers for `<stratomicon-document-view>`
 * and `<stratomicon-template-view>`.
 */

import {
    bindRoleLinkActivation,
    mountEntityBlockSlots,
    preventMouseDownFocusLoss,
    resolveEntityLookup,
} from "./block_ui_helpers.js";
import {
    getBlockFixedMode,
    getEntityFixedMode,
    setEntityFixedAll,
} from "./fixed_blocks_model.js";
import {
    TEMPLATE_PLACEHOLDER_CHIPS,
    cloneNomAst,
    getDirectFieldString,
    getEntityAliases,
    getEntityTags,
    removeDirectField,
    setDirectField,
    validateTemplateDefaultFolder,
    validateTemplateTitlePattern,
} from "./nom_ast_helpers.js";
import { buildUnrecognizedFieldsSection } from "./schema_form_view.js";

const DOCUMENT_KNOWN_FIELDS = new Set(["aliases", "doc_spec", "tags", "template"]);
/** @type {WeakMap<HTMLElement, { blockIdsKey: string, blocksHost: HTMLElement, entityId: string, provenanceSlot: HTMLElement | null, templateHeaderSlot: HTMLElement | null }>} */
const ENTITY_HOST_STATES = new WeakMap();
const TEMPLATE_KNOWN_FIELDS = new Set([
    "default_folder",
    "description",
    "tags",
    "target_entity",
    "template_spec",
    "title_pattern",
]);

/**
 * Clears tracked incremental-render DOM state when a document or template custom element unmounts.
 * @param {HTMLElement} host Custom element host node.
 */
export function disposeEntityHost(host) {
    ENTITY_HOST_STATES.delete(host);
}

/**
 * Renders the `<stratomicon-document-view>` entity handler (template provenance chip, tags,
 * unrecognized extra direct fields, and ordered Top-Level Block slots).
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
export function renderDocumentEntityView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const entity = nom.file?.entity ?? null;
    if (!entity) {
        ENTITY_HOST_STATES.delete(host);
        host.replaceChildren();
        return;
    }

    const blocks = entity.blocks ?? [];
    const blockIdsKey = computeEntityBlockIdsKey(blocks);
    const existingState = ENTITY_HOST_STATES.get(host) ?? null;
    if (
        nom.preserveMountedBlocks === true &&
        nom.headerMetaContainer &&
        existingState !== null &&
        existingState.entityId === entity.id &&
        existingState.blockIdsKey === blockIdsKey &&
        existingState.blocksHost.parentNode === host
    ) {
        mountHeaderMetaSlot(documentObject, entity, nom, null, true);
        if (existingState.provenanceSlot !== null) {
            const nextMetaBar = buildDocumentProvenanceBar(documentObject, entity, nom);
            if (nextMetaBar !== null) {
                existingState.provenanceSlot.hidden = false;
                existingState.provenanceSlot.replaceChildren(nextMetaBar);
            } else {
                existingState.provenanceSlot.hidden = true;
                existingState.provenanceSlot.replaceChildren();
            }
        }
        if (blocks.length === 0) {
            syncEmptyBlocksHint(existingState.blocksHost, Boolean(nom.readOnly), "document");
        }
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    mountHeaderMetaSlot(documentObject, entity, nom, fragment, true);

    const provenanceSlot = documentObject.createElement("div");
    provenanceSlot.className = "doc-provenance-slot";
    const metaBar = buildDocumentProvenanceBar(documentObject, entity, nom);
    if (metaBar !== null) {
        provenanceSlot.appendChild(metaBar);
    } else {
        provenanceSlot.hidden = true;
    }
    fragment.appendChild(provenanceSlot);

    const extraSection = buildUnrecognizedFieldsSection(
        documentObject,
        entity.fields,
        DOCUMENT_KNOWN_FIELDS,
        nom
    );
    if (extraSection !== null) {
        fragment.appendChild(extraSection);
    }

    const blocksHost = documentObject.createElement("div");
    blocksHost.className = "blocks-stack";
    fragment.appendChild(blocksHost);
    host.replaceChildren(fragment);
    ENTITY_HOST_STATES.set(host, {
        blockIdsKey,
        blocksHost,
        entityId: entity.id,
        provenanceSlot,
        templateHeaderSlot: null,
    });

    mountEntityBlockSlots(documentObject, blocksHost, blocks, nom, "document");
}

/**
 * Renders the `<stratomicon-template-view>` entity handler (`target_entity`, editable `description`,
 * starter `tags`, "Create from template" action, unrecognized extra fields, and block slots).
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
export function renderTemplateEntityView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const entity = nom.file?.entity ?? null;
    if (!entity) {
        ENTITY_HOST_STATES.delete(host);
        host.replaceChildren();
        return;
    }

    const blocks = entity.blocks ?? [];
    const blockIdsKey = computeEntityBlockIdsKey(blocks);
    const existingState = ENTITY_HOST_STATES.get(host) ?? null;
    if (
        nom.preserveMountedBlocks === true &&
        nom.headerMetaContainer &&
        existingState !== null &&
        existingState.entityId === entity.id &&
        existingState.blockIdsKey === blockIdsKey &&
        existingState.blocksHost.parentNode === host &&
        existingState.templateHeaderSlot !== null &&
        existingState.templateHeaderSlot.parentNode === host
    ) {
        mountHeaderMetaSlot(documentObject, entity, nom, null, false);
        existingState.templateHeaderSlot.replaceChildren(
            buildTemplateHeaderCard(documentObject, entity, nom)
        );
        if (blocks.length === 0) {
            syncEmptyBlocksHint(existingState.blocksHost, Boolean(nom.readOnly), "template");
        }
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    mountHeaderMetaSlot(documentObject, entity, nom, fragment, false);
    const templateHeaderSlot = documentObject.createElement("div");
    templateHeaderSlot.className = "template-header-slot";
    templateHeaderSlot.appendChild(buildTemplateHeaderCard(documentObject, entity, nom));
    fragment.appendChild(templateHeaderSlot);

    const extraSection = buildUnrecognizedFieldsSection(
        documentObject,
        entity.fields,
        TEMPLATE_KNOWN_FIELDS,
        nom
    );
    if (extraSection !== null) {
        fragment.appendChild(extraSection);
    }

    const blocksHost = documentObject.createElement("div");
    blocksHost.className = "blocks-stack";
    fragment.appendChild(blocksHost);
    host.replaceChildren(fragment);
    ENTITY_HOST_STATES.set(host, {
        blockIdsKey,
        blocksHost,
        entityId: entity.id,
        provenanceSlot: null,
        templateHeaderSlot,
    });

    mountEntityBlockSlots(documentObject, blocksHost, blocks, nom, "template");
}

/**
 * Builds the optional template provenance banner at the top of a `<stratomicon-document-view>`.
 * @param {Document} documentObject DOM document factory.
 * @param {NomEntity} entity Document entity AST.
 * @param {NomHandlerViewContext} nom Entity view context.
 * @returns {HTMLDivElement | null}
 */
function buildDocumentProvenanceBar(documentObject, entity, nom) {
    const templateId = getDirectFieldString(entity.fields, "template", "");
    const showStructureLocked = !nom.readOnly && getEntityFixedMode(entity) === "all";
    if (templateId.length === 0 && !showStructureLocked) {
        return null;
    }
    const bar = documentObject.createElement("div");
    bar.className = "doc-provenance-line muted-note";
    if (templateId.length > 0) {
        const lookup = resolveEntityLookup(nom);
        const templateSummary = lookup.get(templateId) ?? null;
        bar.appendChild(documentObject.createTextNode("Template: "));

        const link = documentObject.createElement("span");
        link.className = templateSummary !== null ? "nom-link" : "nom-link nom-link-broken";
        link.setAttribute("role", "link");
        link.tabIndex = 0;
        link.dataset.linkTargetId = templateId;
        link.textContent = templateSummary ? templateSummary.titlePlain || templateId : templateId;
        link.title = templateId;
        bindRoleLinkActivation(
            link,
            () => nom.onNavigateEntity?.(templateId, null),
            nom.globalObject ?? null
        );
        bar.appendChild(link);
    }
    if (showStructureLocked) {
        const lockPill = documentObject.createElement("span");
        lockPill.className = "pill pill-fixed";
        lockPill.dataset.entityFixedBadge = "all";
        lockPill.textContent = "Structure locked";
        lockPill.title =
            "Document block layout is locked (fixed=all). Block content remains editable; switch to Raw .nom mode to unlock.";
        bar.appendChild(lockPill);
    }
    return bar;
}

/**
 * Builds the compact inline alias-entry form shown when adding a document alias.
 * Preserves commas and colons verbatim without splitting on delimiters.
 * @param {Document} documentObject DOM document factory.
 * @param {NomHandlerViewContext} nom Entity view context.
 * @returns {{ form: HTMLFormElement, input: HTMLInputElement }}
 */
function buildInlineAliasesEditor(documentObject, nom) {
    const form = documentObject.createElement("form");
    form.className = "inline-alias-form";
    form.dataset.inlineEditorRoot = "aliases";

    const input = documentObject.createElement("input");
    input.type = "text";
    input.className = "text-input inline-alias-input";
    input.placeholder = "Add alias";
    input.setAttribute("aria-label", "Add alias");
    form.appendChild(input);

    const addButton = documentObject.createElement("button");
    addButton.type = "submit";
    addButton.className = "btn btn-xs btn-primary";
    addButton.textContent = "Add";
    preventMouseDownFocusLoss(addButton);
    form.appendChild(addButton);

    const cancelButton = documentObject.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "btn btn-xs";
    cancelButton.textContent = "Cancel";
    preventMouseDownFocusLoss(cancelButton);
    cancelButton.addEventListener("click", () => {
        nom.onCancelInline?.();
    });
    form.appendChild(cancelButton);

    form.addEventListener("submit", (event) => {
        event.preventDefault();
        nom.onCommitInlineAliases?.(input.value, false);
    });
    input.addEventListener("keydown", (event) => {
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            nom.onCancelInline?.();
        }
    });
    form.addEventListener("focusout", (event) => {
        nom.onInlineFocusOut?.(form, event, () => nom.onCommitInlineAliases?.(input.value, true));
    });
    return { form, input };
}

/**
 * Builds the inline editable aliases row rendered exclusively on `<stratomicon-document-view>`.
 * @param {Document} documentObject DOM document factory.
 * @param {NomEntity} entity Active root document entity AST.
 * @param {NomHandlerViewContext} nom Entity view context.
 * @returns {HTMLDivElement}
 */
function buildInlineAliasesSection(documentObject, entity, nom) {
    const container = documentObject.createElement("div");
    container.className = "doc-aliases-line";
    const aliases = getEntityAliases(entity.fields);
    const readOnly = Boolean(nom.readOnly);
    const isEditingAliases = !readOnly && nom.editingTarget?.kind === "aliases";

    if (aliases.length > 0) {
        const prefix = documentObject.createElement("span");
        prefix.className = "doc-aliases-label";
        prefix.textContent = "aka";
        container.appendChild(prefix);
    }

    for (const alias of aliases) {
        const chip = documentObject.createElement("span");
        chip.className = readOnly ? "alias-chip alias-chip-readonly" : "alias-chip";
        const label = documentObject.createElement("span");
        label.textContent = alias;
        chip.appendChild(label);

        if (!readOnly) {
            const removeButton = documentObject.createElement("button");
            removeButton.type = "button";
            removeButton.className = "alias-chip-remove";
            removeButton.title = `Remove alias ${alias}`;
            removeButton.setAttribute("aria-label", `Remove alias ${alias}`);
            removeButton.textContent = "×";
            preventMouseDownFocusLoss(removeButton);
            removeButton.addEventListener("click", (event) => {
                event.stopPropagation();
                nom.onQuickRemoveAlias?.(alias);
            });
            chip.appendChild(removeButton);
        }
        container.appendChild(chip);
    }

    if (readOnly) {
        container.hidden = aliases.length === 0;
        return container;
    }

    if (isEditingAliases) {
        const editorWrap = buildInlineAliasesEditor(documentObject, nom);
        container.appendChild(editorWrap.form);
        nom.onRegisterFocusTarget?.(editorWrap.input);
        return container;
    }

    const addButton = documentObject.createElement("button");
    addButton.type = "button";
    addButton.className = "alias-chip alias-chip-add";
    addButton.textContent = "+ Add alias";
    addButton.addEventListener("click", (event) => {
        event.stopPropagation();
        nom.onStartInlineAliases?.();
    });
    container.appendChild(addButton);
    return container;
}

/**
 * Builds the compact inline tag-entry form shown when editing entity tags.
 * @param {Document} documentObject DOM document factory.
 * @param {NomHandlerViewContext} nom Entity view context.
 * @returns {{ form: HTMLFormElement, input: HTMLInputElement }}
 */
function buildInlineTagsEditor(documentObject, nom) {
    const form = documentObject.createElement("form");
    form.className = "inline-tag-form";
    form.dataset.inlineEditorRoot = "tags";

    const input = documentObject.createElement("input");
    input.type = "text";
    input.className = "text-input inline-tag-input";
    input.placeholder = "Add tags (comma-separated)";
    input.setAttribute("aria-label", "Add tags");
    form.appendChild(input);

    const addButton = documentObject.createElement("button");
    addButton.type = "submit";
    addButton.className = "btn btn-xs btn-primary";
    addButton.textContent = "Add";
    preventMouseDownFocusLoss(addButton);
    form.appendChild(addButton);

    const cancelButton = documentObject.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "btn btn-xs";
    cancelButton.textContent = "Cancel";
    preventMouseDownFocusLoss(cancelButton);
    cancelButton.addEventListener("click", () => {
        nom.onCancelInline?.();
    });
    form.appendChild(cancelButton);

    form.addEventListener("submit", (event) => {
        event.preventDefault();
        nom.onCommitInlineTags?.(input.value, false);
    });
    input.addEventListener("keydown", (event) => {
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            nom.onCancelInline?.();
        }
    });
    form.addEventListener("focusout", (event) => {
        nom.onInlineFocusOut?.(form, event, () => nom.onCommitInlineTags?.(input.value, true));
    });
    return { form, input };
}

/**
 * Builds the inline editable tags row shared by `<stratomicon-document-view>` and `<stratomicon-template-view>`.
 * @param {Document} documentObject DOM document factory.
 * @param {NomEntity} entity Active root entity AST.
 * @param {NomHandlerViewContext} nom Entity view context.
 * @returns {HTMLDivElement}
 */
function buildInlineTagsSection(documentObject, entity, nom) {
    const container = documentObject.createElement("div");
    container.className = "doc-tags-line";
    const tags = getEntityTags(entity.fields);
    const readOnly = Boolean(nom.readOnly);
    const isEditingTags = !readOnly && nom.editingTarget?.kind === "tags";

    for (const tag of tags) {
        if (readOnly && typeof nom.onSelectTag === "function") {
            const tagButton = documentObject.createElement("button");
            tagButton.type = "button";
            tagButton.className = "tag-chip tag-chip-readonly tag-chip-clickable";
            tagButton.textContent = `#${tag}`;
            tagButton.title = `Filter Search by #${tag}`;
            tagButton.setAttribute("aria-label", `Filter Search by #${tag}`);
            tagButton.addEventListener("click", (event) => {
                event.stopPropagation();
                nom.onSelectTag?.(tag);
            });
            container.appendChild(tagButton);
            continue;
        }
        const chip = documentObject.createElement("span");
        chip.className = readOnly ? "tag-chip tag-chip-readonly" : "tag-chip";
        const label = documentObject.createElement("span");
        label.textContent = `#${tag}`;
        chip.appendChild(label);

        if (!readOnly) {
            const removeButton = documentObject.createElement("button");
            removeButton.type = "button";
            removeButton.className = "tag-chip-remove";
            removeButton.title = `Remove tag ${tag}`;
            removeButton.setAttribute("aria-label", `Remove tag ${tag}`);
            removeButton.textContent = "×";
            preventMouseDownFocusLoss(removeButton);
            removeButton.addEventListener("click", (event) => {
                event.stopPropagation();
                nom.onQuickRemoveTag?.(tag);
            });
            chip.appendChild(removeButton);
        }
        container.appendChild(chip);
    }

    if (readOnly) {
        container.hidden = tags.length === 0;
        return container;
    }

    if (isEditingTags) {
        const editorWrap = buildInlineTagsEditor(documentObject, nom);
        container.appendChild(editorWrap.form);
        nom.onRegisterFocusTarget?.(editorWrap.input);
        return container;
    }

    const addButton = documentObject.createElement("button");
    addButton.type = "button";
    addButton.className = "tag-chip tag-chip-add";
    addButton.textContent = "+ Add tag";
    addButton.addEventListener("click", (event) => {
        event.stopPropagation();
        nom.onStartInlineTags?.();
    });
    container.appendChild(addButton);
    return container;
}

/**
 * Builds the template header metadata bar with `target_entity`, usage count, editable `description`,
 * `default_folder`, `title_pattern`, placeholder insert helpers, and "Create from template" trigger.
 * @param {Document} documentObject DOM document factory.
 * @param {NomEntity} entity Template entity AST.
 * @param {NomHandlerViewContext} nom Entity view context.
 * @returns {HTMLDivElement}
 */
function buildTemplateHeaderCard(documentObject, entity, nom) {
    const card = documentObject.createElement("div");
    card.className = "template-meta-bar";

    const topRow = documentObject.createElement("div");
    topRow.className = "template-meta-top";

    const topLeft = documentObject.createElement("div");
    topLeft.className = "template-meta-top-left";

    const targetEntity = getDirectFieldString(entity.fields, "target_entity", "document");
    if (!nom.readOnly) {
        const targetWrap = documentObject.createElement("label");
        targetWrap.className = "template-target-editor";
        const targetLabel = documentObject.createElement("span");
        targetLabel.className = "muted-note";
        targetLabel.textContent = "Target:";
        const targetSelect = documentObject.createElement("select");
        targetSelect.className = "select-input template-target-select";
        targetSelect.setAttribute("aria-label", "Target entity type");
        const candidates = collectTemplateTargetDirectives(nom.activeSchema, targetEntity);
        for (const directive of candidates) {
            const option = documentObject.createElement("option");
            option.value = directive;
            option.textContent = directive;
            option.selected = directive === targetEntity;
            targetSelect.appendChild(option);
        }
        targetSelect.addEventListener("change", () => {
            if (!nom.file) {
                return;
            }
            const nextFile = cloneNomAst(nom.file);
            setDirectField(nextFile.entity.fields, "target_entity", [
                { kind: "bare", value: targetSelect.value },
            ]);
            nom.onMutateFile?.(nextFile);
        });
        targetWrap.append(targetLabel, targetSelect);
        topLeft.appendChild(targetWrap);
    } else {
        const targetBadge = documentObject.createElement("span");
        targetBadge.className = "pill pill-template";
        targetBadge.textContent = `Target: ${targetEntity}`;
        topLeft.appendChild(targetBadge);
    }

    const usageCount = countTemplateInstances(entity.id, nom.entities);
    const usageNoun = targetEntity === "document" ? "document" : "item";
    const usageLabel =
        usageCount === 1 ? `Used by 1 ${usageNoun}` : `Used by ${usageCount} ${usageNoun}s`;
    if (typeof nom.onShowBacklinks === "function") {
        const usageButton = documentObject.createElement("button");
        usageButton.type = "button";
        usageButton.className = "pill template-usage-pill";
        usageButton.textContent = usageLabel;
        usageButton.title = "Show documents linked to this template in Backlinks";
        usageButton.addEventListener("click", () => {
            nom.onShowBacklinks?.();
        });
        topLeft.appendChild(usageButton);
    } else {
        const usagePill = documentObject.createElement("span");
        usagePill.className = "pill template-usage-pill";
        usagePill.textContent = usageLabel;
        topLeft.appendChild(usagePill);
    }
    const isStructureLocked = getEntityFixedMode(entity) === "all";
    if (nom.readOnly && isStructureLocked) {
        const lockedBadge = documentObject.createElement("span");
        lockedBadge.className = "pill pill-fixed";
        lockedBadge.dataset.templateFixedAllBadge = "true";
        lockedBadge.textContent = "Structure locked";
        lockedBadge.title = "Documents instantiated from this template lock their block layout (fixed=all)";
        topLeft.appendChild(lockedBadge);
    }
    topRow.appendChild(topLeft);

    if (nom.detail && typeof nom.onCreateFromTemplate === "function") {
        const instantiateButton = documentObject.createElement("button");
        instantiateButton.type = "button";
        instantiateButton.className = "btn btn-xs btn-primary";
        instantiateButton.textContent = `Create ${targetEntity} from template`;
        instantiateButton.addEventListener("click", () => {
            void nom.onCreateFromTemplate?.(nom.detail);
        });
        topRow.appendChild(instantiateButton);
    }
    card.appendChild(topRow);

    const descriptionText = getDirectFieldString(entity.fields, "description", "");
    const defaultFolderText = getDirectFieldString(entity.fields, "default_folder", "");
    const titlePatternText = getDirectFieldString(entity.fields, "title_pattern", "");

    if (!nom.readOnly) {
        const descInput = documentObject.createElement("input");
        descInput.type = "text";
        descInput.className = "text-input template-description-input";
        descInput.dataset.nomPlainInput = "true";
        descInput.placeholder = "Optional template description";
        descInput.setAttribute("aria-label", "Template description");
        descInput.value = descriptionText;
        let descDirty = false;
        const commitDescription = () => {
            descDirty = false;
            if (!nom.file) {
                return;
            }
            const nextFile = cloneNomAst(nom.file);
            const trimmed = descInput.value.trim();
            if (trimmed.length === 0) {
                removeDirectField(nextFile.entity.fields, "description");
            } else {
                setDirectField(nextFile.entity.fields, "description", [
                    { kind: "quoted", value: trimmed },
                ]);
            }
            nom.onMutateFile?.(nextFile);
        };
        descInput.addEventListener("input", () => {
            descDirty = true;
        });
        descInput.addEventListener("change", commitDescription);
        descInput.addEventListener("blur", () => {
            if (descDirty) {
                commitDescription();
            }
        });
        card.appendChild(descInput);

        const validationNote = documentObject.createElement("p");
        validationNote.className = "template-meta-error";
        validationNote.hidden = true;

        const defaultsGrid = documentObject.createElement("div");
        defaultsGrid.className = "template-defaults-grid";

        const folderWrap = documentObject.createElement("label");
        folderWrap.className = "template-default-field";
        const folderLabel = documentObject.createElement("span");
        folderLabel.className = "muted-note";
        folderLabel.textContent = "Default folder";
        const folderInput = documentObject.createElement("input");
        folderInput.type = "text";
        folderInput.className = "text-input mono-input template-default-folder-input";
        folderInput.dataset.nomPlainInput = "true";
        folderInput.placeholder = "e.g. tasks or journal/{{year}}/{{month}}";
        folderInput.setAttribute("aria-label", "Default folder");
        folderInput.value = defaultFolderText;
        let folderDirty = false;
        const commitDefaultFolder = () => {
            folderDirty = false;
            if (!nom.file) {
                return;
            }
            const check = validateTemplateDefaultFolder(folderInput.value);
            if (!check.valid) {
                validationNote.textContent = check.message ?? "Invalid default folder.";
                validationNote.hidden = false;
                return;
            }
            validationNote.hidden = true;
            folderInput.value = check.normalized;
            const nextFile = cloneNomAst(nom.file);
            if (check.normalized.length === 0) {
                removeDirectField(nextFile.entity.fields, "default_folder");
            } else {
                setDirectField(nextFile.entity.fields, "default_folder", [
                    { kind: "quoted", value: check.normalized },
                ]);
            }
            nom.onMutateFile?.(nextFile);
        };
        folderInput.addEventListener("input", () => {
            folderDirty = true;
        });
        folderInput.addEventListener("change", commitDefaultFolder);
        folderInput.addEventListener("blur", () => {
            if (folderDirty) {
                commitDefaultFolder();
            }
        });
        folderWrap.append(folderLabel, folderInput);

        const patternWrap = documentObject.createElement("label");
        patternWrap.className = "template-default-field";
        const patternLabel = documentObject.createElement("span");
        patternLabel.className = "muted-note";
        patternLabel.textContent = "Title pattern";
        const patternInput = documentObject.createElement("input");
        patternInput.type = "text";
        patternInput.className = "text-input template-title-pattern-input";
        patternInput.dataset.nomPlainInput = "true";
        patternInput.placeholder = "e.g. {{date}} Meeting notes";
        patternInput.setAttribute("aria-label", "Starter title pattern");
        patternInput.value = titlePatternText;
        let patternDirty = false;
        const commitTitlePattern = () => {
            patternDirty = false;
            if (!nom.file) {
                return;
            }
            const check = validateTemplateTitlePattern(patternInput.value);
            if (!check.valid) {
                validationNote.textContent = check.message ?? "Invalid title pattern.";
                validationNote.hidden = false;
                return;
            }
            validationNote.hidden = true;
            patternInput.value = check.trimmed;
            const nextFile = cloneNomAst(nom.file);
            if (check.trimmed.length === 0) {
                removeDirectField(nextFile.entity.fields, "title_pattern");
            } else {
                setDirectField(nextFile.entity.fields, "title_pattern", [
                    { kind: "quoted", value: check.trimmed },
                ]);
            }
            nom.onMutateFile?.(nextFile);
        };
        patternInput.addEventListener("input", () => {
            patternDirty = true;
        });
        patternInput.addEventListener("change", commitTitlePattern);
        patternInput.addEventListener("blur", () => {
            if (patternDirty) {
                commitTitlePattern();
            }
        });
        patternWrap.append(patternLabel, patternInput);

        defaultsGrid.append(folderWrap, patternWrap);
        card.append(defaultsGrid, validationNote);

        const fixedToggleLabel = documentObject.createElement("label");
        fixedToggleLabel.className = "template-fixed-toggle";
        const fixedCheckbox = documentObject.createElement("input");
        fixedCheckbox.type = "checkbox";
        fixedCheckbox.className = "template-fixed-all-checkbox";
        fixedCheckbox.checked = isStructureLocked;
        fixedCheckbox.setAttribute("aria-label", "Lock document structure");
        fixedCheckbox.addEventListener("change", () => {
            if (!nom.file) {
                return;
            }
            const nextFile = cloneNomAst(nom.file);
            if (!setEntityFixedAll(nextFile.entity, Boolean(fixedCheckbox.checked))) {
                fixedCheckbox.checked = isStructureLocked;
                return;
            }
            nom.onMutateFile?.(nextFile);
        });
        const fixedToggleText = documentObject.createElement("span");
        fixedToggleText.className = "muted-note";
        fixedToggleText.textContent = "Lock document structure (fixed=all)";
        fixedToggleLabel.title =
            "Prevent adding, moving, or removing blocks in documents created from this template (block content stays editable; Raw .nom can unlock)";
        fixedToggleLabel.append(fixedCheckbox, fixedToggleText);
        card.appendChild(fixedToggleLabel);

        card.appendChild(buildTemplatePlaceholderBar(documentObject, nom));
    } else {
        if (descriptionText.trim().length > 0) {
            const descParagraph = documentObject.createElement("p");
            descParagraph.className = "muted-note template-description-text";
            descParagraph.textContent = descriptionText;
            card.appendChild(descParagraph);
        }
        if (defaultFolderText.trim().length > 0 || titlePatternText.trim().length > 0) {
            const defaultsSummary = documentObject.createElement("div");
            defaultsSummary.className = "template-defaults-summary";
            if (defaultFolderText.trim().length > 0) {
                const folderChip = documentObject.createElement("span");
                folderChip.className = "template-meta-chip";
                folderChip.textContent = `Folder: ${defaultFolderText.trim()}`;
                defaultsSummary.appendChild(folderChip);
            }
            if (titlePatternText.trim().length > 0) {
                const patternChip = documentObject.createElement("span");
                patternChip.className = "template-meta-chip";
                patternChip.textContent = `Title: ${titlePatternText.trim()}`;
                defaultsSummary.appendChild(patternChip);
            }
            card.appendChild(defaultsSummary);
        }
    }

    return card;
}

/**
 * Builds the clickable placeholder chip strip for `<stratomicon-template-view>` Edit mode.
 * Clicking a chip inserts its token at the active text input caret or copies it to the clipboard.
 * @param {Document} documentObject DOM document factory.
 * @param {NomHandlerViewContext} nom Entity view context.
 * @returns {HTMLDivElement}
 */
function buildTemplatePlaceholderBar(documentObject, nom) {
    const bar = documentObject.createElement("div");
    bar.className = "template-placeholder-bar";

    const hint = documentObject.createElement("span");
    hint.className = "muted-note template-placeholder-hint";
    hint.textContent = "Placeholders:";
    bar.appendChild(hint);

    for (const chip of TEMPLATE_PLACEHOLDER_CHIPS) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "template-placeholder-chip";
        button.dataset.templatePlaceholder = chip.token;
        button.textContent = chip.label;
        button.title = `${chip.description} (click to insert at cursor or copy)`;
        preventMouseDownFocusLoss(button);
        button.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!insertPlaceholderAtActiveInput(documentObject, chip.token)) {
                void nom.onCopyText?.(chip.token, "placeholder");
            }
        });
        bar.appendChild(button);
    }
    return bar;
}

/**
 * Computes a compact structural signature over ordered Top-Level Block IDs and directives.
 * @param {Array<NomBlock>} blocks Ordered Top-Level Blocks.
 * @returns {string}
 */
function computeEntityBlockIdsKey(blocks) {
    return (blocks ?? [])
        .map((block) => `${block.id}:${block.directive}:${getBlockFixedMode(block) ?? ""}`)
        .join("|");
}

/**
 * Counts vault entities whose direct `template` field references `templateId`.
 * @param {string} templateId Template entity ID.
 * @param {Array<EntitySummary> | null | undefined} entities Indexed entity summaries.
 * @returns {number}
 */
function countTemplateInstances(templateId, entities) {
    if (!templateId || !Array.isArray(entities)) {
        return 0;
    }
    let count = 0;
    for (const summary of entities) {
        if (
            summary?.id !== templateId &&
            getDirectFieldString(summary?.fields, "template", "") === templateId
        ) {
            count += 1;
        }
    }
    return count;
}

/**
 * Inserts `token` at the active editable text input or textarea selection inside `documentObject`.
 * Returns `false` when no editable text field is focused.
 * @param {Document} documentObject Active DOM document.
 * @param {string} token Placeholder token string (for example `"{{date}}"`).
 * @returns {boolean}
 */
function insertPlaceholderAtActiveInput(documentObject, token) {
    const active = /** @type {HTMLInputElement | HTMLTextAreaElement | null} */ (
        documentObject?.activeElement ?? null
    );
    if (!active) {
        return false;
    }
    const isTextField =
        active.tagName === "TEXTAREA" ||
        (active.tagName === "INPUT" &&
            !["button", "checkbox", "file", "radio", "reset", "submit"].includes(
                String(active.type ?? "text").toLowerCase()
            ));
    if (!isTextField || active.readOnly || active.disabled || typeof active.value !== "string") {
        return false;
    }
    const start = Number.isSafeInteger(active.selectionStart)
        ? active.selectionStart
        : active.value.length;
    const end = Number.isSafeInteger(active.selectionEnd) ? active.selectionEnd : start;
    active.value = `${active.value.slice(0, start)}${token}${active.value.slice(end)}`;
    const nextCaret = start + token.length;
    if (typeof active.setSelectionRange === "function") {
        active.setSelectionRange(nextCaret, nextCaret);
    }
    if (typeof active.dispatchEvent === "function") {
        active.dispatchEvent(
            typeof Event === "function"
                ? new Event("input", { bubbles: true })
                : /** @type {any} */ ({ bubbles: true, type: "input" })
        );
    }
    return true;
}

/**
 * Collects selectable target entity directives for `<stratomicon-template-view>` Edit mode.
 * @param {ActiveSchema | null | undefined} activeSchema Active compiled schema.
 * @param {string} currentTarget Currently configured `target_entity` directive.
 * @returns {Array<string>}
 */
function collectTemplateTargetDirectives(activeSchema, currentTarget) {
    const directives = new Set();
    for (const rule of activeSchema?.entityRules ?? []) {
        if (rule?.directive && rule.directive !== "template") {
            directives.add(rule.directive);
        }
    }
    if (directives.size === 0) {
        directives.add("document");
    }
    if (currentTarget && currentTarget.length > 0) {
        directives.add(currentTarget);
    }
    return [...directives].sort((left, right) => {
        if (left === "document") {
            return -1;
        }
        if (right === "document") {
            return 1;
        }
        return left.localeCompare(right);
    });
}

/**
 * Mounts the entity tags strip (and document aliases strip when `includeAliases` is true) directly
 * into `.doc-display-header` above the header divider when `nom.headerMetaContainer` is provided,
 * falling back to `fallbackFragment` for standalone mounts.
 * @param {Document} documentObject DOM document factory.
 * @param {NomEntity} entity Active root entity AST.
 * @param {NomHandlerViewContext} nom Entity view context.
 * @param {DocumentFragment} fallbackFragment Host fragment used when no header slot is supplied.
 * @param {boolean} includeAliases Whether to include the document-only aliases strip.
 */
function mountHeaderMetaSlot(documentObject, entity, nom, fallbackFragment, includeAliases) {
    const sections = [buildInlineTagsSection(documentObject, entity, nom)];
    if (includeAliases) {
        sections.push(buildInlineAliasesSection(documentObject, entity, nom));
    }
    const headerMetaSlot = nom.headerMetaContainer ?? null;
    if (headerMetaSlot) {
        headerMetaSlot.hidden = sections.every((section) => section.hidden);
        headerMetaSlot.replaceChildren(...sections);
        return;
    }
    if (fallbackFragment) {
        for (const section of sections) {
            fallbackFragment.appendChild(section);
        }
    }
}

/**
 * Updates the empty-document hint copy in place when toggling Display <-> Edit on a zero-block entity.
 * @param {HTMLElement} blocksHost Mounted `.blocks-stack` container.
 * @param {boolean} readOnly True in Display mode.
 * @param {string} emptyNoun Entity noun (`"document"` or `"template"`).
 */
function syncEmptyBlocksHint(blocksHost, readOnly, emptyNoun) {
    const hint = blocksHost.querySelector?.(".empty-blocks-hint") ?? null;
    if (hint) {
        hint.textContent = readOnly
            ? `This ${emptyNoun} has no building blocks yet.`
            : `This ${emptyNoun} has no building blocks yet. Add a block below to start writing.`;
    }
}
