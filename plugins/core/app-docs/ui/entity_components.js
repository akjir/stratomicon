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
    cloneNomAst,
    getDirectFieldString,
    getEntityAliases,
    getEntityTags,
    removeDirectField,
    setDirectField,
} from "./nom_ast_helpers.js";
import { buildUnrecognizedFieldsSection } from "./schema_form_view.js";

const DOCUMENT_KNOWN_FIELDS = new Set(["aliases", "doc_spec", "tags", "template"]);
const TEMPLATE_KNOWN_FIELDS = new Set(["description", "tags", "target_entity", "template_spec"]);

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
        host.replaceChildren();
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    mountHeaderMetaSlot(documentObject, entity, nom, fragment, true);

    const metaBar = buildDocumentProvenanceBar(documentObject, entity, nom);
    if (metaBar !== null) {
        fragment.appendChild(metaBar);
    }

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

    mountEntityBlockSlots(documentObject, blocksHost, entity.blocks ?? [], nom, "document");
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
        host.replaceChildren();
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    mountHeaderMetaSlot(documentObject, entity, nom, fragment, false);
    fragment.appendChild(buildTemplateHeaderCard(documentObject, entity, nom));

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

    mountEntityBlockSlots(documentObject, blocksHost, entity.blocks ?? [], nom, "template");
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
    if (templateId.length === 0) {
        return null;
    }
    const lookup = resolveEntityLookup(nom);
    const templateSummary = lookup.get(templateId) ?? null;
    const bar = documentObject.createElement("div");
    bar.className = "doc-provenance-line muted-note";
    bar.appendChild(documentObject.createTextNode("Template: "));

    const link = documentObject.createElement("span");
    link.className = templateSummary !== null ? "nom-link" : "nom-link nom-link-broken";
    link.setAttribute("role", "link");
    link.tabIndex = 0;
    link.textContent = templateSummary ? templateSummary.titlePlain || templateId : templateId;
    link.title = templateId;
    bindRoleLinkActivation(
        link,
        () => nom.onNavigateEntity?.(templateId, null),
        nom.globalObject ?? null
    );
    bar.appendChild(link);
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
    cancelButton.className = "btn btn-xs btn-subtle";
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
    cancelButton.className = "btn btn-xs btn-subtle";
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
 * Builds the template header metadata bar with `target_entity`, editable `description`,
 * and "Create document from template" trigger (`STRAT-DOC-008`).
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
        topRow.appendChild(targetWrap);
    } else {
        const targetBadge = documentObject.createElement("span");
        targetBadge.className = "pill pill-template";
        targetBadge.textContent = `Target: ${targetEntity}`;
        topRow.appendChild(targetBadge);
    }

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
    if (!nom.readOnly) {
        const descInput = documentObject.createElement("input");
        descInput.type = "text";
        descInput.className = "text-input template-description-input";
        descInput.dataset.nomPlainInput = "true";
        descInput.placeholder = "Optional template description";
        descInput.setAttribute("aria-label", "Template description");
        descInput.value = descriptionText;
        descInput.addEventListener("change", () => {
            if (!nom.file) {
                return;
            }
            const nextFile = cloneNomAst(nom.file);
            const trimmed = descInput.value.trim();
            if (trimmed.length === 0) {
                removeDirectField(nextFile.entity.fields, "description");
            } else {
                setDirectField(nextFile.entity.fields, "description", [{ kind: "quoted", value: trimmed }]);
            }
            nom.onMutateFile?.(nextFile);
        });
        card.appendChild(descInput);
    } else if (descriptionText.trim().length > 0) {
        const descParagraph = documentObject.createElement("p");
        descParagraph.className = "muted-note template-description-text";
        descParagraph.textContent = descriptionText;
        card.appendChild(descParagraph);
    }

    return card;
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
    for (const section of sections) {
        fallbackFragment.appendChild(section);
    }
}
