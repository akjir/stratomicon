// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { createCacheSettingsSection } from "../../frontend/views/cache_settings.js";
import { createMockDocumentFromIndexHtml } from "./helpers/mock_dom.mjs";

test("createCacheSettingsSection renders Sentence-case stats, clears persistent/temp scopes, and reflects busy/error state", () => {
    const documentObject = createMockDocumentFromIndexHtml();
    /** @type {Array<string>} */
    const triggered = [];

    const section = createCacheSettingsSection(documentObject, {
        onClearPersistentCache: () => {
            triggered.push("persistent");
        },
        onClearTempCache: () => {
            triggered.push("temp");
        },
    });

    section.sync({
        clearingScope: null,
        errorMessage: null,
        stats: {
            persistentBytes: 3 * 1024 * 1024,
            persistentEntries: 12,
            persistentQuotaBytes: 256 * 1024 * 1024,
            pluginPartitions: [
                {
                    persistentBytes: 2 * 1024 * 1024,
                    persistentEntries: 8,
                    pluginId: "app-pdf",
                    tempBytes: 0,
                    tempEntries: 0,
                },
            ],
            tempBytes: 4096,
            tempEntries: 2,
            vaultPersistentBytes: 3 * 1024 * 1024,
            vaultPersistentEntries: 12,
            vaultTempBytes: 4096,
            vaultTempEntries: 2,
        },
    });

    const persistentText =
        section.element.querySelector("[data-persistent-cache-stats]")?.textContent ?? "";
    assert.equal(persistentText.includes("12 entries"), true);
    assert.equal(persistentText.includes("3.0 MB of 256 MB"), true);
    assert.equal(persistentText.includes("1 plugin"), true);

    const tempText = section.element.querySelector("[data-temp-cache-stats]")?.textContent ?? "";
    assert.equal(tempText.includes("2 entries"), true);
    assert.equal(tempText.includes("4 KB"), true);

    const clearPersistentButton = section.element.querySelector(
        '[data-action="clear-persistent-cache"]'
    );
    const clearTempButton = section.element.querySelector('[data-action="clear-temp-cache"]');
    assert.equal(clearPersistentButton !== null, true);
    assert.equal(clearTempButton !== null, true);

    clearPersistentButton.dispatchEvent({ bubbles: true, type: "click" });
    clearTempButton.dispatchEvent({ bubbles: true, type: "click" });
    assert.deepEqual(triggered, ["persistent", "temp"]);

    section.sync({
        clearingScope: "persistent",
        errorMessage: "Disk unavailable.",
        stats: null,
    });
    assert.equal(Boolean(clearPersistentButton.disabled), true);
    assert.equal(Boolean(clearTempButton.disabled), true);
    const errorEl = section.element.querySelector('[role="alert"]');
    assert.equal(errorEl !== null, true);
    assert.equal(Boolean(errorEl.hidden), false);
    assert.equal(errorEl.textContent, "Disk unavailable.");
});
