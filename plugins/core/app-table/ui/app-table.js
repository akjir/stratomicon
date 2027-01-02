// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Optional Core `app-table` plugin entry point for Stratomicon.
 *
 * Lazy-loaded via `shell.nomViews` (zero eager `ui_slot` activation, zero WASM):
 * - `<stratomicon-table-block>` for `app-table::table` Markdown-style static tables
 * - `<stratomicon-query-table-block>` for `app-table::query` embedded live vault query tables
 */

import {
    QUERY_TABLE_TAG_NAME,
    disposeAllQueryTableBlockElements,
    registerQueryTableBlockElement,
    trimAllQueryTableMemory,
} from "./query_table_element.js";
import {
    TABLE_BLOCK_TAG_NAME,
    disposeAllTableBlockElements,
    registerTableBlockElement,
} from "./table_block_element.js";
import {
    APP_TABLE_BLOCK_DIRECTIVE,
    APP_TABLE_PLUGIN_ID,
    APP_TABLE_QUERY_BLOCK_DIRECTIVE,
} from "./table_model.js";

registerTableBlockElement(globalThis);
registerQueryTableBlockElement(globalThis);

export {
    APP_TABLE_BLOCK_DIRECTIVE,
    APP_TABLE_PLUGIN_ID,
    APP_TABLE_QUERY_BLOCK_DIRECTIVE,
    QUERY_TABLE_TAG_NAME,
    TABLE_BLOCK_TAG_NAME,
};

/**
 * Disposes all live `app-table` Web Components during plugin unload or disablement.
 */
export function disposePluginRuntime() {
    disposeAllTableBlockElements();
    disposeAllQueryTableBlockElements();
}

/**
 * Registers `app-table`'s `.nom` custom Web Components idempotently in `globalObject.customElements`.
 * @param {StratomiconGlobalObject} [globalObject] Host window or test global scope.
 */
export function registerNomComponents(globalObject = globalThis) {
    registerTableBlockElement(globalObject);
    registerQueryTableBlockElement(globalObject);
}

/**
 * Reclaims cached query hits and off-screen resting rows across hidden `app-table` blocks.
 */
export function trimPluginMemory() {
    trimAllQueryTableMemory();
}
