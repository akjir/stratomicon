// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Test helper loading and concatenating ordered `frontend/styles/*.css` sheets referenced by `frontend/index.html`.
 */

import { readFileSync } from "node:fs";

const FRONTEND_DIR_URL = new URL("../../../frontend/", import.meta.url);
const INDEX_HTML_URL = new URL("../../../frontend/index.html", import.meta.url);
const STYLESHEET_LINK_PATTERN = /<link\s+rel="stylesheet"\s+href="([^"]+)">/g;

export const EXPECTED_SHELL_STYLESHEETS = Object.freeze([
    "styles/tokens.css",
    "styles/tile_shell.css",
    "styles/window_shell.css",
    "styles/primitives.css",
    "styles/overlays.css",
    "styles/modals.css",
    "styles/views.css",
]);

/**
 * Extracts ordered `styles/*.css` stylesheet hrefs linked in `indexHtml`.
 * @param {string} indexHtml Raw `frontend/index.html` markup.
 * @returns {Array<string>}
 */
export function extractLinkedShellStylesheets(indexHtml) {
    const linked = [];
    for (const match of String(indexHtml ?? "").matchAll(STYLESHEET_LINK_PATTERN)) {
        const href = match[1];
        if (href.startsWith("styles/") && href.endsWith(".css")) {
            linked.push(href);
        }
    }
    return linked;
}

/**
 * Reads and concatenates all `styles/*.css` sheets linked from `frontend/index.html` in exact link order.
 * @returns {string}
 */
export function readShellStylesheet() {
    const indexHtml = readFileSync(INDEX_HTML_URL, "utf8");
    const linkedSheets = extractLinkedShellStylesheets(indexHtml);
    return linkedSheets
        .map((href) => readFileSync(new URL(href, FRONTEND_DIR_URL), "utf8"))
        .join("\n\n");
}
