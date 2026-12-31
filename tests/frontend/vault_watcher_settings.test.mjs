// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { createWindowChromeController } from "../../frontend/shell/chrome_bindings.js";
import { createInitialShellState } from "../../frontend/shell/dom.js";
import { createShellEventController } from "../../frontend/shell/events.js";
import { TransportError } from "../../frontend/transport/errors.js";
import { normalizePlatformCapabilities } from "../../frontend/transport/norm_platform.js";
import {
    createSettingsFileHandlingController,
    renderFileHandlingOverview,
} from "../../frontend/views/file_handling.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

test("normalizePlatformCapabilities validates vaultWatcherSupported with false fallback", () => {
    const base = {
        externalOpenSupported: true,
        fileChooserSupported: true,
        folderPickerSupported: true,
        iosArchitectedUntested: true,
        platform: "windows",
        revealInExplorerSupported: true,
    };

    const desktop = normalizePlatformCapabilities({ ...base, vaultWatcherSupported: true }, "tauri");
    assert.equal(desktop.vaultWatcherSupported, true);

    const android = normalizePlatformCapabilities(
        { ...base, platform: "android", vaultWatcherSupported: false },
        "tauri"
    );
    assert.equal(android.vaultWatcherSupported, false);

    const omitted = normalizePlatformCapabilities(base, "tauri");
    assert.equal(omitted.vaultWatcherSupported, false);

    assert.throws(
        () => normalizePlatformCapabilities({ ...base, vaultWatcherSupported: "yes" }, "tauri"),
        (error) => error instanceof TransportError && error.code === "invalid_response"
    );
});

test("renderFileHandlingOverview hides Live vault watcher on unsupported platforms and shows desktop toggle", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    /** @type {Array<boolean>} */
    const toggledValues = [];

    renderFileHandlingOverview(container, [], {
        hasActiveVault: true,
        linkHandlers: [],
        onToggleVaultWatch(enabled) {
            toggledValues.push(enabled);
        },
        vaultWatchEnabled: true,
        vaultWatchSupported: false,
    });

    const section = container.querySelector('[data-section="vault-watcher"]');
    assert.equal(section !== null, true, "vault-watcher section element must exist");
    assert.equal(section.hidden, true, "unsupported platforms must hide Live vault watcher");

    const headerRow = section.querySelector(".settings-label-row");
    const heading = section.querySelector("h4.file-handling-section-title");
    const scopeBadge = section.querySelector(".settings-scope-badge");
    assert.equal(headerRow !== null, true, "vault_watcher_settings must wrap header in .settings-label-row");
    assert.equal(heading !== null, true, "vault_watcher_settings must preserve h4 heading");
    assert.equal(heading.textContent, "Live vault watcher");
    assert.equal(headerRow.contains(heading), true);
    assert.equal(scopeBadge !== null, true, "vault_watcher_settings must render vault_local scope badge");
    assert.equal(headerRow.contains(scopeBadge), true);
    assert.equal(scopeBadge.getAttribute("data-settings-scope-badge"), "vault_local");
    assert.equal(scopeBadge.textContent, "This vault (local)");

    renderFileHandlingOverview(container, [], {
        hasActiveVault: false,
        linkHandlers: [],
        onToggleVaultWatch(enabled) {
            toggledValues.push(enabled);
        },
        vaultWatchEnabled: false,
        vaultWatchSupported: true,
    });

    const toggleButton = container.querySelector('[data-action="toggle-vault-watch-enabled"]');
    const scopeNote = container.querySelector(".vault-watcher-settings-scope");
    assert.equal(section.hidden, false, "supported desktop platforms must show Live vault watcher");
    assert.equal(toggleButton !== null && scopeNote !== null, true);
    assert.equal(toggleButton.getAttribute("role"), "switch");
    assert.equal(toggleButton.classList.contains("skit-toggle"), true);
    assert.equal(
        section.querySelector(".vault-watcher-settings-panel")?.classList.contains("skit-card"),
        true
    );
    assert.equal(toggleButton.getAttribute("aria-checked"), "false");
    assert.equal(scopeNote.textContent, "Sets the default for vaults on this device.");

    renderFileHandlingOverview(container, [], {
        hasActiveVault: true,
        linkHandlers: [],
        onToggleVaultWatch(enabled) {
            toggledValues.push(enabled);
        },
        vaultWatchEnabled: true,
        vaultWatchSupported: true,
    });
    assert.equal(toggleButton.getAttribute("aria-checked"), "true");
    assert.equal(scopeNote.textContent, "Applies to the current vault on this device.");

    toggleButton.click();
    assert.deepEqual(toggledValues, [false]);
});

