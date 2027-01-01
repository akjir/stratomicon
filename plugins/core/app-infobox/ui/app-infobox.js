// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Optional Core `app-infobox` plugin entry point for Stratomicon.
 *
 * Lazy-loaded via `shell.nomViews` (zero eager `ui_slot` activation, zero WASM):
 * - `<stratomicon-infobox-block>` for `app-infobox::infobox` structured wiki infobox cards
 */

import {
    INFOBOX_BLOCK_TAG_NAME,
    disposeAllInfoboxBlockElements,
    registerInfoboxBlockElement,
    trimAllInfoboxBlockElements,
} from "./infobox_block_element.js";
import {
    APP_INFOBOX_BLOCK_DIRECTIVE,
    APP_INFOBOX_PLUGIN_ID,
} from "./infobox_model.js";

registerInfoboxBlockElement(globalThis);

export {
    APP_INFOBOX_BLOCK_DIRECTIVE,
    APP_INFOBOX_PLUGIN_ID,
    INFOBOX_BLOCK_TAG_NAME,
};

/**
 * Disposes all live `app-infobox` Web Components during plugin unload or disablement.
 */
export function disposePluginRuntime() {
    disposeAllInfoboxBlockElements();
}

/**
 * Registers `app-infobox`'s `.nom` custom Web Component idempotently in `globalObject.customElements`.
 * @param {StratomiconGlobalObject} [globalObject] Host window or test global scope.
 */
export function registerNomComponents(globalObject = globalThis) {
    registerInfoboxBlockElement(globalObject);
}

/**
 * Reclaims memory in all mounted `app-infobox` embedded child handles.
 */
export function trimPluginMemory() {
    trimAllInfoboxBlockElements();
}
