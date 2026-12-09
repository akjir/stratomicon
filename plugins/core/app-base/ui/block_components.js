// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * First-party `STRAT-PLUGIN 0.3.0` Web Components for `app-base`: `document`, `template`,
 * and the six core default building blocks (`text`, `heading`, `properties`, `checklist`, `callout`, `code`).
 */

import {
    attachInlineKeyHandlers,
    bindInlineEditTrigger,
    preventMouseDownFocusLoss,
} from "./block_ui_helpers.js";
import {
    disposeCodeBlockHost,
    renderCodeBlockView,
} from "./code_block_component.js";
import {
    MAX_HEADING_LEVEL,
    MAX_NUMBERED_HEADING_LEVEL,
    MIN_HEADING_LEVEL,
} from "./editor_model.js";
import { hasSelectedText, renderInlineFragment } from "./inline.js";
import {
    cloneNomAst,
    getBlockDirectFields,
    getBlockFieldBool,
    getBlockFieldInt,
    getBlockFieldString,
    getBlockFieldsByName,
    getDirectFieldString,
    getEntityTags,
    isValidDirectiveName,
    removeBlockDirectField,
    removeDirectField,
    setBlockDirectField,
    setDirectField,
} from "./nom_ast_helpers.js";
import { buildUnrecognizedFieldsSection } from "./schema_form_view.js";
import { autoSizeTextarea } from "./views.js";

const CALLOUT_TONE_OPTIONS = Object.freeze([
    { label: "Info", value: "info" },
    { label: "Note", value: "note" },
    { label: "Warning", value: "warn" },
]);
const DOCUMENT_KNOWN_FIELDS = new Set(["doc_spec", "tags", "template"]);
const HEADING_LEVEL_OPTIONS = Object.freeze([
    { label: "H1", value: "1" },
    { label: "H2", value: "2" },
    { label: "H3", value: "3" },
    { label: "H4", value: "4" },
    { label: "H5", value: "5" },
    { label: "H6", value: "6" },
]);
const HEADING_NUMBERING_NOTE = "Numbering applies to H1 to H3.";
const TEMPLATE_KNOWN_FIELDS = new Set(["description", "tags", "target_entity", "template_spec"]);

/**
 * Registers all eight `app-base` `STRAT-PLUGIN 0.3.0` `.nom` Web Components in `globalObject.customElements`.
 * @param {StratomiconGlobalObject} [globalObject] Host window or test global scope.
 */
export function registerCoreNomComponents(globalObject = globalThis) {
    const registry = globalObject?.customElements ?? null;
    const BaseElement = globalObject?.HTMLElement ?? globalThis.HTMLElement ?? null;
    if (!registry || typeof registry.define !== "function" || typeof BaseElement !== "function") {
        return;
    }
    /** @type {Array<[string, (host: HTMLElement, context: NomPluginContext) => void, ((host: HTMLElement) => void)?]>} */
    const definitions = [
        ["stratomicon-document-view", renderDocumentEntityView],
        ["stratomicon-template-view", renderTemplateEntityView],
        ["stratomicon-text-block", renderTextBlockView],
        ["stratomicon-heading-block", renderHeadingBlockView],
        ["stratomicon-properties-block", renderPropertiesBlockView],
        ["stratomicon-checklist-block", renderChecklistBlockView],
        ["stratomicon-callout-block", renderCalloutBlockView],
        ["stratomicon-code-block", renderCodeBlockView, disposeCodeBlockHost],
    ];
    for (const [tagName, renderer, onDispose] of definitions) {
        if (typeof registry.get === "function" && registry.get(tagName)) {
            continue;
        }
        registry.define(
            tagName,
            createNomComponentClass(
                /** @type {typeof HTMLElement} */ (BaseElement),
                renderer,
                onDispose
            )
        );
    }
}

/**
 * Creates a lightweight `HTMLElement` subclass implementing the `STRAT-PLUGIN 0.3.0`
 * `setPluginContext` / `updateNomContext` / `disconnectedCallback` contract.
 * @param {typeof HTMLElement} BaseElement Environment `HTMLElement` base constructor.
 * @param {(host: HTMLElement, context: NomPluginContext) => void} renderer Pure DOM renderer.
 * @param {(host: HTMLElement) => void} [onDispose] Optional host cleanup hook invoked on disconnect.
 * @returns {CustomElementConstructor}
 */
function createNomComponentClass(BaseElement, renderer, onDispose) {
    return class StratomiconNomElement extends BaseElement {
        constructor() {
            super();
            /** @type {NomPluginContext | null} */
            this._pluginContext = null;
        }

        /**
         * Receives the initial frozen `STRAT-PLUGIN 0.3.0` plugin + `.nom` context.
         * @param {NomPluginContext} context Frozen plugin context.
         */
        setPluginContext(context) {
            this._pluginContext = context;
            this._renderCurrent();
        }

        /**
         * Receives an updated `.nom` handler view context without recreating the element.
         * Skips DOM teardown on theme-only updates because `app-base` components use CSS variables.
         * @param {Readonly<NomHandlerViewContext>} nextNomContext Updated `.nom` context.
         */
        updateNomContext(nextNomContext) {
            if (this._pluginContext === null) {
                return;
            }
            const previousNom = this._pluginContext.nom;
            this._pluginContext = Object.freeze({
                ...this._pluginContext,
                nom: nextNomContext,
            });
            if (isThemeOnlyContextChange(previousNom, nextNomContext)) {
                return;
            }
            this._renderCurrent();
        }

        /** Clears retained references and component-scoped resources on host unmount. */
        disconnectedCallback() {
            onDispose?.(this);
            this._pluginContext = null;
            this.replaceChildren();
        }

        /** Renders the active context into this host element. */
        _renderCurrent() {
            if (this._pluginContext === null) {
                return;
            }
            renderer(this, this._pluginContext);
        }
    };
}

