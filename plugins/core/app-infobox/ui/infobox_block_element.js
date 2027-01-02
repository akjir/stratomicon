// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Custom Web Component `<stratomicon-infobox-block>` rendering `app-infobox::infobox` blocks as
 * Canonical Framed Block Cards in resting Display/Edit mode (Archetype 5) with keyed host-mediated
 * embedded child blocks (`nom.mountChildBlock`), Archetype 6 disabled-plugin degradation, ephemeral
 * Display section collapsing, Markdown copy, `trimMemory()`, and Archetype 3 inline editing.
 */

import {
    SLOW_EMBEDDED_MOUNT_WARN_MS,
    appendInlineText,
    buildDisabledEmbeddedNotice,
    classifyInfoboxError,
    logInfoboxTrace,
    logInfoboxWarning,
    measureInfoboxDurationMs,
    mountInfoboxEditorView,
    nowInfoboxPerformanceMs,
} from "./infobox_editor_view.js";
import { serializeInfoboxMarkdown } from "./infobox_markdown.js";
import {
    formatAutoLabel,
    parseInfoboxBlock,
    serializeInfoboxBlock,
} from "./infobox_model.js";

export const INFOBOX_BLOCK_TAG_NAME = "stratomicon-infobox-block";

/** @type {Set<InfoboxBlockController>} */
const ACTIVE_INFOBOX_CONTROLLERS = new Set();

/** @type {WeakMap<HTMLElement, InfoboxBlockController>} */
const HOST_CONTROLLERS = new WeakMap();

/**
 * @typedef {import("./infobox_model.js").InfoboxModel} InfoboxModel
 * @typedef {import("./infobox_model.js").InfoboxRowItem} InfoboxRowItem
 * @typedef {import("./infobox_model.js").InfoboxSectionItem} InfoboxSectionItem
 * @typedef {import("./infobox_model.js").InfoboxSlotItem} InfoboxSlotItem
 */

/**
 * Lifecycle controller bound to one `<stratomicon-infobox-block>` host element.
 */
class InfoboxBlockController {
    /** @type {string | null} */
    #collapsedBlockId = null;
    /** @type {Set<string>} */
    #collapsedSections = new Set();
    /** @type {NomPluginContext | null} */
    #context = null;
    /** @type {string | null} */
    #editingBlockId = null;
    /** @type {ReturnType<typeof mountInfoboxEditorView> | null} */
    #editorHandle = null;
    /** @type {boolean} */
    #expandedFreshBlock = false;
    /** @type {HTMLElement} */
    #host;
    /** @type {boolean} */
    #initializedSectionCollapse = false;
    /** @type {NomBlock | null} */
    #latestBlock = null;
    /** @type {ReturnType<typeof createElementScope> | null} */
    #lifecycleScope = null;
    /** @type {NomBlock | null} */
    #mountedEditBlock = null;
    /** @type {Map<string, MountedEmbeddedChildBlockHandle>} */
    #restingChildHandles = new Map();
    /** @type {number} */
    #restingGeneration = 0;
    /** @type {ReturnType<typeof createElementScope> | null} */
    #restingScope = null;
    /** @type {string | null} */
    #restingSignature = null;

    /**
     * @param {HTMLElement} host Custom element host node.
     */
    constructor(host) {
        this.#host = host;
    }

    /**
     * Disposes all active editors, mounted embedded child handles, and listener scopes.
     */
    dispose() {
        ACTIVE_INFOBOX_CONTROLLERS.delete(this);
        this.#disposeEditor();
        this.#disposeResting();
        if (this.#lifecycleScope !== null) {
            const scope = this.#lifecycleScope;
            this.#lifecycleScope = null;
            scope.dispose();
        }
        this.#context = null;
        this.#latestBlock = null;
        this.#collapsedBlockId = null;
        this.#collapsedSections.clear();
        this.#initializedSectionCollapse = false;
    }