test("createSettingsFileHandlingController persists app.vault_watch_enabled and guards errors and vault switches", async () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    /** @type {Array<{ message: string, tone: string }>} */
    const notices = [];
    /** @type {Array<{ key: string, scope: { kind: string, name: string }, value: boolean }>} */
    const writes = [];
    let deferNextWrite = false;
    let failNext = false;
    /** @type {((snapshot: unknown) => void) | null} */
    let resolveDeferredWrite = null;

    const state = {
        disposed: false,
        fileHandlers: [],
        fileHandlingSearchQuery: "",
        hasActiveVault: true,
        linkHandlers: [],
        transport: {
            async listFileHandlers() {
                return [];
            },
            async listLinkHandlers() {
                return [];
            },
            async settingsSet(request) {
                const { bucket, key, scope, value } = request;
                writes.push({ bucket, key, scope, value });
                if (failNext) {
                    throw new Error("Disk write failed.");
                }
                if (deferNextWrite) {
                    deferNextWrite = false;
                    return await new Promise((resolve) => {
                        resolveDeferredWrite = resolve;
                    });
                }
                return {
                    bucket,
                    bucketEntries: { [key]: value },
                    effectiveEntries: { [key]: value },
                    scope,
                };
            },
        },
        vaultContextKey: "/vault/a",
        vaultExcludedPaths: [],
        vaultWatchEnabled: true,
        vaultWatchError: null,
        vaultWatchSaving: false,
        vaultWatchSupported: true,
    };

    const controller = createSettingsFileHandlingController({
        elements: { fileHandlingListContainer: container },
        formatError: (error) => String(error instanceof Error ? error.message : error),
        onNotify: (message, tone) => notices.push({ message, tone }),
        state,
    });

    await controller.refreshFileHandlers();
    const toggleButton = container.querySelector('[data-action="toggle-vault-watch-enabled"]');
    const errorNote = container.querySelector(".vault-watcher-settings-error");
    assert.equal(toggleButton !== null && errorNote !== null, true);
    assert.equal(toggleButton.getAttribute("aria-checked"), "true");

    toggleButton.click();
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(writes, [
        {
            bucket: "vault_local",
            key: "vault_watch_enabled",
            scope: { kind: "global", name: "app" },
            value: false,
        },
    ]);
    assert.equal(state.vaultWatchEnabled, false);
    assert.equal(toggleButton.getAttribute("aria-checked"), "false");
    assert.equal(notices.at(-1)?.message, "Disabled live vault watcher.");

    // Backend rejection reverts the toggle and reports the error inline.
    failNext = true;
    toggleButton.click();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(state.vaultWatchEnabled, false);
    assert.equal(toggleButton.getAttribute("aria-checked"), "false");
    assert.equal(errorNote.hidden, false);
    assert.equal(errorNote.textContent, "Disk write failed.");
    assert.equal(notices.at(-1)?.tone, "error");

    // Stale post-await completion after switching vaults must not overwrite the new vault state.
    failNext = false;
    deferNextWrite = true;
    toggleButton.click();
    assert.equal(state.vaultWatchSaving, true);

    state.vaultContextKey = "/vault/b";
    state.vaultWatchEnabled = false;
    state.vaultWatchSaving = false;
    if (typeof resolveDeferredWrite === "function") {
        resolveDeferredWrite({
            bucket: "vault_local",
            bucketEntries: { vault_watch_enabled: true },
            effectiveEntries: { vault_watch_enabled: true },
            scope: { kind: "global", name: "app" },
        });
    }
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(state.vaultWatchEnabled, false);
});