/**
 * Returns true when `nextNom` differs from `previousNom` exclusively in its `theme` property.
 * @param {Readonly<NomHandlerViewContext> | null | undefined} previousNom Previous `.nom` context.
 * @param {Readonly<NomHandlerViewContext> | null | undefined} nextNom Updated `.nom` context.
 * @returns {boolean}
 */
function isThemeOnlyContextChange(previousNom, nextNom) {
    if (!previousNom || !nextNom || typeof previousNom !== "object" || typeof nextNom !== "object") {
        return false;
    }
    const previousKeys = Object.keys(previousNom);
    const nextKeys = Object.keys(nextNom);
    if (previousKeys.length !== nextKeys.length) {
        return false;
    }
    for (const key of previousKeys) {
        if (key === "theme") {
            continue;
        }
        if (!Object.hasOwn(nextNom, key) || !Object.is(previousNom[key], nextNom[key])) {
            return false;
        }
    }
    return true;
}

/**
 * Renders the `<stratomicon-document-view>` entity handler (template provenance chip, tags,
 * unrecognized extra direct fields, and ordered Top-Level Block slots).
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
function renderDocumentEntityView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const entity = nom.file?.entity ?? null;
    if (!entity) {
        host.replaceChildren();
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    mountHeaderTagsSlot(documentObject, entity, nom, fragment);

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

    mountEntityBlockSlots(documentObject, blocksHost, entity.blocks ?? [], nom);
}

/**
 * Renders the `<stratomicon-template-view>` entity handler (`target_entity`, editable `description`,
 * starter `tags`, "Create from template" action, unrecognized extra fields, and block slots).
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
function renderTemplateEntityView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const entity = nom.file?.entity ?? null;
    if (!entity) {
        host.replaceChildren();
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    mountHeaderTagsSlot(documentObject, entity, nom, fragment);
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

    mountEntityBlockSlots(documentObject, blocksHost, entity.blocks ?? [], nom);
}

/**
 * Renders the `<stratomicon-text-block>` resting view or inline editor.
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
function renderTextBlockView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const block = nom.block;
    if (!block) {
        host.replaceChildren();
        return;
    }
    if (nom.isEditing && !nom.readOnly) {
        host.replaceChildren(buildTextBlockEditor(documentObject, block, nom));
        return;
    }
    host.replaceChildren(buildTextBlockResting(documentObject, block, nom));
}

/**
 * Renders the `<stratomicon-heading-block>` resting view (`H1` to `H6` + H1-H3 numbering) or editor.
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
function renderHeadingBlockView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const block = nom.block;
    if (!block) {
        host.replaceChildren();
        return;
    }
    if (nom.isEditing && !nom.readOnly) {
        host.replaceChildren(buildHeadingBlockEditor(documentObject, block, nom));
        return;
    }
    host.replaceChildren(buildHeadingBlockResting(documentObject, block, nom));
}

/**
 * Renders the `<stratomicon-properties-block>` resting grid or inline key-value editor.
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
function renderPropertiesBlockView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const block = nom.block;
    if (!block) {
        host.replaceChildren();
        return;
    }
    if (nom.isEditing && !nom.readOnly) {
        host.replaceChildren(buildPropertiesBlockEditor(documentObject, block, nom));
        return;
    }
    host.replaceChildren(buildPropertiesBlockResting(documentObject, block, nom));
}

/**
 * Renders the `<stratomicon-checklist-block>` resting interactive checklist or inline item editor.
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
function renderChecklistBlockView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const block = nom.block;
    if (!block) {
        host.replaceChildren();
        return;
    }
    if (nom.isEditing && !nom.readOnly) {
        host.replaceChildren(buildChecklistBlockEditor(documentObject, block, nom));
        return;
    }
    host.replaceChildren(buildChecklistBlockResting(documentObject, block, nom));
}

/**
 * Renders the `<stratomicon-callout-block>` resting tone box or inline callout editor.
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
function renderCalloutBlockView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const block = nom.block;
    if (!block) {
        host.replaceChildren();
        return;
    }
    if (nom.isEditing && !nom.readOnly) {
        host.replaceChildren(buildCalloutBlockEditor(documentObject, block, nom));
        return;
    }
    host.replaceChildren(buildCalloutBlockResting(documentObject, block, nom));
}

/**
 * Builds the inline editor for a `callout` block (`tone`, optional `heading`, `body`), preserving
 * all unrecognized extra fields and sub-blocks untouched.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable callout block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildCalloutBlockEditor(documentObject, block, nom) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";

    const row = documentObject.createElement("div");
    row.className = "field-row";

    const toneSelect = documentObject.createElement("select");
    toneSelect.className = "select-input callout-tone-select";
    toneSelect.setAttribute("aria-label", "Callout tone");
    const currentTone = getBlockFieldString(block, "tone", "info");
    for (const optionSpec of CALLOUT_TONE_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = optionSpec.value;
        option.textContent = optionSpec.label;
        option.selected = currentTone === optionSpec.value;
        toneSelect.appendChild(option);
    }
    toneSelect.addEventListener("change", () => {
        setBlockDirectField(block, "tone", [{ kind: "bare", value: toneSelect.value }]);
        nom.onDirtyChange?.();
    });
    row.appendChild(toneSelect);

    const headingInput = documentObject.createElement("input");
    headingInput.type = "text";
    headingInput.className = "text-input";
    headingInput.placeholder = "Callout heading";
    headingInput.setAttribute("aria-label", "Callout heading");
    headingInput.value = getBlockFieldString(block, "heading", "");
    row.appendChild(headingInput);
    wrapper.appendChild(row);

    const bodyInput = documentObject.createElement("textarea");
    bodyInput.className = "text-area block-auto-textarea callout-body-area";
    bodyInput.rows = 1;
    bodyInput.placeholder = "Callout body (supports **bold**, *italic*, `code`, [[entityId]])";
    bodyInput.setAttribute("aria-label", "Callout body");
    bodyInput.value = getBlockFieldString(block, "body", "");
    wrapper.appendChild(bodyInput);

    let lastFocused = nom.focusHint?.field === "heading" ? headingInput : bodyInput;
    const updateHeading = (nextValue) => {
        if (nextValue.trim().length === 0) {
            removeBlockDirectField(block, "heading");
        } else {
            setBlockDirectField(block, "heading", [{ kind: "quoted", value: nextValue }]);
        }
        nom.onDirtyChange?.();
    };
    const updateBody = (nextValue) => {
        setBlockDirectField(block, "body", [{ kind: "quoted", value: nextValue }]);
        autoSizeTextarea(bodyInput);
        nom.onDirtyChange?.();
    };

    nom.registerInlineField?.(headingInput, updateHeading);
    nom.registerInlineField?.(bodyInput, updateBody);
    headingInput.addEventListener("focus", () => {
        lastFocused = headingInput;
    });
    headingInput.addEventListener("input", () => updateHeading(headingInput.value));
    bodyInput.addEventListener("focus", () => {
        lastFocused = bodyInput;
    });
    bodyInput.addEventListener("input", () => updateBody(bodyInput.value));
    attachInlineKeyHandlers(headingInput, false, nom);
    attachInlineKeyHandlers(bodyInput, true, nom);

    nom.onRegisterFormatHandler?.((formatKind) => nom.onApplyFormat?.(lastFocused, formatKind));
    nom.onRegisterFocusTarget?.(nom.focusHint?.field === "heading" ? headingInput : bodyInput);
    return wrapper;
}

/**
 * Builds the minimal resting Display view for a `callout` block.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Callout block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildCalloutBlockResting(documentObject, block, nom) {
    const readOnly = Boolean(nom.readOnly);
    const lookup = resolveLookup(nom);
    const renderOptions = { globalObject: nom.globalObject ?? null };
    const box = documentObject.createElement("div");
    box.className = readOnly
        ? "callout-resting-body"
        : "callout-resting-body inline-editable-surface";

    const headingText = getBlockFieldString(block, "heading", "");
    if (headingText.trim().length > 0) {
        const heading = documentObject.createElement("div");
        heading.className = "callout-heading";
        heading.appendChild(
            renderInlineFragment(
                documentObject,
                headingText,
                lookup,
                (targetId, blockPath) => nom.onNavigateEntity?.(targetId, blockPath),
                renderOptions
            )
        );
        if (!readOnly) {
            heading.addEventListener("click", (event) => {
                event.stopPropagation();
                nom.onStartEdit?.({ field: "heading" });
            });
        }
        box.appendChild(heading);
    }

    const bodyText = getBlockFieldString(block, "body", "");
    const body = documentObject.createElement("p");
    body.className = "callout-body";
    if (bodyText.trim().length === 0) {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "inline-placeholder";
        placeholder.textContent = readOnly ? "Empty callout" : "Click to write callout...";
        body.appendChild(placeholder);
    } else {
        body.appendChild(
            renderInlineFragment(
                documentObject,
                bodyText,
                lookup,
                (targetId, blockPath) => nom.onNavigateEntity?.(targetId, blockPath),
                renderOptions
            )
        );
    }
    box.appendChild(body);
    if (!readOnly) {
        bindInlineEditTrigger(
            box,
            () => nom.onStartEdit?.({ field: "body" }),
            nom.globalObject ?? null
        );
    }
    return box;
}

/**
 * Builds the inline editor for a `checklist` block (`item <bool> "<text>"`), preserving all
 * non-`item` fields and nested sub-blocks untouched.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable checklist block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildChecklistBlockEditor(documentObject, block, nom) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";
    const items = getBlockFieldsByName(block, "item");
    const tracker = { focusTarget: null, lastFocusedInput: null };

    for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
        wrapper.appendChild(
            buildChecklistEditorRow(documentObject, block, items[itemIndex], itemIndex, nom, tracker)
        );
    }

    const footerRow = documentObject.createElement("div");
    footerRow.className = "inline-group";
    const addButton = documentObject.createElement("button");
    addButton.type = "button";
    addButton.className = "btn btn-xs btn-subtle";
    addButton.textContent = "Add item";
    preventMouseDownFocusLoss(addButton);
    addButton.addEventListener("click", () => {
        block.children.push({
            arguments: [
                { kind: "bare", value: "false" },
                { kind: "quoted", value: "" },
            ],
            kind: "field",
            name: "item",
        });
        nom.onDirtyChange?.();
        nom.onRerender?.({ entryIndex: items.length, field: "text" });
    });
    footerRow.appendChild(addButton);
    wrapper.appendChild(footerRow);

    nom.onRegisterFormatHandler?.((formatKind) => {
        if (tracker.lastFocusedInput !== null) {
            nom.onApplyFormat?.(tracker.lastFocusedInput, formatKind);
        }
    });
    if (tracker.focusTarget !== null) {
        nom.onRegisterFocusTarget?.(tracker.focusTarget);
    }
    return wrapper;
}

/**
 * Builds one editable checklist item row bound directly to a `NomField` (`item <bool> "<text>"`).
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Enclosing checklist block AST.
 * @param {NomField} itemField Target `item` field member.
 * @param {number} itemIndex Zero-based item index among `item` fields.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {{ focusTarget: HTMLElement | null, lastFocusedInput: HTMLInputElement | null }} tracker Focus tracker.
 * @returns {HTMLDivElement}
 */