    /**
     * Receives the initial frozen `NomPluginContext` from `shell.nomViews`.
     * @param {NomPluginContext} context Frozen plugin + `.nom` context.
     */
    setPluginContext(context) {
        if (this.#lifecycleScope !== null) {
            const previousScope = this.#lifecycleScope;
            this.#lifecycleScope = null;
            previousScope.dispose();
        }
        if (!context || context.signal?.aborted) {
            this.dispose();
            return;
        }
        this.#context = context;
        ACTIVE_INFOBOX_CONTROLLERS.add(this);
        const scope = createElementScope(context.ui, context.signal ?? null);
        this.#lifecycleScope = scope;
        scope.add(() => {
            if (this.#lifecycleScope === scope) {
                this.dispose();
            }
        });
        this.#renderFromContext(context.nom ?? null);
    }

    /**
     * Forwards memory-trim pressure to all mounted embedded child block handles.
     */
    trimMemory() {
        this.#editorHandle?.trimMemory();
        for (const [childKey, handle] of this.#restingChildHandles.entries()) {
            try {
                handle.trimMemory();
            } catch (error) {
                logInfoboxWarning(
                    this.#context?.log,
                    "embedded_child_trim_failed",
                    { childKey, reason: classifyInfoboxError(error) },
                    "Embedded infobox child memory trim failed"
                );
            }
        }
    }