test("chrome capabilities and config snapshot sync propagate vaultWatcherSupported and vault_watch_enabled", async () => {
    const doc = createMockDocument();
    const state = createInitialShellState(doc);
    /** @type {Array<boolean>} */
    const supportedUpdates = [];
    /** @type {Array<{ enabled: boolean, hasActiveVault: boolean | undefined }>} */
    const enabledUpdates = [];
    let folderPickerState = false;

    const settingsController = {
        setExternalPluginsPath() {},
        setPluginPolicy() {},
        setRestoreWorkspaceState() {},
        setVaultExcludedPaths() {},
        setVaultWatchEnabled(enabled, hasActiveVault) {
            enabledUpdates.push({ enabled, hasActiveVault });
        },
        setVaultWatchSupported(supported) {
            supportedUpdates.push(supported);
        },
        setWindowState() {},
    };
    const vaultController = {
        setFolderPickerAvailable(available) {
            folderPickerState = available;
        },
        setLanguage() {},
        setVaultPath() {},
    };

    let capsResponse = {
        externalOpenSupported: true,
        fileChooserSupported: true,
        folderPickerSupported: true,
        iosArchitectedUntested: true,
        platform: "linux",
        revealInExplorerSupported: true,
        vaultWatcherSupported: true,
    };
    state.transport = /** @type {any} */ ({
        async getPlatformCapabilities() {
            return { ...capsResponse };
        },
    });

    const windowChrome = createWindowChromeController({
        documentObject: doc,
        getSettingsController: () => /** @type {any} */ (settingsController),
        getVaultController: () => /** @type {any} */ (vaultController),
        notify() {},
        state,
    });

    await windowChrome.refreshPlatformCapabilities();
    assert.equal(folderPickerState, true);
    assert.equal(supportedUpdates.at(-1), true);

    capsResponse = {
        ...capsResponse,
        platform: "android",
        vaultWatcherSupported: false,
    };
    await windowChrome.refreshPlatformCapabilities();
    assert.equal(supportedUpdates.at(-1), false);

    const eventController = createShellEventController({
        emit() {},
        emitAsync: async () => {},
        notify() {},
        pluginManager: {
            reconcileUiPlugins: async () => {},
            unloadExternalUiPlugins() {},
        },
        refreshWindowState: async () => state.windowState,
        setTheme() {},
        setWindowHeaderMode() {},
        settingsController: /** @type {any} */ (settingsController),
        state,
        vaultController: /** @type {any} */ (vaultController),
    });

    eventController.applyConfigSnapshotToShell({
        device: { global: { app: { vault_watch_enabled: false } }, plugins: {} },
        devicePath: "/device/settings.json",
        effective: { global: { app: { vault_watch_enabled: false } }, plugins: {} },
        vaultLocal: null,
        vaultLocalPath: null,
        vaultShared: null,
        vaultSharedPath: null,
        vaultSharedWarning: null,
    });
    assert.equal(state.vaultWatchEnabled, false);
    assert.deepEqual(enabledUpdates.at(-1), { enabled: false, hasActiveVault: false });

    state.vaultSnapshot = /** @type {any} */ ({
        entities: [],
        files: [],
        folders: [],
        stats: {
            blockCount: 0,
            brokenLinkCount: 0,
            entityCount: 0,
            entityCountsByDirective: {},
            linkCount: 0,
        },
        vaultPath: "/vault",
    });
    eventController.applyConfigSnapshotToShell({
        device: { global: { app: { vault_watch_enabled: true } }, plugins: {} },
        devicePath: "/device/settings.json",
        effective: { global: { app: { vault_watch_enabled: true } }, plugins: {} },
        vaultLocal: { global: { app: { vault_watch_enabled: true } }, plugins: {} },
        vaultLocalPath: "/vault-local/settings.json",
        vaultShared: { global: {}, plugins: {} },
        vaultSharedPath: "/vault/.stratomicon/config.nom",
        vaultSharedWarning: null,
    });
    assert.equal(state.vaultWatchEnabled, true);
    assert.deepEqual(enabledUpdates.at(-1), { enabled: true, hasActiveVault: true });

    // Closing a vault with a vault_local override reloads device-tier app.vault_watch_enabled.
    state.vaultWatchEnabled = false;
    state.transport = /** @type {any} */ ({
        async getSettings() {
            return {
                device: { global: { app: { vault_watch_enabled: true } }, plugins: {} },
                devicePath: "/device/settings.json",
                effective: { global: { app: { vault_watch_enabled: true } }, plugins: {} },
                vaultLocal: null,
                vaultLocalPath: null,
                vaultShared: null,
                vaultSharedPath: null,
                vaultSharedWarning: null,
            };
        },
        async getPlatformCapabilities() {
            return { ...capsResponse };
        },
    });
    const fullSettingsController = {
        ...settingsController,
        refreshFileHandlers: async () => [],
        refreshPluginsList: async () => [],
    };
    const fullVaultController = {
        ...vaultController,
        openVaultManager() {},
        refreshVaults: async () => null,
    };
    const closeEventController = createShellEventController({
        emit() {},
        emitAsync: async () => {},
        notify() {},
        pluginManager: {
            reconcileUiPlugins: async () => {},
            unloadExternalUiPlugins() {},
        },
        refreshWindowState: async () => state.windowState,
        setTheme() {},
        setWindowHeaderMode() {},
        settingsController: /** @type {any} */ (fullSettingsController),
        state,
        vaultController: /** @type {any} */ (fullVaultController),
    });

    closeEventController.handleCoreEvent({
        event: { previousVaultPath: "/vault", type: "vault_closed" },
        seq: 1,
        source: "ui",
        vaultEpoch: 2,
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(state.vaultWatchEnabled, true);
    assert.deepEqual(enabledUpdates.at(-1), { enabled: true, hasActiveVault: false });
});