function buildChecklistEditorRow(documentObject, block, itemField, itemIndex, nom, tracker) {
    const itemBox = documentObject.createElement("div");
    itemBox.className = "field-stack-compact";
    const row = documentObject.createElement("div");
    row.className = "field-row";

    const checkbox = documentObject.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "checkbox-control";
    checkbox.checked = itemField.arguments?.[0]?.value === "true";
    checkbox.setAttribute("aria-label", "Toggle checklist item");
    checkbox.addEventListener("change", () => {
        ensureChecklistFieldArgs(itemField);
        itemField.arguments[0] = { kind: "bare", value: checkbox.checked ? "true" : "false" };
        nom.onDirtyChange?.();
    });
    row.appendChild(checkbox);

    const textInput = documentObject.createElement("input");
    textInput.type = "text";
    textInput.className = "text-input";
    textInput.placeholder = "Checklist item (supports **bold** and [[entityId]])";
    textInput.setAttribute("aria-label", "Checklist item text");
    textInput.value = itemField.arguments?.[1]?.value ?? "";
    row.appendChild(textInput);

    const removeButton = buildRowRemoveButton(documentObject, "Remove checklist item", () => {
        const memberIndex = block.children.indexOf(/** @type {NomBlockMember} */ (itemField));
        if (memberIndex !== -1) {
            block.children.splice(memberIndex, 1);
            nom.onDirtyChange?.();
            nom.onRerender?.(null);
        }
    });
    row.appendChild(removeButton);
    itemBox.appendChild(row);

    const updateText = (nextValue) => {
        ensureChecklistFieldArgs(itemField);
        itemField.arguments[1] = { kind: "quoted", value: nextValue };
        nom.onDirtyChange?.();
    };
    nom.registerInlineField?.(textInput, updateText);
    textInput.addEventListener("focus", () => {
        tracker.lastFocusedInput = textInput;
    });
    textInput.addEventListener("input", () => updateText(textInput.value));
    attachInlineKeyHandlers(textInput, false, nom);
    textInput.addEventListener("keydown", (event) => {
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Enter" && event.shiftKey) {
            event.preventDefault();
            const memberIndex = block.children.indexOf(/** @type {NomBlockMember} */ (itemField));
            const insertAt = memberIndex === -1 ? block.children.length : memberIndex + 1;
            block.children.splice(insertAt, 0, {
                arguments: [
                    { kind: "bare", value: "false" },
                    { kind: "quoted", value: "" },
                ],
                kind: "field",
                name: "item",
            });
            nom.onDirtyChange?.();
            nom.onRerender?.({ entryIndex: itemIndex + 1, field: "text" });
        }
    });

    if (tracker.focusTarget === null || nom.focusHint?.entryIndex === itemIndex) {
        tracker.focusTarget = textInput;
        tracker.lastFocusedInput = textInput;
    }
    return itemBox;
}