    /**
     * Handles incremental `.nom` context updates (such as theme or Display <-> Edit toggles)
     * without tearing down active editors or thrashing embedded child handles unnecessarily.
     * @param {NomHandlerViewContext} nextNomContext Updated block AST and view flags.
     */
    updateNomContext(nextNomContext) {
        if (this.#context === null) {
            return;
        }
        const previousNom = this.#context.nom;
        this.#context = Object.freeze({
            ...this.#context,
            nom: Object.freeze({ ...nextNomContext }),
        });
        const nextNom = this.#context.nom;
        if (
            this.#editorHandle !== null &&
            nextNom.isEditing &&
            !nextNom.readOnly &&
            nextNom.block?.id === this.#editingBlockId &&
            nextNom.block === this.#mountedEditBlock
        ) {
            if (typeof nextNom.theme === "string" && nextNom.theme !== previousNom?.theme) {
                this.#editorHandle.updateTheme(nextNom.theme);
            }
            return;
        }
        if (
            this.#editorHandle === null &&
            !previousNom?.isEditing &&
            !nextNom.isEditing &&
            previousNom?.block === nextNom.block &&
            (previousNom?.vaultEpoch ?? null) === (nextNom.vaultEpoch ?? null) &&
            this.#restingSignature !== null
        ) {
            for (const handle of this.#restingChildHandles.values()) {
                handle.update({
                    readOnly: Boolean(nextNom.readOnly),
                    theme: typeof nextNom.theme === "string" ? nextNom.theme : undefined,
                });
            }
            return;
        }
        this.#renderFromContext(nextNom);
    }

    #disposeEditor() {
        if (this.#editorHandle !== null) {
            this.#editorHandle.dispose();
            this.#editorHandle = null;
        }
        this.#editingBlockId = null;
        this.#expandedFreshBlock = false;
        this.#mountedEditBlock = null;
    }

    #disposeResting() {
        this.#restingGeneration += 1;
        this.#restingSignature = null;
        for (const [childKey, handle] of this.#restingChildHandles.entries()) {
            try {
                handle.dispose();
            } catch (error) {
                logInfoboxWarning(
                    this.#context?.log,
                    "embedded_child_dispose_failed",
                    { childKey, reason: classifyInfoboxError(error) },
                    "Embedded infobox child disposal failed"
                );
            }
        }
        this.#restingChildHandles.clear();
        if (this.#restingScope !== null) {
            const scope = this.#restingScope;
            this.#restingScope = null;
            scope.dispose();
        }
    }

    /**
     * @param {Readonly<NomHandlerViewContext> | null} nom
     */
    #renderFromContext(nom) {
        if (!nom || !nom.block) {
            this.#disposeEditor();
            this.#disposeResting();
            this.#host.replaceChildren();
            return;
        }
        const documentObject = this.#host.ownerDocument ?? globalThis.document;
        const block = nom.block;
        this.#latestBlock = block;

        if (nom.isEditing && !nom.readOnly) {
            this.#disposeResting();
            nom.onRegisterCardChrome?.("default");
            nom.onRegisterCommitMode?.("ctrl-enter");

            if (this.#editorHandle !== null && this.#editingBlockId === block.id) {
                if (block !== this.#mountedEditBlock) {
                    this.#mountedEditBlock = block;
                    this.#latestBlock = block;
                    this.#editorHandle.syncExternalModel(parseInfoboxBlock(block), nom);
                }
                return;
            }

            this.#disposeEditor();
            const isFreshEmpty =
                (block.modified === null || block.modified === undefined) &&
                (!Array.isArray(block.children) || block.children.length === 0);
            const initialModel = parseInfoboxBlock(block, { expandFreshDefault: true });
            this.#editingBlockId = block.id;
            this.#mountedEditBlock = block;

            if (isFreshEmpty && !this.#expandedFreshBlock) {
                this.#expandedFreshBlock = true;
                const seededBlock = serializeInfoboxBlock(block, initialModel);
                this.#latestBlock = seededBlock;
                this.#mountedEditBlock = seededBlock;
                nom.onInputBlock?.(seededBlock);
            }

            this.#editorHandle = mountInfoboxEditorView(this.#host, {
                documentObject,
                initialModel,
                log: this.#context?.log ?? null,
                nom,
                onModelChange: (nextModel) => {
                    const baseBlock = this.#latestBlock ?? block;
                    const serialized = serializeInfoboxBlock(baseBlock, nextModel);
                    this.#latestBlock = serialized;
                    this.#mountedEditBlock = serialized;
                    (this.#context?.nom ?? nom).onInputBlock?.(serialized);
                },
                ui: this.#context?.ui ?? null,
            });
            return;
        }

        this.#disposeEditor();
        nom.onRegisterCardChrome?.("framed");
        this.#renderRestingCard(documentObject, nom, block);
    }

    /**
     * @param {Document} documentObject
     * @param {Readonly<NomHandlerViewContext>} nom
     * @param {NomBlock} block
     */
    #renderRestingCard(documentObject, nom, block) {
        this.#disposeResting();
        const generation = this.#restingGeneration;
        const restingScope = createElementScope(
            this.#context?.ui,
            this.#lifecycleScope?.signal ?? null
        );
        this.#restingScope = restingScope;

        const model = parseInfoboxBlock(block);
        this.#restingSignature = `${block.id}:${block.modified ?? ""}`;

        if (this.#collapsedBlockId !== block.id) {
            this.#collapsedBlockId = block.id;
            this.#collapsedSections.clear();
            this.#initializedSectionCollapse = false;
        }
        /** @type {Set<string>} */
        const activeSectionIds = new Set();
        for (const item of model.items) {
            if (item.kind === "section") {
                activeSectionIds.add(item.id);
                if (!this.#initializedSectionCollapse && item.collapsed) {
                    this.#collapsedSections.add(item.id);
                }
            }
        }
        this.#initializedSectionCollapse = true;
        for (const trackedSectionId of [...this.#collapsedSections]) {
            if (!activeSectionIds.has(trackedSectionId)) {
                this.#collapsedSections.delete(trackedSectionId);
            }
        }

        /** @type {Array<InfoboxSlotItem>} */
        const bannerSlots = [];
        /** @type {Array<InfoboxSlotItem>} */
        const heroSlots = [];
        /** @type {Array<InfoboxRowItem | InfoboxSectionItem | InfoboxSlotItem>} */
        const bodyItems = [];

        for (const item of model.items) {
            if (item.kind === "slot") {
                if (item.placement === "banner") {
                    bannerSlots.push(item);
                } else if (item.placement === "hero") {
                    heroSlots.push(item);
                } else {
                    bodyItems.push(item);
                }
            } else {
                bodyItems.push(item);
            }
        }

        const hasHero = heroSlots.length > 0;
        const effectiveLayout = hasHero ? model.header.layout : "full";

        const container = documentObject.createElement("div");
        container.className = "app-infobox-resting";
        container.setAttribute("data-layout", effectiveLayout);
        container.setAttribute("data-accent", model.header.accent);

        if (bannerSlots.length > 0) {
            const bannerHost = documentObject.createElement("div");
            bannerHost.className = "app-infobox-banner-slots";
            for (const slot of bannerSlots) {
                bannerHost.appendChild(
                    this.#buildRestingSlotElement(documentObject, nom, block, slot, generation)
                );
            }
            container.appendChild(bannerHost);
        }

        const hasHeaderText =
            model.header.title.trim().length > 0 ||
            model.header.subtitle.trim().length > 0 ||
            model.header.badge.trim().length > 0;

        const headerEl = documentObject.createElement("div");
        headerEl.className = hasHeaderText
            ? "app-infobox-header"
            : "app-infobox-header app-infobox-header-overlay";

        if (hasHeaderText) {
            const titleCol = documentObject.createElement("div");
            titleCol.className = "app-infobox-header-titles";
            if (model.header.title.trim().length > 0) {
                const titleEl = documentObject.createElement("div");
                titleEl.className = "app-infobox-title";
                appendInlineText(documentObject, nom, titleEl, model.header.title.trim());
                titleCol.appendChild(titleEl);
            }
            if (model.header.subtitle.trim().length > 0) {
                const subtitleEl = documentObject.createElement("div");
                subtitleEl.className = "app-infobox-subtitle";
                appendInlineText(documentObject, nom, subtitleEl, model.header.subtitle.trim());
                titleCol.appendChild(subtitleEl);
            }
            headerEl.appendChild(titleCol);
        }

        const headerActions = documentObject.createElement("div");
        headerActions.className = "app-infobox-header-actions";
        if (model.header.badge.trim().length > 0) {
            const badgeEl = documentObject.createElement("span");
            badgeEl.className = "app-infobox-badge";
            badgeEl.setAttribute("data-badge-tone", model.header.badgeTone);
            badgeEl.textContent = model.header.badge.trim();
            headerActions.appendChild(badgeEl);
        }

        const copyButton = documentObject.createElement("button");
        copyButton.type = "button";
        copyButton.className = "btn btn-xs btn-ghost app-infobox-copy-btn";
        copyButton.title = "Copy as Markdown summary";
        copyButton.setAttribute("aria-label", "Copy as Markdown summary");
        copyButton.setAttribute("data-infobox-action", "copy-markdown");
        if (typeof nom.createIcon === "function") {
            copyButton.appendChild(nom.createIcon("copy", "app-infobox-btn-icon"));
        }
        const copyLabel = documentObject.createElement("span");
        copyLabel.textContent = "Copy";
        copyButton.appendChild(copyLabel);
        restingScope.on(copyButton, "click", (event) => {
            event.stopPropagation();
            const markdown = serializeInfoboxMarkdown(model, {
                formatInline:
                    typeof nom.inlineToDisplayText === "function" ? nom.inlineToDisplayText : null,
            });
            void Promise.resolve(nom.onCopyText?.(markdown, "Infobox Markdown")).catch((error) => {
                logInfoboxWarning(
                    this.#context?.log,
                    "infobox_copy_markdown_failed",
                    { reason: classifyInfoboxError(error) },
                    "Failed to copy infobox Markdown summary"
                );
            });
        });
        headerActions.appendChild(copyButton);
        headerEl.appendChild(headerActions);
        container.appendChild(headerEl);

        const contentGrid = documentObject.createElement("div");
        contentGrid.className = "app-infobox-content";

        if (hasHero) {
            const heroCol = documentObject.createElement("div");
            heroCol.className = "app-infobox-hero-col";
            for (const slot of heroSlots) {
                heroCol.appendChild(
                    this.#buildRestingSlotElement(documentObject, nom, block, slot, generation)
                );
            }
            contentGrid.appendChild(heroCol);
        }

        const bodyCol = documentObject.createElement("div");
        bodyCol.className = "app-infobox-body-col";
        if (bodyItems.length === 0 && !hasHero && bannerSlots.length === 0) {
            const emptyHint = documentObject.createElement("div");
            emptyHint.className = "app-infobox-empty";
            emptyHint.textContent = nom.readOnly
                ? "Empty infobox"
                : "Empty infobox. Click to add fields or embed blocks...";
            bodyCol.appendChild(emptyHint);
        } else {
            this.#appendRestingBodyItems(
                documentObject,
                nom,
                block,
                bodyCol,
                bodyItems,
                restingScope,
                generation
            );
        }
        contentGrid.appendChild(bodyCol);
        container.appendChild(contentGrid);
        this.#host.replaceChildren(container);
    }

    /**
     * Renders grouped sections, key-value `<dl>` rows, and inline `body` slots into `bodyCol`.
     * @param {Document} documentObject
     * @param {Readonly<NomHandlerViewContext>} nom
     * @param {NomBlock} block
     * @param {HTMLElement} bodyCol
     * @param {Array<InfoboxRowItem | InfoboxSectionItem | InfoboxSlotItem>} items
     * @param {ReturnType<typeof createElementScope>} restingScope
     * @param {number} generation
     */
    #appendRestingBodyItems(documentObject, nom, block, bodyCol, items, restingScope, generation) {
        /** @type {HTMLElement} */
        let currentSectionBody = bodyCol;
        /** @type {HTMLDListElement | null} */
        let currentDl = null;

        const ensureDl = () => {
            if (currentDl === null) {
                currentDl = documentObject.createElement("dl");
                currentDl.className = "app-infobox-rows";
                currentSectionBody.appendChild(currentDl);
            }
            return currentDl;
        };

        for (const item of items) {
            if (item.kind === "section") {
                currentDl = null;
                const sectionWrap = documentObject.createElement("div");
                sectionWrap.className = "app-infobox-section";
                sectionWrap.setAttribute("data-section-id", item.id);

                const isCollapsed = this.#collapsedSections.has(item.id);
                const toggleBtn = documentObject.createElement("button");
                toggleBtn.type = "button";
                toggleBtn.className = "app-infobox-section-toggle";
                toggleBtn.setAttribute("aria-expanded", String(!isCollapsed));
                toggleBtn.setAttribute("data-section-toggle", item.id);

                const chevron = documentObject.createElement("span");
                chevron.className = "app-infobox-section-chevron";
                chevron.textContent = isCollapsed ? "+" : "-";
                const headingText = documentObject.createElement("span");
                headingText.className = "app-infobox-section-title";
                appendInlineText(documentObject, nom, headingText, item.title);
                toggleBtn.append(chevron, headingText);

                const sectionBody = documentObject.createElement("div");
                sectionBody.className = "app-infobox-section-body";
                sectionBody.hidden = isCollapsed;

                restingScope.on(toggleBtn, "click", (event) => {
                    event.stopPropagation();
                    const currentlyCollapsed = this.#collapsedSections.has(item.id);
                    if (currentlyCollapsed) {
                        this.#collapsedSections.delete(item.id);
                    } else {
                        this.#collapsedSections.add(item.id);
                    }
                    const nextCollapsed = !currentlyCollapsed;
                    sectionBody.hidden = nextCollapsed;
                    toggleBtn.setAttribute("aria-expanded", String(!nextCollapsed));
                    chevron.textContent = nextCollapsed ? "+" : "-";
                });

                sectionWrap.append(toggleBtn, sectionBody);
                bodyCol.appendChild(sectionWrap);
                currentSectionBody = sectionBody;
                continue;
            }

            if (item.kind === "slot") {
                currentDl = null;
                currentSectionBody.appendChild(
                    this.#buildRestingSlotElement(documentObject, nom, block, item, generation)
                );
                continue;
            }

            const dl = ensureDl();
            const rowEl = documentObject.createElement("div");
            rowEl.className = "app-infobox-row";
            rowEl.setAttribute("data-field-key", item.key);

            const dt = documentObject.createElement("dt");
            dt.className = "app-infobox-row-label";
            dt.textContent = item.label.trim() || formatAutoLabel(item.key);

            const dd = documentObject.createElement("dd");
            dd.className = "app-infobox-row-value";
            const nonEmptyValues = item.values.filter((value) => String(value ?? "").trim().length > 0);
            if (nonEmptyValues.length === 0) {
                const dash = documentObject.createElement("span");
                dash.className = "app-infobox-empty-value";
                dash.textContent = "-";
                dd.appendChild(dash);
            } else if (nonEmptyValues.length === 1) {
                appendInlineText(documentObject, nom, dd, nonEmptyValues[0]);
            } else {
                const valueList = documentObject.createElement("ul");
                valueList.className = "app-infobox-value-list";
                for (const val of nonEmptyValues) {
                    const li = documentObject.createElement("li");
                    li.className = "app-infobox-value-item";
                    appendInlineText(documentObject, nom, li, val);
                    valueList.appendChild(li);
                }
                dd.appendChild(valueList);
            }

            rowEl.append(dt, dd);
            dl.appendChild(rowEl);
        }
    }

    /**
     * Builds one resting `slot` wrapper and mounts its embedded child blocks via
     * `nom.mountChildBlock`, falling back to Archetype 6 read-only notices when a plugin is disabled.
     * @param {Document} documentObject
     * @param {Readonly<NomHandlerViewContext>} nom
     * @param {NomBlock} parentBlock
     * @param {InfoboxSlotItem} slot
     * @param {number} generation
     * @returns {HTMLDivElement}
     */
    #buildRestingSlotElement(documentObject, nom, parentBlock, slot, generation) {
        const slotEl = documentObject.createElement("div");
        slotEl.className = "app-infobox-slot";
        slotEl.setAttribute("data-slot-id", slot.id);
        slotEl.setAttribute("data-slot-placement", slot.placement);

        const entityId = nom.file?.entity?.id ?? "";
        for (const childBlock of slot.embeddedBlocks) {
            const childHost = documentObject.createElement("div");
            childHost.className = "app-infobox-slot-child";
            childHost.setAttribute("data-embedded-directive", childBlock.directive);
            slotEl.appendChild(childHost);

            const childKey = `${slot.id}:${childBlock.id}`;
            const diagnosticsAddress =
                entityId && parentBlock.id
                    ? `${entityId}:${parentBlock.id}:${slot.id}:${childBlock.id}`
                    : null;

            if (typeof nom.mountChildBlock === "function") {
                const mountStartMs = nowInfoboxPerformanceMs();
                void nom
                    .mountChildBlock(childHost, childBlock, {
                        diagnosticsAddress,
                        isEditing: false,
                        readOnly: Boolean(nom.readOnly),
                    })
                    .then((handle) => {
                        if (this.#restingGeneration !== generation) {
                            handle?.dispose();
                            return;
                        }
                        const durationMs = measureInfoboxDurationMs(mountStartMs);
                        logInfoboxTrace(
                            this.#context?.log,
                            "infobox.embedded_child_mount",
                            {
                                directive: childBlock.directive,
                                duration_ms: durationMs,
                                mode: "resting",
                                status: handle !== null ? "ok" : "disabled",
                            },
                            durationMs >= SLOW_EMBEDDED_MOUNT_WARN_MS
                                ? "Slow resting embedded infobox child mount"
                                : null
                        );
                        if (handle !== null) {
                            const existingHandle = this.#restingChildHandles.get(childKey);
                            if (existingHandle && existingHandle !== handle) {
                                try {
                                    existingHandle.dispose();
                                } catch (error) {
                                    logInfoboxWarning(
                                        this.#context?.log,
                                        "embedded_child_dispose_failed",
                                        { childKey, reason: classifyInfoboxError(error) },
                                        "Embedded infobox child disposal failed before overwrite"
                                    );
                                }
                            }
                            this.#restingChildHandles.set(childKey, handle);
                        } else {
                            const inactive =
                                nom.resolveInactiveChildBlockHandler?.(childBlock.directive) ?? null;
                            childHost.replaceChildren(
                                buildDisabledEmbeddedNotice(documentObject, childBlock, inactive)
                            );
                        }
                    })
                    .catch((error) => {
                        if (this.#restingGeneration !== generation) {
                            return;
                        }
                        logInfoboxWarning(
                            this.#context?.log,
                            "embedded_child_mount_failed",
                            {
                                directive: childBlock.directive,
                                duration_ms: measureInfoboxDurationMs(mountStartMs),
                                mode: "resting",
                                reason: classifyInfoboxError(error),
                            },
                            "Failed to mount embedded child block in resting infobox"
                        );
                        const inactive =
                            nom.resolveInactiveChildBlockHandler?.(childBlock.directive) ?? null;
                        childHost.replaceChildren(
                            buildDisabledEmbeddedNotice(documentObject, childBlock, inactive)
                        );
                    });
            } else {
                const inactive =
                    nom.resolveInactiveChildBlockHandler?.(childBlock.directive) ?? null;
                childHost.replaceChildren(
                    buildDisabledEmbeddedNotice(documentObject, childBlock, inactive)
                );
            }
        }

        if (slot.caption.trim().length > 0) {
            const captionEl = documentObject.createElement("div");
            captionEl.className = "app-infobox-slot-caption";
            appendInlineText(documentObject, nom, captionEl, slot.caption.trim());
            slotEl.appendChild(captionEl);
        }

        return slotEl;
    }
}

