// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Official Stratomicon Plugin Test Host (`createPluginTestHost`).
 *
 * Boots the real Stratomicon Tile App Shell (`createShellHost`) and real sandboxed external-plugin
 * `<iframe sandbox="allow-scripts">` runtime (`createSandboxTestHarness` over Node `MessageChannel`)
 * directly from an unpacked plugin directory on disk (`plugin.nom`, `rulesets/*.nom`, `ui/*.js`),
 * eliminating manual descriptor mocks and forked mock-DOM files in external plugin test suites.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";

import { createShellHost } from "../../frontend/shell/host.js";
import { STRATOMICON_UI, STRATOMICON_UI_VERSION } from "../../frontend/stratomicon-ui/index.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    MockElement,
    waitForCondition,
} from "../../tests/frontend/helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
    waitForSandboxCondition,
} from "../../tests/frontend/helpers/sandbox_bridge.mjs";
import {
    createEmptyVaultStats,
    createSafeTestTimers,
    createSkeletonTransport,
} from "../../tests/frontend/helpers/shell_harness.mjs";
import { loadPluginDescriptorFromDir } from "./manifest_loader.mjs";

const FORBIDDEN_CONFIG_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export {
    MockElement,
    STRATOMICON_UI,
    STRATOMICON_UI_VERSION,
    createEmptyVaultStats,
    createMockDocument,
    createMockDocumentFromIndexHtml,
    createSafeTestTimers,
    createSandboxTestHarness,
    createSkeletonTransport,
    loadPluginDescriptorFromDir,
    settleSandboxMessages,
    waitForCondition,
    waitForSandboxCondition,
};

/**
 * Boots an isolated Stratomicon Tile App Shell + real `IframeSandbox` test host directly from
 * an external plugin directory containing `plugin.nom`, `rulesets/*.nom`, and `ui/*.js`.
 * @param {{
 *   allowExternalPlugins?: boolean,
 *   approvedHostPermissions?: ReadonlyArray<string>,
 *   initialConfig?: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
 *   pluginDir: string,
 *   testContext?: { after?: (callback: () => void | Promise<void>) => void },
 *   transportOverrides?: Readonly<Record<string, unknown>>,
 *   vaultFiles?: ReadonlyArray<Record<string, unknown>>,
 *   vaultPath?: string,
 * }} options Test host configuration.
 * @returns {Promise<{
 *   descriptor: Record<string, any>,
 *   dispose: () => Promise<void>,
 *   documentObject: any,
 *   getPluginConfig: (section?: string) => Record<string, any>,
 *   getSavedWorkspaceState: () => Record<string, any> | null,
 *   mountWindow: (slotId?: string, spawnOptions?: Record<string, any>) => Promise<{
 *     close: () => Promise<void>,
 *     container: any,
 *     frame: any,
 *     windowId: string,
 *   }>,
 *   openSettings: () => Promise<{
 *     close: () => Promise<void>,
 *     container: any,
 *     frame: any,
 *   }>,
 *   runCommand: (commandId: string, context?: Record<string, any>) => Promise<boolean>,
 *   sandboxHarness: ReturnType<typeof createSandboxTestHarness>,
 *   schema: { blockRules: Array<Record<string, any>>, entityRules: Array<Record<string, any>>, rulesets: Array<Record<string, any>> },
 *   setPluginConfig: (section: string, key: string, value: any) => void,
 *   settle: () => Promise<void>,
 *   shellHost: any,
 *   transport: Record<string, any>,
 * }>}
 */