/**
 * Builds the minimal resting `checklist` view with live checkboxes in Display and Edit modes.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Checklist block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildChecklistBlockResting(documentObject, block, nom) {
    const readOnly = Boolean(nom.readOnly);
    const lookup = resolveLookup(nom);
    const renderOptions = { globalObject: nom.globalObject ?? null };
    const container = documentObject.createElement("div");
    container.className = "checklist-container";

    const items = getBlockFieldsByName(block, "item");
    if (items.length === 0) {
        const empty = documentObject.createElement("span");
        empty.className = "inline-placeholder";
        empty.textContent = readOnly
            ? "No checklist items"
            : "No checklist items yet. Click to add...";
        container.appendChild(empty);
        return container;
    }

    const list = documentObject.createElement("ul");
    list.className = "checklist-list";
    for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
        list.appendChild(
            buildRestingChecklistRow(
                documentObject,
                block,
                items[itemIndex],
                itemIndex,
                readOnly,
                lookup,
                renderOptions,
                nom
            )
        );
    }
    container.appendChild(list);
    return container;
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
    const lookup = resolveLookup(nom);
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
    link.addEventListener("click", (event) => {
        event.stopPropagation();
        if (!hasSelectedText(documentObject, nom.globalObject ?? null)) {
            nom.onNavigateEntity?.(templateId, null);
        }
    });
    bar.appendChild(link);
    return bar;
}

/**
 * Builds the inline editor for a `heading` block (`level`, `text`, `numbered`, `continuous`).
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable heading block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildHeadingBlockEditor(documentObject, block, nom) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";
    wrapper.appendChild(buildHeadingControlsRow(documentObject, block, nom));

    const textInput = documentObject.createElement("input");
    textInput.type = "text";
    textInput.className = "text-input heading-text-input";
    textInput.placeholder = "Heading text (supports **bold**, *italic*, `code`, [[entityId]])";
    textInput.setAttribute("aria-label", "Heading text");
    textInput.value = getBlockFieldString(block, "text", "");

    const updateText = (nextValue) => {
        setBlockDirectField(block, "text", [{ kind: "quoted", value: nextValue }]);
        nom.onDirtyChange?.();
    };
    nom.registerInlineField?.(textInput, updateText);
    textInput.addEventListener("input", () => updateText(textInput.value));
    attachInlineKeyHandlers(textInput, false, nom);
    wrapper.appendChild(textInput);

    nom.onRegisterFormatHandler?.((formatKind) => nom.onApplyFormat?.(textInput, formatKind));
    nom.onRegisterFocusTarget?.(textInput);
    return wrapper;
}

/**
 * Builds the `H1` to `H6` level select and `Numbered` / `Continuous` toggles for a `heading` editor.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable heading block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildHeadingControlsRow(documentObject, block, nom) {
    const controlsRow = documentObject.createElement("div");
    controlsRow.className = "heading-controls-row";

    const levelSelect = documentObject.createElement("select");
    levelSelect.className = "select-input heading-level-select";
    levelSelect.setAttribute("aria-label", "Heading level");
    const initialLevel = clampHeadingLevel(getBlockFieldInt(block, "level", 2));
    for (const optionSpec of HEADING_LEVEL_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = optionSpec.value;
        option.textContent = optionSpec.label;
        option.selected = String(initialLevel) === optionSpec.value;
        levelSelect.appendChild(option);
    }
    levelSelect.value = String(initialLevel);
    controlsRow.appendChild(levelSelect);

    const numberedControl = buildHeadingCheckbox(documentObject, {
        ariaLabel: "Numbered heading",
        checked: getBlockFieldBool(block, "numbered", false),
        labelText: "Numbered",
        onChange: (checked) => {
            setBlockDirectField(block, "numbered", [{ kind: "bare", value: checked ? "true" : "false" }]);
            syncControlStates();
            nom.onDirtyChange?.();
        },
        title: HEADING_NUMBERING_NOTE,
    });
    controlsRow.appendChild(numberedControl.label);

    const continuousControl = buildHeadingCheckbox(documentObject, {
        ariaLabel: "Continuous numbering",
        checked: getBlockFieldBool(block, "continuous", true),
        labelText: "Continuous",
        onChange: (checked) => {
            setBlockDirectField(block, "continuous", [{ kind: "bare", value: checked ? "true" : "false" }]);
            nom.onDirtyChange?.();
        },
        title: "Continue numbering from previous headings, or uncheck to restart at 1.",
    });
    controlsRow.appendChild(continuousControl.label);

    const numberingNote = documentObject.createElement("span");
    numberingNote.className = "muted-note heading-numbering-note";
    numberingNote.textContent = HEADING_NUMBERING_NOTE;
    controlsRow.appendChild(numberingNote);

    const syncControlStates = () => {
        const currentLevel = clampHeadingLevel(getBlockFieldInt(block, "level", 2));
        const supportsNumbering = currentLevel <= MAX_NUMBERED_HEADING_LEVEL;
        const isNumbered = getBlockFieldBool(block, "numbered", false);
        numberedControl.checkbox.disabled = !supportsNumbering;
        numberedControl.label.classList.toggle("heading-toggle-label-disabled", !supportsNumbering);
        continuousControl.checkbox.disabled = !(supportsNumbering && isNumbered);
        continuousControl.label.classList.toggle(
            "heading-toggle-label-disabled",
            !(supportsNumbering && isNumbered)
        );
        numberingNote.hidden = supportsNumbering;
    };

    levelSelect.addEventListener("change", () => {
        const parsed = Number.parseInt(levelSelect.value, 10);
        if (Number.isSafeInteger(parsed) && parsed >= MIN_HEADING_LEVEL && parsed <= MAX_HEADING_LEVEL) {
            setBlockDirectField(block, "level", [{ kind: "bare", value: String(parsed) }]);
            syncControlStates();
            nom.onDirtyChange?.();
        }
    });

    syncControlStates();
    return controlsRow;
}

/**
 * Builds one checkbox control for the `heading` block editor.
 * @param {Document} documentObject DOM document factory.
 * @param {{ ariaLabel: string, checked: boolean, labelText: string, onChange: (checked: boolean) => void, title: string }} spec Toggle configuration.
 * @returns {{ checkbox: HTMLInputElement, label: HTMLLabelElement }}
 */
