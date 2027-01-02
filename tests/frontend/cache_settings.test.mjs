// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { queryShellElements } from "../../frontend/shell/dom.js";
import { createCacheSettingsSection } from "../../frontend/views/cache_settings.js";
import { createShellSettingsController } from "../../frontend/views/settings.js";
import { createSettingsVaultStorageController } from "../../frontend/views/vault_storage_settings.js";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";

function createDeferred() {
    /** @type {(value?: any) => void} */
    let resolve = () => {};
    /** @type {(reason?: any) => void} */
    let reject = () => {};
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, reject, resolve };
}

function makeCacheStats(persistentEntries, persistentBytes) {
    return {
        persistentBytes,
        persistentEntries,
        persistentQuotaBytes: 256 * 1024 * 1024,
        pluginPartitions: [],
        tempBytes: 0,
        tempEntries: 0,
        vaultPersistentBytes: persistentBytes,
        vaultPersistentEntries: persistentEntries,
        vaultTempBytes: 0,
        vaultTempEntries: 0,
    };
}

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

test("refreshVaultStorage discards stale responses across overlapping refreshes, cache clear, and vault revision changes", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const firstStatsDeferred = createDeferred();
    const secondStatsDeferred = createDeferred();
    const clearDeferred = createDeferred();
    let statsCallCount = 0;

    const state = {
        cacheClearingScope: null,
        cacheError: null,
        cacheStats: null,
        disposed: false,
        fileHandlers: [],
        fileHandlingSearchQuery: "",
        hasActiveVault: true,
        imageTagStorageError: null,
        imageTagStorageMode: "sidecar",
        imageTagStorageSaving: false,
        linkHandlers: [],
        thumbnailCacheClearing: false,
        thumbnailLimitsError: null,
        thumbnailLimitsSaving: false,
        thumbnailMaxCacheMb: 128,
        thumbnailMaxSourceFileMb: 50,
        thumbnailStats: null,
        transport: {
            async clearCache() {
                return clearDeferred.promise;
            },
            async getCacheStats() {
                statsCallCount += 1;
                if (statsCallCount === 1) {
                    return firstStatsDeferred.promise;
                }
                if (statsCallCount === 2) {
                    return secondStatsDeferred.promise;
                }
                return makeCacheStats(0, 0);
            },
            async listFileHandlers() {
                return [];
            },
            async listLinkHandlers() {
                return [];
            },
        },
        vaultContextKey: "/vaults/a",
        vaultContextRevision: 1,
        vaultExcludedPaths: [],
        vaultExcludedPathsError: null,
        vaultExcludedPathsSaving: false,
        vaultWatchEnabled: true,
        vaultWatchError: null,
        vaultWatchSaving: false,
        vaultWatchSupported: false,
    };

    const controller = createSettingsVaultStorageController({
        elements: { vaultStorageSettingsContainer: container },
        formatError: (error) => String(error),
        onNotify() {},
        state,
    });

    // 1. Overlapping refreshVaultStorage: newer response wins; slower older response is ignored.
    const olderRefresh = controller.refreshVaultStorage();
    const newerRefresh = controller.refreshVaultStorage();
    secondStatsDeferred.resolve(makeCacheStats(5, 50_000));
    await newerRefresh;
    assert.equal(state.cacheStats?.persistentEntries, 5);

    firstStatsDeferred.resolve(makeCacheStats(99, 999_000));
    await olderRefresh;
    assert.equal(
        state.cacheStats?.persistentEntries,
        5,
        "stale earlier refreshVaultStorage response must not overwrite fresher cacheStats"
    );

    // 2. Stale vault revision while handleClearApplicationCache is in flight resets buttons via re-render.
    const clearButton = container.querySelector('[data-action="clear-persistent-cache"]');
    assert.equal(clearButton !== null, true);
    clearButton.dispatchEvent({ bubbles: true, type: "click" });
    await flushMicrotasks();
    assert.equal(state.cacheClearingScope, "persistent");
    assert.equal(Boolean(clearButton.disabled), true);

    // Vault transitions before clearCache resolves.
    state.vaultContextKey = "/vaults/b";
    state.vaultContextRevision = 2;
    clearDeferred.resolve({ removedBytes: 50_000, removedEntries: 5, scope: "persistent" });
    await flushMicrotasks();

    assert.equal(state.cacheClearingScope, null);
    assert.equal(
        Boolean(clearButton.disabled),
        false,
        "stale vault revision exit during cache clear must re-render and unlock clear button"
    );
});

test("createShellSettingsController resets cache state and refreshes stats on vault switch while on vault_storage tab", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    let activeVaultStats = makeCacheStats(3, 30_000);
    let statsReads = 0;

    const settings = createShellSettingsController({
        addListener(target, event, handler, capture) {
            target.addEventListener(event, handler, capture);
        },
        documentObject: doc,
        elements,
        onNotify() {},
        onPluginsChanged: async () => {},
        onThemeChange() {},
        onWindowFrameChange: async () => {},
    });

    const clearDeferred = createDeferred();
    settings.setTransport({
        async clearCache() {
            return clearDeferred.promise;
        },
        async getCacheStats() {
            statsReads += 1;
            return activeVaultStats;
        },
        async listFileHandlers() {
            return [];
        },
        async listLinkHandlers() {
            return [];
        },
    });

    settings.setRestoreWorkspaceState(true, true, "/vaults/a");
    settings.openSettings("vault_storage");
    await flushMicrotasks();

    const vaultStorageContainer = doc.getElementById("vault-storage-settings-container");
    assert.equal(vaultStorageContainer !== null, true);
    const statsBefore =
        vaultStorageContainer.querySelector("[data-persistent-cache-stats]")
            ?.textContent ?? "";
    assert.equal(statsBefore.includes("3 entries"), true);
    assert.equal(statsReads, 1);

    // Begin clearing on Vault A so clear buttons enter busy state.
    const clearButton = vaultStorageContainer.querySelector(
        '[data-action="clear-persistent-cache"]'
    );
    assert.equal(clearButton !== null, true);
    clearButton.dispatchEvent({ bubbles: true, type: "click" });
    await flushMicrotasks();
    assert.equal(Boolean(clearButton.disabled), true);

    // Switch to Vault B while still on Vault & storage: busy state must clear and Vault B stats load.
    activeVaultStats = makeCacheStats(7, 70_000);
    settings.setRestoreWorkspaceState(true, true, "/vaults/b");
    await flushMicrotasks();

    assert.equal(
        Boolean(clearButton.disabled),
        false,
        "vault switch must clear busy cacheClearingScope immediately"
    );
    const statsAfter =
        vaultStorageContainer.querySelector("[data-persistent-cache-stats]")
            ?.textContent ?? "";
    assert.equal(
        statsAfter.includes("7 entries"),
        true,
        "vault switch while on vault_storage tab must reload fresh vault cache stats"
    );
    assert.equal(statsReads >= 2, true);

    clearDeferred.resolve({ removedBytes: 30_000, removedEntries: 3, scope: "persistent" });
    await flushMicrotasks();
    settings.dispose();
});