/**
 * Disposes all live `<stratomicon-infobox-block>` instances during plugin unload.
 */
export function disposeAllInfoboxBlockElements() {
    for (const controller of [...ACTIVE_INFOBOX_CONTROLLERS]) {
        controller.dispose();
    }
    ACTIVE_INFOBOX_CONTROLLERS.clear();
}

/**
 * Registers `<stratomicon-infobox-block>` idempotently in `globalObject.customElements`.
 * @param {StratomiconGlobalObject} [globalObject] Host window or test global object.
 */
export function registerInfoboxBlockElement(globalObject = globalThis) {
    const registry = globalObject?.customElements;
    const rawBaseElement = globalObject?.HTMLElement ?? globalThis?.HTMLElement;
    if (!registry || typeof registry.define !== "function" || typeof rawBaseElement !== "function") {
        return;
    }
    if (typeof registry.get === "function" && registry.get(INFOBOX_BLOCK_TAG_NAME)) {
        return;
    }
    const BaseElement = /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (rawBaseElement));

    class StratomiconInfoboxBlock extends BaseElement {
        disconnectedCallback() {
            HOST_CONTROLLERS.get(this)?.dispose();
        }

        dispose() {
            HOST_CONTROLLERS.get(this)?.dispose();
        }

        /**
         * @param {NomPluginContext} context Frozen plugin + `.nom` context.
         */
        setPluginContext(context) {
            getOrCreateController(this).setPluginContext(context);
        }

        /**
         * Reclaims memory in all mounted embedded child block handles.
         */
        trimMemory() {
            HOST_CONTROLLERS.get(this)?.trimMemory();
        }

        /**
         * @param {NomHandlerViewContext} nextNomContext Updated block AST and view flags.
         */
        updateNomContext(nextNomContext) {
            HOST_CONTROLLERS.get(this)?.updateNomContext(nextNomContext);
        }
    }

    registry.define(INFOBOX_BLOCK_TAG_NAME, StratomiconInfoboxBlock);
}