function buildHeadingCheckbox(documentObject, spec) {
    const label = documentObject.createElement("label");
    label.className = "heading-toggle-label";
    label.title = spec.title;

    const checkbox = documentObject.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "checkbox-control";
    checkbox.checked = spec.checked;
    checkbox.setAttribute("aria-label", spec.ariaLabel);
    checkbox.addEventListener("change", () => spec.onChange(checkbox.checked));
    label.appendChild(checkbox);

    const caption = documentObject.createElement("span");
    caption.textContent = spec.labelText;
    label.appendChild(caption);
    return { checkbox, label };
}

/**
 * Builds the minimal resting `<h1..h6>` heading element with optional H1-H3 decimal numbering.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Heading block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLHeadingElement}
 */
function buildHeadingBlockResting(documentObject, block, nom) {
    const readOnly = Boolean(nom.readOnly);
    const level = clampHeadingLevel(getBlockFieldInt(block, "level", 2));
    const heading = /** @type {HTMLHeadingElement} */ (documentObject.createElement(`h${level}`));
    heading.className = "heading-block-title";

    if (typeof nom.headingNumberLabel === "string" && nom.headingNumberLabel.length > 0) {
        const numberSpan = documentObject.createElement("span");
        numberSpan.className = "heading-block-number";
        numberSpan.textContent = nom.headingNumberLabel;
        heading.appendChild(numberSpan);
    }

    const headingText = getBlockFieldString(block, "text", "");
    if (headingText.trim().length === 0) {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "inline-placeholder";
        placeholder.textContent = "Untitled heading";
        heading.appendChild(placeholder);
    } else {
        heading.appendChild(
            renderInlineFragment(
                documentObject,
                headingText,
                resolveLookup(nom),
                (targetId, blockPath) => nom.onNavigateEntity?.(targetId, blockPath),
                { globalObject: nom.globalObject ?? null }
            )
        );
    }

    if (!readOnly) {
        bindInlineEditTrigger(heading, () => nom.onStartEdit?.(null), nom.globalObject ?? null);
    }
    return heading;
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
 * Builds the inline editor for a `properties` block (`any_field <key> "<value>"`).
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable properties block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildPropertiesBlockEditor(documentObject, block, nom) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";
    const entries = getBlockDirectFields(block);
    const tracker = { focusTarget: null, lastFocusedValueInput: null };

    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
        wrapper.appendChild(
            buildPropertyEditorRow(documentObject, block, entries[entryIndex], entryIndex, nom, tracker)
        );
    }

    const footerRow = documentObject.createElement("div");
    footerRow.className = "inline-group";
    const addButton = documentObject.createElement("button");
    addButton.type = "button";
    addButton.className = "btn btn-xs btn-subtle";
    addButton.textContent = "Add property";
    preventMouseDownFocusLoss(addButton);
    addButton.addEventListener("click", () => {
        block.children.push({
            arguments: [{ kind: "quoted", value: "" }],
            kind: "field",
            name: "",
        });
        nom.onDirtyChange?.();
        nom.onRerender?.({ entryIndex: entries.length, field: "key" });
    });
    footerRow.appendChild(addButton);
    wrapper.appendChild(footerRow);

    nom.onRegisterFormatHandler?.((formatKind) => {
        if (tracker.lastFocusedValueInput !== null) {
            nom.onApplyFormat?.(tracker.lastFocusedValueInput, formatKind);
        }
    });
    if (tracker.focusTarget !== null) {
        nom.onRegisterFocusTarget?.(tracker.focusTarget);
    }
    return wrapper;
}

