// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Test helper loading and concatenating ordered `frontend/styles/*.css` sheets referenced by `frontend/index.html`.
 */

import { readFileSync } from "node:fs";

const CSS_FILE_CACHE = new Map();
export const EXPECTED_SHELL_STYLESHEETS = Object.freeze([
    "styles/tokens.css",
    "styles/tile_shell.css",
    "styles/window_shell.css",
    "styles/primitives.css",
    "styles/overlays.css",
    "styles/modals.css",
    "styles/views.css",
]);
const FRONTEND_DIR_URL = new URL("../../../frontend/", import.meta.url);
const INDEX_HTML_URL = new URL("../../../frontend/index.html", import.meta.url);
const SHELL_STYLESHEET_CACHE = new Map();
const STYLESHEET_LINK_PATTERN = /<link\s+rel="stylesheet"\s+href="([^"]+)">/g;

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
 * Results are memoized per URL so repeated stylesheet checks avoid redundant filesystem reads.
 * @returns {string}
 */
export function readShellStylesheet() {
    const cacheKey = INDEX_HTML_URL.href;
    const cachedStylesheet = SHELL_STYLESHEET_CACHE.get(cacheKey);
    if (cachedStylesheet !== undefined) {
        return cachedStylesheet;
    }
    const indexHtml = readCachedUtf8(INDEX_HTML_URL);
    const linkedSheets = extractLinkedShellStylesheets(indexHtml);
    const combinedStylesheet = linkedSheets
        .map((href) => readCachedUtf8(new URL(href, FRONTEND_DIR_URL)))
        .join("\n\n");
    SHELL_STYLESHEET_CACHE.set(cacheKey, combinedStylesheet);
    return combinedStylesheet;
}

/**
 * Reads and caches a UTF-8 file by URL href.
 * @param {URL} fileUrl File URL to read.
 * @returns {string}
 */
function readCachedUtf8(fileUrl) {
    const cacheKey = fileUrl.href;
    const cachedText = CSS_FILE_CACHE.get(cacheKey);
    if (cachedText !== undefined) {
        return cachedText;
    }
    const text = readFileSync(fileUrl, "utf8");
    CSS_FILE_CACHE.set(cacheKey, text);
    return text;
}