/**
 * Trims memory across all live `<stratomicon-infobox-block>` instances.
 */
export function trimAllInfoboxBlockElements() {
    for (const controller of [...ACTIVE_INFOBOX_CONTROLLERS]) {
        controller.trimMemory();
    }
}

/**
 * Creates a disposable listener scope delegating to `ui.dom.createDisposableScope` when available.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional UI kit namespace.
 * @param {AbortSignal | null | undefined} parentSignal Optional parent abort signal.
 */
function createElementScope(ui, parentSignal) {
    if (typeof ui?.dom?.createDisposableScope === "function") {
        return ui.dom.createDisposableScope(parentSignal ?? null);
    }
    const controller = new AbortController();
    /** @type {Set<() => void>} */
    const cleanups = new Set();
    let disposed = Boolean(parentSignal?.aborted);
    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        controller.abort();
        for (const cleanup of [...cleanups].reverse()) {
            cleanup();
        }
        cleanups.clear();
    };
    if (disposed) {
        controller.abort();
    } else if (typeof parentSignal?.addEventListener === "function") {
        parentSignal.addEventListener("abort", dispose, { once: true });
        cleanups.add(() => parentSignal.removeEventListener("abort", dispose));
    }
    return {
        add(cleanup) {
            if (typeof cleanup !== "function") {
                return () => {};
            }
            if (disposed) {
                cleanup();
                return () => {};
            }
            cleanups.add(cleanup);
            return () => cleanups.delete(cleanup);
        },
        dispose,
        on(target, eventName, listener, options) {
            if (!target || typeof target.addEventListener !== "function") {
                return () => {};
            }
            if (disposed) {
                return () => {};
            }
            target.addEventListener(eventName, listener, options);
            const unbind = () => target.removeEventListener?.(eventName, listener, options);
            cleanups.add(unbind);
            return () => {
                cleanups.delete(unbind);
                unbind();
            };
        },
        signal: controller.signal,
    };
}

/**
 * Returns or initializes the controller bound to `host`.
 * @param {HTMLElement} host Custom element host node.
 * @returns {InfoboxBlockController}
 */
function getOrCreateController(host) {
    let controller = HOST_CONTROLLERS.get(host);
    if (!controller) {
        controller = new InfoboxBlockController(host);
        HOST_CONTROLLERS.set(host, controller);
    }
    return controller;
}