/**
 * Builds one editable `<key> "<value>"` property row inside a `properties` block editor.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Enclosing properties block AST.
 * @param {NomField} entryField Direct field statement.
 * @param {number} entryIndex Zero-based property index.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {{ focusTarget: HTMLElement | null, lastFocusedValueInput: HTMLInputElement | null }} tracker Focus tracker.
 * @returns {HTMLDivElement}
 */
function buildPropertyEditorRow(documentObject, block, entryField, entryIndex, nom, tracker) {
    const entryContainer = documentObject.createElement("div");
    entryContainer.className = "field-stack-compact";
    const row = documentObject.createElement("div");
    row.className = "field-row";

    const keyInput = documentObject.createElement("input");
    keyInput.type = "text";
    keyInput.className = "text-input prop-key-input";
    keyInput.placeholder = "property_key";
    keyInput.title = "Lowercase letters, digits, hyphens, or underscores";
    keyInput.setAttribute("aria-label", "Property key");
    keyInput.value = entryField.name ?? "";
    keyInput.classList.toggle("input-invalid", !isValidDirectiveName(keyInput.value.trim()));
    keyInput.addEventListener("input", () => {
        entryField.name = keyInput.value.trim();
        keyInput.classList.toggle("input-invalid", !isValidDirectiveName(entryField.name));
        nom.onDirtyChange?.();
    });
    attachInlineKeyHandlers(keyInput, false, nom);
    row.appendChild(keyInput);

    const valueInput = documentObject.createElement("input");
    valueInput.type = "text";
    valueInput.className = "text-input";
    valueInput.placeholder = "Value (supports **bold** and [[entityId]])";
    valueInput.setAttribute("aria-label", "Property value");
    valueInput.value = entryField.arguments?.[0]?.value ?? "";
    row.appendChild(valueInput);

    const removeButton = buildRowRemoveButton(documentObject, "Remove property", () => {
        const memberIndex = block.children.indexOf(/** @type {NomBlockMember} */ (entryField));
        if (memberIndex !== -1) {
            block.children.splice(memberIndex, 1);
            nom.onDirtyChange?.();
            nom.onRerender?.(null);
        }
    });
    row.appendChild(removeButton);
    entryContainer.appendChild(row);

    const updateValue = (nextValue) => {
        entryField.arguments = [{ kind: "quoted", value: nextValue }];
        nom.onDirtyChange?.();
    };
    nom.registerInlineField?.(valueInput, updateValue);
    valueInput.addEventListener("focus", () => {
        tracker.lastFocusedValueInput = valueInput;
    });
    valueInput.addEventListener("input", () => updateValue(valueInput.value));
    attachInlineKeyHandlers(valueInput, false, nom);

    if (tracker.focusTarget === null) {
        tracker.focusTarget = valueInput;
    }
    if (tracker.lastFocusedValueInput === null) {
        tracker.lastFocusedValueInput = valueInput;
    }
    if (nom.focusHint?.entryIndex === entryIndex) {
        tracker.focusTarget = nom.focusHint?.field === "key" ? keyInput : valueInput;
        tracker.lastFocusedValueInput = valueInput;
    }
    return entryContainer;
}