export async function createPluginTestHost(options) {
    if (!options || typeof options.pluginDir !== "string" || options.pluginDir.trim().length === 0) {
        throw new Error("createPluginTestHost requires options.pluginDir.");
    }

    const loaded = loadPluginDescriptorFromDir(options.pluginDir, {
        approvedHostPermissions: options.approvedHostPermissions,
        devMode: false,
        enabled: true,
    });
    const { descriptor, pluginDir, readAssetText, schema } = loaded;
    const pluginId = descriptor.id;
    const vaultPath =
        typeof options.vaultPath === "string" && options.vaultPath.trim().length > 0
            ? options.vaultPath
            : "/tmp/stratomicon-sdk-test-vault";
    const vaultFiles = Array.isArray(options.vaultFiles) ? [...options.vaultFiles] : [];
    const allowExternal = options.allowExternalPlugins !== false;

    /** @type {Map<string, Record<string, any>>} */
    const pluginConfigSections = new Map();
    if (options.initialConfig && typeof options.initialConfig === "object") {
        for (const [sectionKey, values] of Object.entries(options.initialConfig)) {
            if (values && typeof values === "object") {
                pluginConfigSections.set(sectionKey, { ...values });
            }
        }
    }

    const getSectionKey = (section) =>
        typeof section === "string" && section.trim().length > 0 && section !== "config"
            ? `${pluginId}::${section.trim()}`
            : pluginId;

    const getPluginConfig = (section = "") => {
        const key = getSectionKey(section);
        return { ...(pluginConfigSections.get(key) ?? {}) };
    };

    const setPluginConfig = (section, key, value) => {
        if (typeof key !== "string" || key.length === 0 || FORBIDDEN_CONFIG_KEYS.has(key)) {
            return;
        }
        const sectionKey = getSectionKey(section);
        const current = pluginConfigSections.get(sectionKey) ?? Object.create(null);
        current[key] = value;
        pluginConfigSections.set(sectionKey, current);
    };

    const timers = createSafeTestTimers(options.testContext);
    const documentObject = createMockDocumentFromIndexHtml();

    /** @type {Map<string, Promise<any>>} */
    const importedModuleCache = new Map();
    const resolvePluginModuleFromDisk = async (initPayload) => {
        const entryRel =
            typeof initPayload?.entryPath === "string" && initPayload.entryPath.length > 0
                ? initPayload.entryPath
                : descriptor.ui?.entry;
        if (!entryRel) {
            throw new Error(`Plugin '${pluginId}' has no declared UI entry point.`);
        }
        const fullPath = path.resolve(pluginDir, ...entryRel.split("/"));
        const fileUrl = `${pathToFileURL(fullPath).href}?sdk_rev=${encodeURIComponent(descriptor.packageSha256 ?? "0")}`;
        if (!importedModuleCache.has(fileUrl)) {
            importedModuleCache.set(fileUrl, import(fileUrl));
        }
        return importedModuleCache.get(fileUrl);
    };

    const sandboxHarness = createSandboxTestHarness({
        baseGlobal: {
            clearInterval: timers.clearInterval,
            clearTimeout: timers.clearTimeout,
            setInterval: timers.setInterval,
            setTimeout: timers.setTimeout,
        },
        resolveModule: resolvePluginModuleFromDisk,
        testContext: options.testContext,
    });

    const assetUrlPrefix = `stratomicon-plugin://localhost/${encodeURIComponent(pluginId)}/`;
    const fetchPluginAssetText = async (assetUrlOrPluginId, maybeRelPath) => {
        if (typeof maybeRelPath === "string" && assetUrlOrPluginId === pluginId) {
            return readAssetText(maybeRelPath);
        }
        const rawUrl = String(assetUrlOrPluginId ?? "");
        const withoutQuery = rawUrl.split("?")[0];
        if (withoutQuery.startsWith(assetUrlPrefix)) {
            const relPath = decodeURIComponent(withoutQuery.slice(assetUrlPrefix.length));
            return readAssetText(relPath);
        }
        return sandboxHarness.fetchPluginAssetText(rawUrl);
    };

    const baseTransport = createSkeletonTransport({
        async getActiveSchema() {
            return {
                blockRules: schema.blockRules,
                entityRules: schema.entityRules,
                rulesets: schema.rulesets,
            };
        },
        async getConfig() {
            /** @type {Record<string, Record<string, any>>} */
            const pluginsObj = {};
            for (const [sectionKey, values] of pluginConfigSections.entries()) {
                pluginsObj[sectionKey] = { ...values };
            }
            return {
                configPath: `${vaultPath}/.stratomicon/config.nom`,
                modules: {
                    app: { restore_workspace_state: true, window_header_mode: "pinned" },
                    global: { theme: "dark" },
                    plugins: { allow_external: allowExternal, wasm_enabled: true },
                },
                plugins: pluginsObj,
                rawNom: "NOM 1.0.0\n",
            };
        },
        async getVaultSnapshot() {
            return {
                entities: [],
                files: [...vaultFiles],
                folders: [],
                stats: createEmptyVaultStats(),
                vaultEpoch: 1,
                vaultPath,
            };
        },
        async listPlugins() {
            return [descriptor];
        },
        async listVaultFiles() {
            return [...vaultFiles];
        },
        async pluginGetConfig(targetPluginId, scope, key = null) {
            const scopeName =
                typeof scope?.name === "string" && scope.name.length > 0
                    ? scope.name
                    : targetPluginId;
            const sectionValues = pluginConfigSections.get(scopeName) ?? {};
            if (typeof key === "string" && key.length > 0) {
                return Object.hasOwn(sectionValues, key) ? sectionValues[key] : null;
            }
            return { ...sectionValues };
        },
        async pluginRemoveConfigOption(targetPluginId, key, section) {
            const scopeName =
                typeof section === "string" && section.length > 0
                    ? `${targetPluginId}::${section}`
                    : targetPluginId;
            const current = { ...(pluginConfigSections.get(scopeName) ?? {}) };
            if (typeof key === "string" && !FORBIDDEN_CONFIG_KEYS.has(key)) {
                delete current[key];
            }
            pluginConfigSections.set(scopeName, current);
            return current;
        },
        async pluginSetConfigOption(targetPluginId, key, value, section) {
            const scopeName =
                typeof section === "string" && section.length > 0
                    ? `${targetPluginId}::${section}`
                    : targetPluginId;
            const current = { ...(pluginConfigSections.get(scopeName) ?? {}) };
            if (typeof key === "string" && key.length > 0 && !FORBIDDEN_CONFIG_KEYS.has(key)) {
                current[key] = value;
            }
            pluginConfigSections.set(scopeName, current);
            return current;
        },
        resolvePluginAssetUrl(targetPluginId, relativePath) {
            return `stratomicon-plugin://localhost/${encodeURIComponent(targetPluginId)}/${relativePath}`;
        },
        ...(options.transportOverrides ?? {}),
    });

    baseTransport.fetchPluginAssetText = fetchPluginAssetText;

    const shellHost = createShellHost({
        documentObject,
        fetchPluginAssetText,
        globalObject: sandboxHarness.globalObject,
        onSandboxIframeMounted: sandboxHarness.onSandboxIframeMounted,
    });

    await shellHost.bootstrap(baseTransport);
    await settleSandboxMessages();

    let disposed = false;
    const dispose = async () => {
        if (disposed) {
            return;
        }
        disposed = true;
        try {
            shellHost.dispose?.();
        } finally {
            sandboxHarness.dispose();
            timers.dispose();
        }
    };

    if (typeof options.testContext?.after === "function") {
        options.testContext.after(async () => {
            await dispose();
        });
    }

    const mountWindow = async (slotId, spawnOptions = {}) => {
        const windowSlots = descriptor.uiSlots.filter((slot) => slot.region === "window");
        const targetSlot =
            typeof slotId === "string" && slotId.length > 0
                ? windowSlots.find((slot) => slot.id === slotId || `${pluginId}:${slot.id}` === slotId)
                : windowSlots[0];
        if (!targetSlot) {
            throw new Error(
                `Plugin '${pluginId}' does not declare a matching window ui_slot (${slotId ?? "default"}).`
            );
        }
        const qualifiedTypeId = targetSlot.id.startsWith(`${pluginId}:`)
            ? targetSlot.id
            : `${pluginId}:${targetSlot.id}`;
        const existingCount = sandboxHarness.frames.length;
        const spawned = shellHost.workspaceStore.spawnWindow(qualifiedTypeId, spawnOptions);
        const windowId =
            typeof spawned === "string"
                ? spawned
                : typeof spawned?.windowId === "string"
                  ? spawned.windowId
                  : null;
        if (!windowId) {
            throw new Error(`Failed to spawn window type '${qualifiedTypeId}'.`);
        }
        await waitForSandboxCondition(
            () => sandboxHarness.frames.length > existingCount,
            3000,
            `Timed out waiting for sandboxed window '${qualifiedTypeId}' iframe to mount.`
        );
        await settleSandboxMessages();
        const frame =
            [...sandboxHarness.frames]
                .reverse()
                .find((entry) => entry.pluginId === pluginId && entry.surface === "window") ??
            sandboxHarness.frames[sandboxHarness.frames.length - 1] ??
            null;
        return Object.freeze({
            async close() {
                shellHost.workspaceStore.closeWindow(windowId);
                await settleSandboxMessages();
            },
            container: frame?.frameDocument?.body ?? null,
            frame,
            windowId,
        });
    };

    const openSettings = async () => {
        const settingsSlot = descriptor.uiSlots.find((slot) => slot.region === "settings");
        if (!settingsSlot) {
            throw new Error(`Plugin '${pluginId}' does not declare a settings ui_slot.`);
        }
        const settingsButton = documentObject.getElementById("ribbon-settings-button");
        settingsButton?.dispatchEvent({ bubbles: true, type: "click" });
        await settleSandboxMessages();

        const qualifiedTabId = settingsSlot.id.startsWith(`${pluginId}:`)
            ? settingsSlot.id
            : `${pluginId}:${settingsSlot.id}`;
        const tabButton =
            documentObject.querySelector(`[data-settings-tab="${qualifiedTabId}"]`) ??
            documentObject.querySelector(`[data-settings-tab="${settingsSlot.id}"]`);
        tabButton?.dispatchEvent({ bubbles: true, type: "click" });

        await waitForSandboxCondition(
            () =>
                sandboxHarness.frames.some(
                    (entry) => entry.pluginId === pluginId && entry.surface === "settings"
                ),
            3000,
            `Timed out waiting for sandboxed settings slot '${settingsSlot.id}' iframe to mount.`
        );
        await settleSandboxMessages();
        const frame =
            [...sandboxHarness.frames]
                .reverse()
                .find((entry) => entry.pluginId === pluginId && entry.surface === "settings") ??
            null;
        return Object.freeze({
            async close() {
                const closeButton = documentObject.getElementById("settings-close-button");
                closeButton?.dispatchEvent({ bubbles: true, type: "click" });
                await settleSandboxMessages();
            },
            container: frame?.frameDocument?.body ?? null,
            frame,
        });
    };

    const runCommand = async (commandId, commandContext = {}) => {
        const executed = await shellHost.commandRegistry?.executeAction?.(commandId, commandContext);
        await settleSandboxMessages();
        return Boolean(executed);
    };

    const getSavedWorkspaceState = () => {
        const stored = baseTransport.workspaceStateByVault?.get(vaultPath);
        return stored ? structuredClone(stored) : null;
    };

    return Object.freeze({
        descriptor,
        dispose,
        documentObject,
        getPluginConfig,
        getSavedWorkspaceState,
        mountWindow,
        openSettings,
        runCommand,
        sandboxHarness,
        schema,
        setPluginConfig,
        settle: settleSandboxMessages,
        shellHost,
        transport: baseTransport,
    });
}
