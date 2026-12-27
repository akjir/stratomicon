// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * First-party `STRAT-PLUGIN 0.4.0` Web Component registry for `app-docs`: `document`, `template`,
 * and the eight core default building blocks (`text`, `heading`, `properties`, `checklist`,
 * `callout`, `code`, `list`, `divider`).
 */

import { disposeCodeBlockHost, renderCodeBlockView } from "./code_block_component.js";
import { renderDocumentEntityView, renderTemplateEntityView } from "./entity_components.js";
import { renderListBlockView } from "./list_block_component.js";
import {
    renderCalloutBlockView,
    renderDividerBlockView,
    renderHeadingBlockView,
    renderTextBlockView,
} from "./prose_block_components.js";
import {
    disposeChecklistBlockHost,
    renderChecklistBlockView,
    renderPropertiesBlockView,
} from "./structured_block_components.js";

/**
 * Registers all ten `app-docs` `STRAT-PLUGIN 0.4.0` `.nom` Web Components in `globalObject.customElements`.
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
        ["stratomicon-checklist-block", renderChecklistBlockView, disposeChecklistBlockHost],
        ["stratomicon-callout-block", renderCalloutBlockView],
        ["stratomicon-code-block", renderCodeBlockView, disposeCodeBlockHost],
        ["stratomicon-list-block", renderListBlockView],
        ["stratomicon-divider-block", renderDividerBlockView],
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
 * Creates a lightweight `HTMLElement` subclass implementing the `STRAT-PLUGIN 0.4.0`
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
         * Receives the initial frozen `STRAT-PLUGIN 0.4.0` plugin + `.nom` context.
         * @param {NomPluginContext} context Frozen plugin context.
         */
        setPluginContext(context) {
            this._pluginContext = context;
            this._renderCurrent();
        }

        /**
         * Receives an updated `.nom` handler view context without recreating the element.
         * Skips DOM teardown on theme-only updates because `app-docs` components use CSS variables.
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

// Auto-register when loaded directly in a browser environment.
if (
    typeof globalThis.customElements?.define === "function" &&
    typeof globalThis.HTMLElement === "function"
) {
    registerCoreNomComponents(globalThis);
}