/**
 * Builds the minimal resting `properties` definition list view.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Properties block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildPropertiesBlockResting(documentObject, block, nom) {
    const readOnly = Boolean(nom.readOnly);
    const lookup = resolveLookup(nom);
    const renderOptions = { globalObject: nom.globalObject ?? null };
    const container = documentObject.createElement("div");
    container.className = "properties-container";

    const entries = getBlockDirectFields(block);
    if (entries.length === 0) {
        const empty = documentObject.createElement("span");
        empty.className = "inline-placeholder";
        empty.textContent = readOnly ? "No properties" : "No properties yet. Click to add...";
        container.appendChild(empty);
        return container;
    }

    const grid = documentObject.createElement("dl");
    grid.className = "properties-grid";
    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
        const entry = entries[entryIndex];
        const keyNode = documentObject.createElement("dt");
        keyNode.textContent = entry.name;
        if (!readOnly) {
            keyNode.className = "inline-editable-cell";
            keyNode.addEventListener("click", (event) => {
                event.stopPropagation();
                nom.onStartEdit?.({ entryIndex, field: "key" });
            });
        }

        const valueNode = documentObject.createElement("dd");
        const rawValue = entry.arguments?.[0]?.value ?? "";
        if (rawValue.trim().length === 0) {
            const placeholder = documentObject.createElement("span");
            placeholder.className = "inline-placeholder";
            placeholder.textContent = "Empty";
            valueNode.appendChild(placeholder);
        } else {
            valueNode.appendChild(
                renderInlineFragment(
                    documentObject,
                    rawValue,
                    lookup,
                    (targetId, blockPath) => nom.onNavigateEntity?.(targetId, blockPath),
                    renderOptions
                )
            );
        }
        if (!readOnly) {
            valueNode.className = "inline-editable-cell";
            valueNode.addEventListener("click", (event) => {
                event.stopPropagation();
                nom.onStartEdit?.({ entryIndex, field: "value" });
            });
        }
        grid.appendChild(keyNode);
        grid.appendChild(valueNode);
    }
    container.appendChild(grid);
    return container;
}

/**
 * Builds one resting checklist `<li>` with a live checkbox that immediately persists toggles.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Enclosing checklist block AST.
 * @param {NomField} itemField Target `item` field member.
 * @param {number} itemIndex Zero-based item index.
 * @param {boolean} readOnly Whether Display mode is active.
 * @param {Map<string, EntitySummary>} lookup Indexed entity lookup map.
 * @param {{ globalObject: StratomiconGlobalObject | null }} renderOptions Inline render options.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLLIElement}
 */
function buildRestingChecklistRow(
    documentObject,
    block,
    itemField,
    itemIndex,
    readOnly,
    lookup,
    renderOptions,
    nom
) {
    const isDone = itemField.arguments?.[0]?.value === "true";
    const itemText = itemField.arguments?.[1]?.value ?? "";
    const listItem = documentObject.createElement("li");
    listItem.className = isDone ? "checklist-row checklist-row-done" : "checklist-row";

    const checkbox = documentObject.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "checkbox-control";
    checkbox.checked = isDone;
    checkbox.setAttribute("aria-label", "Toggle checklist item");
    checkbox.addEventListener("click", (event) => event.stopPropagation());
    checkbox.addEventListener("change", () => {
        const clonedBlock = cloneNomAst(block);
        const clonedItems = getBlockFieldsByName(clonedBlock, "item");
        const targetItem = clonedItems[itemIndex];
        if (!targetItem) {
            return;
        }
        ensureChecklistFieldArgs(targetItem);
        const nextDone = !isDone;
        checkbox.checked = nextDone;
        targetItem.arguments[0] = { kind: "bare", value: nextDone ? "true" : "false" };
        nom.onMutateBlock?.(clonedBlock);
    });
    listItem.appendChild(checkbox);

    const labelSpan = documentObject.createElement("span");
    labelSpan.className = readOnly ? "checklist-text" : "checklist-text inline-editable-surface";
    if (itemText.trim().length === 0) {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "inline-placeholder";
        placeholder.textContent = "Empty item";
        labelSpan.appendChild(placeholder);
    } else {
        labelSpan.appendChild(
            renderInlineFragment(
                documentObject,
                itemText,
                lookup,
                (targetId, blockPath) => nom.onNavigateEntity?.(targetId, blockPath),
                renderOptions
            )
        );
    }
    if (!readOnly) {
        bindInlineEditTrigger(
            labelSpan,
            () => nom.onStartEdit?.({ entryIndex: itemIndex, field: "text" }),
            nom.globalObject ?? null
        );
    }
    listItem.appendChild(labelSpan);
    return listItem;
}

/**
 * Builds a compact row removal button that preserves inline focus on mousedown.
 * @param {Document} documentObject DOM document factory.
 * @param {string} ariaLabel Accessible label.
 * @param {() => void} onRemove Click handler.
 * @returns {HTMLButtonElement}
 */
function buildRowRemoveButton(documentObject, ariaLabel, onRemove) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs btn-ghost btn-ghost-danger";
    button.setAttribute("aria-label", ariaLabel);
    button.textContent = "Remove";
    preventMouseDownFocusLoss(button);
    button.addEventListener("click", onRemove);
    return button;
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
    const targetBadge = documentObject.createElement("span");
    targetBadge.className = "pill pill-template";
    targetBadge.textContent = `Target: ${targetEntity}`;
    topRow.appendChild(targetBadge);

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
 * Builds the inline editor for a `text` block (`body`).
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable text block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildTextBlockEditor(documentObject, block, nom) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";

    const textarea = documentObject.createElement("textarea");
    textarea.className = "text-area block-auto-textarea block-text-area";
    textarea.rows = 1;
    textarea.placeholder = "Write paragraph text (**bold**, *italic*, `code`, [[entityId]])";
    textarea.setAttribute("aria-label", "Text block body");
    textarea.value = getBlockFieldString(block, "body", "");

    const updateBody = (nextValue) => {
        setBlockDirectField(block, "body", [{ kind: "quoted", value: nextValue }]);
        autoSizeTextarea(textarea);
        nom.onDirtyChange?.();
    };
    nom.registerInlineField?.(textarea, updateBody);
    textarea.addEventListener("input", () => updateBody(textarea.value));
    attachInlineKeyHandlers(textarea, true, nom);
    wrapper.appendChild(textarea);

    nom.onRegisterFormatHandler?.((formatKind) => nom.onApplyFormat?.(textarea, formatKind));
    nom.onRegisterFocusTarget?.(textarea);
    return wrapper;
}

/**
 * Builds the minimal resting `text` paragraph surface.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Text block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildTextBlockResting(documentObject, block, nom) {
    const readOnly = Boolean(nom.readOnly);
    const surface = documentObject.createElement("div");
    surface.className = readOnly ? "block-text-body" : "block-text-body inline-editable-surface";

    const bodyText = getBlockFieldString(block, "body", "");
    if (bodyText.trim().length === 0) {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "inline-placeholder";
        placeholder.textContent = readOnly ? "Empty text block" : "Click to write...";
        surface.appendChild(placeholder);
    } else {
        surface.appendChild(
            renderInlineFragment(
                documentObject,
                bodyText,
                resolveLookup(nom),
                (targetId, blockPath) => nom.onNavigateEntity?.(targetId, blockPath),
                { globalObject: nom.globalObject ?? null }
            )
        );
    }
    if (!readOnly) {
        bindInlineEditTrigger(surface, () => nom.onStartEdit?.(null), nom.globalObject ?? null);
    }
    return surface;
}

/**
 * Clamps a heading level into `[MIN_HEADING_LEVEL, MAX_HEADING_LEVEL]`.
 * @param {number} rawLevel Candidate integer level.
 * @returns {number}
 */
function clampHeadingLevel(rawLevel) {
    if (!Number.isSafeInteger(rawLevel)) {
        return 2;
    }
    return Math.max(MIN_HEADING_LEVEL, Math.min(MAX_HEADING_LEVEL, rawLevel));
}

/**
 * Ensures a `checklist` `item` field always carries `[boolToken, stringToken]`.
 * @param {NomField} itemField Target `item` field node.
 */
function ensureChecklistFieldArgs(itemField) {
    if (!Array.isArray(itemField.arguments)) {
        itemField.arguments = [];
    }
    if (!itemField.arguments[0]) {
        itemField.arguments[0] = { kind: "bare", value: "false" };
    }
    if (!itemField.arguments[1]) {
        itemField.arguments[1] = { kind: "quoted", value: "" };
    }
}

/**
 * Mounts the entity tags strip directly into `.doc-display-header` above the header divider
 * when `nom.headerMetaContainer` is provided, falling back to `fallbackFragment` for standalone mounts.
 * @param {Document} documentObject DOM document factory.
 * @param {NomEntity} entity Active root entity AST.
 * @param {NomHandlerViewContext} nom Entity view context.
 * @param {DocumentFragment} fallbackFragment Host fragment used when no header slot is supplied.
 */
function mountHeaderTagsSlot(documentObject, entity, nom, fallbackFragment) {
    const tagsSection = buildInlineTagsSection(documentObject, entity, nom);
    const headerMetaSlot = nom.headerMetaContainer ?? null;
    if (headerMetaSlot) {
        headerMetaSlot.hidden = tagsSection.hidden;
        headerMetaSlot.replaceChildren(tagsSection);
        return;
    }
    fallbackFragment.appendChild(tagsSection);
}

/**
 * Mounts every Top-Level Block sequentially via `nom.mountBlock`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} blocksHost Stack host container.
 * @param {Array<NomBlock>} blocks Ordered Top-Level Blocks.
 * @param {NomHandlerViewContext} nom Entity view context.
 */
function mountEntityBlockSlots(documentObject, blocksHost, blocks, nom) {
    if (blocks.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note empty-blocks-hint";
        empty.textContent = nom.readOnly
            ? "This document has no building blocks yet."
            : "This document has no building blocks yet. Add a block below to start writing.";
        blocksHost.appendChild(empty);
        return;
    }
    for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
        const slot = documentObject.createElement("div");
        slot.className = "block-mount-slot";
        blocksHost.appendChild(slot);
        void nom.mountBlock?.(slot, blocks[blockIndex], blockIndex);
    }
}

/**
 * Resolves an `EntitySummary` lookup map from `nom.entityLookup` or `nom.entities`.
 * @param {NomHandlerViewContext} nom Active view context.
 * @returns {Map<string, EntitySummary>}
 */
function resolveLookup(nom) {
    if (nom.entityLookup instanceof Map) {
        return nom.entityLookup;
    }
    /** @type {Map<string, EntitySummary>} */
    const lookup = new Map();
    for (const summary of nom.entities ?? []) {
        if (summary?.id) {
            lookup.set(summary.id, summary);
        }
    }
    return lookup;
}

// Auto-register when loaded directly in a browser environment.
if (typeof globalThis.customElements?.define === "function" && typeof globalThis.HTMLElement === "function") {
    registerCoreNomComponents(globalThis);
}
