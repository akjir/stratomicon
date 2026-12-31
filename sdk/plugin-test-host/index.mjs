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

import { mountSandboxedPluginIframe } from "../../frontend/plugin-host/iframe_host.js";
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

const DEFAULT_MOUNT_TIMEOUT_MS = 3000;
const FORBIDDEN_SETTINGS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_CACHE_CONTENT_TYPE_BYTES = 128;
const MAX_CACHE_ENTRIES_PER_NAMESPACE = 1_024;
const MAX_CACHE_ENTRY_BYTES_CORE = 8 * 1024 * 1024;
const MAX_CACHE_ENTRY_BYTES_EXTERNAL = 2 * 1024 * 1024;
const MAX_CACHE_KEY_BYTES = 128;
const MAX_CACHE_PREFIX_BYTES = 128;
const MAX_PLUGIN_CACHE_BYTES_CORE = 128 * 1024 * 1024;
const MAX_PLUGIN_CACHE_BYTES_EXTERNAL = 32 * 1024 * 1024;
const MAX_VAULT_CACHE_TOTAL_BYTES = 256 * 1024 * 1024;
const PRIVILEGED_GLOBAL_DOMAINS = new Set(["plugins", "vaults"]);
const PUBLIC_READABLE_GLOBAL_DOMAINS = new Set(["editor", "global"]);
const SETTINGS_BUCKETS = Object.freeze(["device", "vault_local", "vault_shared"]);
const VALID_CACHE_CLEAR_SCOPES = new Set(["all", "persistent", "temp"]);
const VALID_CACHE_CONTENT_TYPE_PATTERN = /^[A-Za-z0-9.+_-]+\/[A-Za-z0-9.+_-]+$/;
const VALID_CACHE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const VALID_CACHE_PREFIX_PATTERN = /^[A-Za-z0-9._:-]{0,128}$/;
const VALID_CACHE_SCOPES = new Set(["persistent", "temp"]);
const VALID_SETTINGS_BUCKETS = new Set(SETTINGS_BUCKETS);
const VALID_SETTINGS_VIEWS = new Set(["effective", "device", "vault_local", "vault_shared"]);
const WINDOWS_RESERVED_CACHE_NAMES = new Set([
    "AUX",
    "COM1",
    "COM2",
    "COM3",
    "COM4",
    "COM5",
    "COM6",
    "COM7",
    "COM8",
    "COM9",
    "CON",
    "LPT1",
    "LPT2",
    "LPT3",
    "LPT4",
    "LPT5",
    "LPT6",
    "LPT7",
    "LPT8",
    "LPT9",
    "NUL",
    "PRN",
]);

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
 *   cacheQuotaBytes?: number,
 *   initialSettings?: Readonly<Record<string, unknown>>,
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
 *   getPluginSettings: (readOptions?: { bucket?: "device" | "vault_local" | "vault_shared", global?: string, view?: "effective" | "device" | "vault_local" | "vault_shared" }) => Record<string, any>,
 *   getSavedWorkspaceState: () => Record<string, any> | null,
 *   mountFileHandler: (relativePath: string, mountOptions?: Record<string, any>) => Promise<{
 *     close: () => Promise<void>,
 *     container: any,
 *     frame: any,
 *     unmount: () => Promise<void>,
 *     windowId: string | null,
 *   }>,
 *   mountNomBlock: (directive: string | null | undefined, blockAst: Record<string, any> | null | undefined, mountOptions?: Record<string, any>) => Promise<{
 *     container: any,
 *     frame: any,
 *     getCommittedBlocks: () => Array<any>,
 *     getInputBlocks: () => Array<any>,
 *     getRegisteredChrome: () => string | null,
 *     getRegisteredCommitMode: () => string | null,
 *     unmount: () => Promise<void>,
 *     updateNomContext: (nextPatch?: Record<string, any>) => Promise<void>,
 *   }>,
 *   mountNomEntity: (directive: string | null | undefined, entityAst: Record<string, any> | null | undefined, mountOptions?: Record<string, any>) => Promise<{
 *     container: any,
 *     frame: any,
 *     getCommittedEntities: () => Array<any>,
 *     getInputEntities: () => Array<any>,
 *     unmount: () => Promise<void>,
 *     updateNomContext: (nextPatch?: Record<string, any>) => Promise<void>,
 *   }>,
 *   mountWindow: (slotId?: string, spawnOptions?: Record<string, any>) => Promise<{
 *     close: () => Promise<void>,
 *     container: any,
 *     frame: any,
 *     windowId: string,
 *   }>,
 *   openSettings: (sectionName?: string) => Promise<{
 *     close: () => Promise<void>,
 *     container: any,
 *     frame: any,
 *   }>,
 *   removePluginSettings: (key: string, writeOptions?: { bucket?: "device" | "vault_local" | "vault_shared", global?: string }) => void,
 *   runCommand: (commandId: string, context?: Record<string, any>) => Promise<boolean>,
 *   sandboxHarness: ReturnType<typeof createSandboxTestHarness>,
 *   schema: { blockRules: Array<Record<string, any>>, entityRules: Array<Record<string, any>>, rulesets: Array<Record<string, any>>, subBlockRules?: Array<Record<string, any>> },
 *   setPluginSettings: (key: string, value: any, writeOptions?: { bucket?: "device" | "vault_local" | "vault_shared", global?: string }) => void,
 *   settle: () => Promise<void>,
 *   settings: Readonly<PluginSettingsContext>,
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

    let liveVaultEpoch = 1;

    const settingsStore = createInMemorySettingsStore({
        allowExternal,
        descriptor,
        getVaultEpoch: () => liveVaultEpoch,
        initialSettings: options.initialSettings ?? null,
        vaultPath,
    });
    const defaultPluginBucket = settingsStore.defaultPluginBucket;
    const settingsContext = settingsStore.createPluginSettingsContext(pluginId);

    const getPluginSettings = (readOptions = {}) => {
        const scope =
            typeof readOptions?.global === "string" && readOptions.global.trim().length > 0
                ? { kind: "global", name: readOptions.global.trim() }
                : { kind: "plugin", name: pluginId };
        const view = readOptions?.view ?? readOptions?.bucket ?? "effective";
        return settingsStore.readScope(scope, null, view).entries;
    };

    const setPluginSettings = (key, value, writeOptions = {}) => {
        if (typeof key !== "string" || key.length === 0 || FORBIDDEN_SETTINGS_KEYS.has(key)) {
            return;
        }
        const scope =
            typeof writeOptions?.global === "string" && writeOptions.global.trim().length > 0
                ? { kind: "global", name: writeOptions.global.trim() }
                : { kind: "plugin", name: pluginId };
        const bucket =
            typeof writeOptions?.bucket === "string" && VALID_SETTINGS_BUCKETS.has(writeOptions.bucket)
                ? writeOptions.bucket
                : defaultPluginBucket;
        settingsStore.writeBatch(scope, bucket, [{ key, value }], null, "host");
    };

    const removePluginSettings = (key, writeOptions = {}) => {
        if (typeof key !== "string" || key.length === 0 || FORBIDDEN_SETTINGS_KEYS.has(key)) {
            return;
        }
        const scope =
            typeof writeOptions?.global === "string" && writeOptions.global.trim().length > 0
                ? { kind: "global", name: writeOptions.global.trim() }
                : { kind: "plugin", name: pluginId };
        const bucket =
            typeof writeOptions?.bucket === "string" && VALID_SETTINGS_BUCKETS.has(writeOptions.bucket)
                ? writeOptions.bucket
                : defaultPluginBucket;
        settingsStore.writeBatch(scope, bucket, [{ key, remove: true }], null, "host");
    };

    const cacheStore = createInMemoryCacheStore({
        cacheQuotaBytes: options.cacheQuotaBytes,
        descriptor,
        getVaultEpoch: () => liveVaultEpoch,
    });

    const timers = createSafeTestTimers(options.testContext);
    const documentObject = createMockDocumentFromIndexHtml();

    /** @type {Map<string, Promise<any>>} */
    const importedModuleCache = new Map();
    const resolvePluginModuleFromDisk = async (initPayload) => {
        const entryRelativePath =
            typeof initPayload?.entryPath === "string" && initPayload.entryPath.length > 0
                ? initPayload.entryPath
                : descriptor.ui?.entry;
        if (!entryRelativePath) {
            throw new Error(`Plugin '${pluginId}' has no declared UI entry point.`);
        }
        const fullPath = path.resolve(pluginDir, ...entryRelativePath.split("/"));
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
    const fetchPluginAssetText = async (assetUrlOrPluginId, maybeRelativePath) => {
        if (typeof maybeRelativePath === "string" && assetUrlOrPluginId === pluginId) {
            return readAssetText(maybeRelativePath);
        }
        const rawUrl = String(assetUrlOrPluginId ?? "");
        const withoutQuery = rawUrl.split("?")[0];
        if (withoutQuery.startsWith(assetUrlPrefix)) {
            const relativePath = decodeURIComponent(withoutQuery.slice(assetUrlPrefix.length));
            return readAssetText(relativePath);
        }
        return sandboxHarness.fetchPluginAssetText(rawUrl);
    };

    const baseTransport = createSkeletonTransport({
        async clearCache(scope = "persistent", vaultOnly = false) {
            return cacheStore.clearAll(scope, vaultOnly);
        },
        async getActiveSchema() {
            return {
                blockRules: schema.blockRules,
                entityRules: schema.entityRules,
                rulesets: schema.rulesets,
                subBlockRules: schema.subBlockRules ?? [],
            };
        },
        async getCacheStats() {
            return cacheStore.getHostStats();
        },
        async getSettings() {
            return settingsStore.snapshot();
        },
        async getVaultSnapshot() {
            return {
                entities: [],
                files: [...vaultFiles],
                folders: [],
                stats: createEmptyVaultStats(),
                vaultEpoch: liveVaultEpoch,
                vaultPath,
            };
        },
        async listPlugins() {
            return [descriptor];
        },
        async listVaultFiles() {
            return [...vaultFiles];
        },
        async pluginCacheClear(targetPluginId, scope = "persistent", expectedVaultEpoch = null) {
            return cacheStore.pluginClear(targetPluginId, scope, expectedVaultEpoch);
        },
        async pluginCacheDelete(targetPluginId, scope, key, expectedVaultEpoch = null) {
            return cacheStore.pluginDelete(targetPluginId, scope, key, expectedVaultEpoch);
        },
        async pluginCacheGet(targetPluginId, scope, key) {
            return cacheStore.pluginGet(targetPluginId, scope, key);
        },
        async pluginCacheList(targetPluginId, scope, prefix = null) {
            return cacheStore.pluginList(targetPluginId, scope, prefix);
        },
        async pluginCachePut(
            targetPluginId,
            scope,
            key,
            dataBase64,
            contentType = null,
            expectedVaultEpoch = null
        ) {
            return cacheStore.pluginPut(
                targetPluginId,
                scope,
                key,
                dataBase64,
                contentType,
                expectedVaultEpoch
            );
        },
        async pluginCacheStats(targetPluginId) {
            return cacheStore.pluginStats(targetPluginId);
        },
        async pluginSettingsGet(requestOrPluginId, maybeScope, maybeKey = null, maybeView = null) {
            const request = normalizePluginGetArgs(
                requestOrPluginId,
                maybeScope,
                maybeKey,
                maybeView
            );
            return settingsStore.pluginGet(request);
        },
        async pluginSettingsRemove(
            requestOrPluginId,
            maybeScope,
            maybeKey,
            maybeBucket,
            maybeExpectedVaultEpoch = null
        ) {
            const request =
                requestOrPluginId && typeof requestOrPluginId === "object"
                    ? requestOrPluginId
                    : {
                          bucket: maybeBucket,
                          expectedVaultEpoch: maybeExpectedVaultEpoch,
                          key: maybeKey,
                          pluginId: requestOrPluginId,
                          scope: maybeScope,
                      };
            return settingsStore.pluginRemove(request);
        },
        async pluginSettingsSet(
            requestOrPluginId,
            maybeScope,
            maybeKey,
            maybeValue,
            maybeBucket,
            maybeExpectedVaultEpoch = null
        ) {
            const request =
                requestOrPluginId && typeof requestOrPluginId === "object"
                    ? requestOrPluginId
                    : {
                          bucket: maybeBucket,
                          expectedVaultEpoch: maybeExpectedVaultEpoch,
                          key: maybeKey,
                          pluginId: requestOrPluginId,
                          scope: maybeScope,
                          value: maybeValue,
                      };
            return settingsStore.pluginSet(request);
        },
        async pluginSettingsSetBatch(
            requestOrPluginId,
            maybeScope,
            maybeEntries,
            maybeBucket,
            maybeExpectedVaultEpoch = null
        ) {
            const request =
                requestOrPluginId && typeof requestOrPluginId === "object"
                    ? requestOrPluginId
                    : {
                          bucket: maybeBucket,
                          expectedVaultEpoch: maybeExpectedVaultEpoch,
                          entries: maybeEntries,
                          pluginId: requestOrPluginId,
                          scope: maybeScope,
                      };
            return settingsStore.pluginSetBatch(request);
        },
        resolvePluginAssetUrl(targetPluginId, relativePath) {
            return `stratomicon-plugin://localhost/${encodeURIComponent(targetPluginId)}/${relativePath}`;
        },
        async settingsGet(request) {
            return settingsStore.hostGet(request);
        },
        async settingsRemove(request) {
            return settingsStore.hostRemove(request);
        },
        async settingsResetScope(request) {
            return settingsStore.hostResetScope(request);
        },
        async settingsSet(request) {
            return settingsStore.hostSet(request);
        },
        async settingsSetBatch(request) {
            return settingsStore.hostSetBatch(request);
        },
        subscribeEvents(listener) {
            return settingsStore.subscribeEvents(listener);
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
    const bootstrappedStatus = await baseTransport.getRuntimeStatus?.();
    if (Number.isFinite(bootstrappedStatus?.vaultEpoch)) {
        liveVaultEpoch = bootstrappedStatus.vaultEpoch;
    }
    await settleSandboxMessages();

    /** @type {Set<() => Promise<void> | void>} */
    const activeSurfaceCleanups = new Set();
    let disposed = false;

    const dispose = async () => {
        if (disposed) {
            return;
        }
        disposed = true;
        try {
            for (const cleanup of [...activeSurfaceCleanups]) {
                try {
                    await cleanup();
                } catch {
                    // Isolate individual surface unmount failures during host teardown.
                }
            }
            activeSurfaceCleanups.clear();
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

    const mountDirectSurfaceFrame = async (surface, mountParams) => {
        const hostContainer = documentObject.createElement("div");
        documentObject.body.appendChild(hostContainer);
        let unmounted = false;
        /** @type {string | null} */
        let fatalPluginError = null;

        const handle = mountSandboxedPluginIframe(hostContainer, {
            documentObject,
            entryPath: mountParams.entryPath,
            fetchAssetText: fetchPluginAssetText,
            fileCallbacks: mountParams.fileCallbacks ?? null,
            fileContext: mountParams.fileContext ?? null,
            globalObject: sandboxHarness.globalObject,
            handler: mountParams.handler ?? null,
            isAlive: () => !disposed && !unmounted,
            nomCallbacks: mountParams.nomCallbacks ?? null,
            nomContext: mountParams.nomContext ?? null,
            onIframeMounted: sandboxHarness.onSandboxIframeMounted,
            onPluginError: (message) => {
                if (fatalPluginError === null) {
                    fatalPluginError = String(message ?? "External plugin failed.");
                }
            },
            plugin: descriptor,
            stylesPath: mountParams.stylesPath ?? null,
            surface,
            tagName: mountParams.tagName,
            title: mountParams.title ?? descriptor.name ?? pluginId,
            transport: baseTransport,
            vaultEpoch: mountParams.vaultEpoch ?? 1,
        });

        const detachContainer = () => {
            if (hostContainer.parentNode) {
                hostContainer.parentNode.removeChild(hostContainer);
            }
        };

        const ready = await handle.ready;
        if (!ready) {
            await handle.disposeAsync({ immediate: true });
            detachContainer();
            throw new Error(
                fatalPluginError
                    ? `Sandboxed ${surface} plugin '${pluginId}' failed: ${fatalPluginError}`
                    : `Failed to initialize sandboxed ${surface} frame for plugin '${pluginId}'.`
            );
        }

        await waitUntilCondition(
            () => handle.isInitialized || fatalPluginError !== null,
            DEFAULT_MOUNT_TIMEOUT_MS,
            `Timed out waiting for sandboxed ${surface} frame for plugin '${pluginId}' to mount.`
        );
        if (fatalPluginError !== null && !handle.isInitialized) {
            await handle.disposeAsync({ immediate: true });
            detachContainer();
            throw new Error(`Sandboxed ${surface} plugin '${pluginId}' failed: ${fatalPluginError}`);
        }
        await settleSandboxMessages();

        const frame =
            [...sandboxHarness.frames]
                .reverse()
                .find((entry) => entry.iframe === handle.element) ?? null;

        const unmount = async () => {
            if (unmounted) {
                return;
            }
            unmounted = true;
            activeSurfaceCleanups.delete(unmount);
            try {
                await handle.disposeAsync();
            } finally {
                detachContainer();
            }
            await settleSandboxMessages();
        };
        activeSurfaceCleanups.add(unmount);

        return { frame, handle, unmount };
    };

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
        await waitUntilCondition(
            () => sandboxHarness.frames.length > existingCount,
            DEFAULT_MOUNT_TIMEOUT_MS,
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

    const mountNomBlock = async (directive, blockAst, mountOptions = {}) => {
        const blockHandlers = Array.isArray(descriptor.blockHandlers) ? descriptor.blockHandlers : [];
        const normalizedDirective = typeof directive === "string" ? directive.trim() : "";
        const targetHandler =
            normalizedDirective.length > 0
                ? blockHandlers.find((entry) => entry?.directive === normalizedDirective)
                : blockHandlers[0];
        if (!targetHandler) {
            throw new Error(
                `Plugin '${pluginId}' does not declare a matching block_handler (${normalizedDirective || "default"}).`
            );
        }
        const tagName = mountOptions.tagName ?? targetHandler.tagName;
        const entryPath = mountOptions.entryPath ?? descriptor.ui?.entry ?? null;
        if (typeof tagName !== "string" || tagName.length === 0) {
            throw new Error(`block_handler '${targetHandler.directive}' is missing tag_name.`);
        }
        if (typeof entryPath !== "string" || entryPath.length === 0) {
            throw new Error(`Plugin '${pluginId}' has no UI entry point for block_handler '${targetHandler.directive}'.`);
        }

        /** @type {Array<any>} */
        const committedBlocks = [];
        /** @type {Array<any>} */
        const inputBlocks = [];
        /** @type {any} */
        let latestDraftBlock = null;
        /** @type {string | null} */
        let registeredChrome = null;
        /** @type {string | null} */
        let registeredCommitMode = null;

        let currentNomContext = buildNomBlockContext(blockAst, targetHandler, schema, mountOptions);
        const nomCallbacks = {
            onCancelInline: () => mountOptions.onCancelInline?.(),
            onCommitInline: () => {
                const committed = latestDraftBlock ?? currentNomContext.block;
                if (committed !== null && committed !== undefined) {
                    const snapshot = cloneSafeValue(committed);
                    committedBlocks.push(snapshot);
                    mountOptions.onCommitBlock?.(snapshot);
                }
                return mountOptions.onCommitInline?.() ?? true;
            },
            onDirtyChange: () => mountOptions.onDirtyChange?.(),
            onInputBlock: (updatedBlock) => {
                const snapshot = cloneSafeValue(updatedBlock);
                latestDraftBlock = snapshot;
                inputBlocks.push(snapshot);
                mountOptions.onInputBlock?.(snapshot);
            },
            onMutateBlock: (updatedBlock) => {
                const snapshot = cloneSafeValue(updatedBlock);
                latestDraftBlock = snapshot;
                committedBlocks.push(snapshot);
                mountOptions.onCommitBlock?.(snapshot);
                return mountOptions.onMutateBlock?.(snapshot) ?? true;
            },
            onNavigateEntity: (entityId, blockPath) =>
                mountOptions.onNavigateEntity?.(entityId, blockPath),
            onOpenExternalLink: (kind, target, linkOptions) =>
                mountOptions.onOpenExternalLink?.(kind, target, linkOptions) ?? false,
            onRegisterCardChrome: (chrome) => {
                registeredChrome = chrome;
                mountOptions.onRegisterCardChrome?.(chrome);
            },
            onRegisterCommitMode: (mode) => {
                registeredCommitMode = mode;
                mountOptions.onRegisterCommitMode?.(mode);
            },
            onStartEdit: (focusHint) => mountOptions.onStartEdit?.(focusHint),
        };

        const { frame, handle, unmount } = await mountDirectSurfaceFrame("nom_block", {
            entryPath,
            handler: Object.freeze({ ...targetHandler }),
            nomCallbacks,
            nomContext: currentNomContext,
            stylesPath:
                mountOptions.stylesPath !== undefined
                    ? mountOptions.stylesPath
                    : (descriptor.ui?.styles ?? null),
            tagName,
            title: descriptor.name || pluginId,
            vaultEpoch: currentNomContext.vaultEpoch,
        });

        const updateNomContext = async (nextPatch = {}) => {
            currentNomContext = mergeNomContextPatch(currentNomContext, nextPatch, false);
            handle.sendNomUpdate(currentNomContext);
            await settleSandboxMessages();
        };

        return Object.freeze({
            container: frame?.frameDocument?.body ?? null,
            frame,
            getCommittedBlocks: () => committedBlocks.map((entry) => cloneSafeValue(entry)),
            getInputBlocks: () => inputBlocks.map((entry) => cloneSafeValue(entry)),
            getRegisteredChrome: () => registeredChrome,
            getRegisteredCommitMode: () => registeredCommitMode,
            unmount,
            updateNomContext,
        });
    };

    const mountNomEntity = async (directive, entityAst, mountOptions = {}) => {
        const entityHandlers = Array.isArray(descriptor.entityHandlers) ? descriptor.entityHandlers : [];
        const normalizedDirective = typeof directive === "string" ? directive.trim() : "";
        const targetHandler =
            normalizedDirective.length > 0
                ? entityHandlers.find((entry) => entry?.directive === normalizedDirective)
                : entityHandlers[0];
        if (!targetHandler) {
            throw new Error(
                `Plugin '${pluginId}' does not declare a matching entity_handler (${normalizedDirective || "default"}).`
            );
        }
        const tagName = mountOptions.tagName ?? targetHandler.tagName;
        const entryPath = mountOptions.entryPath ?? descriptor.ui?.entry ?? null;
        if (typeof tagName !== "string" || tagName.length === 0) {
            throw new Error(`entity_handler '${targetHandler.directive}' is missing tag_name.`);
        }
        if (typeof entryPath !== "string" || entryPath.length === 0) {
            throw new Error(`Plugin '${pluginId}' has no UI entry point for entity_handler '${targetHandler.directive}'.`);
        }

        /** @type {Array<any>} */
        const committedEntities = [];
        /** @type {Array<any>} */
        const inputEntities = [];
        /** @type {any} */
        let latestDraftEntity = null;

        let currentNomContext = buildNomEntityContext(entityAst, targetHandler, schema, mountOptions);
        const nomCallbacks = {
            onCancelInline: () => mountOptions.onCancelInline?.(),
            onCommitInline: () => {
                const committed = latestDraftEntity ?? currentNomContext.file;
                if (committed !== null && committed !== undefined) {
                    const snapshot = cloneSafeValue(committed);
                    committedEntities.push(snapshot);
                    mountOptions.onCommitEntity?.(snapshot);
                }
                return mountOptions.onCommitInline?.() ?? true;
            },
            onDirtyChange: () => mountOptions.onDirtyChange?.(),
            onInputFile: (updatedFile) => {
                const snapshot = cloneSafeValue(updatedFile);
                latestDraftEntity = snapshot;
                inputEntities.push(snapshot);
                mountOptions.onInputEntity?.(snapshot);
                mountOptions.onInputFile?.(snapshot);
            },
            onMutateFile: (updatedFile) => {
                const snapshot = cloneSafeValue(updatedFile);
                latestDraftEntity = snapshot;
                committedEntities.push(snapshot);
                mountOptions.onCommitEntity?.(snapshot);
                return mountOptions.onMutateFile?.(snapshot) ?? true;
            },
            onNavigateEntity: (entityId, blockPath) =>
                mountOptions.onNavigateEntity?.(entityId, blockPath),
            onOpenExternalLink: (kind, target, linkOptions) =>
                mountOptions.onOpenExternalLink?.(kind, target, linkOptions) ?? false,
            onRegisterCardChrome: (chrome) => mountOptions.onRegisterCardChrome?.(chrome),
            onRegisterCommitMode: (mode) => mountOptions.onRegisterCommitMode?.(mode),
            onStartEdit: (focusHint) => mountOptions.onStartEdit?.(focusHint),
        };

        const { frame, handle, unmount } = await mountDirectSurfaceFrame("nom_entity", {
            entryPath,
            handler: Object.freeze({ ...targetHandler }),
            nomCallbacks,
            nomContext: currentNomContext,
            stylesPath:
                mountOptions.stylesPath !== undefined
                    ? mountOptions.stylesPath
                    : (descriptor.ui?.styles ?? null),
            tagName,
            title: descriptor.name || pluginId,
            vaultEpoch: currentNomContext.vaultEpoch,
        });

        const updateNomContext = async (nextPatch = {}) => {
            currentNomContext = mergeNomContextPatch(currentNomContext, nextPatch, true);
            handle.sendNomUpdate(currentNomContext);
            await settleSandboxMessages();
        };

        return Object.freeze({
            container: frame?.frameDocument?.body ?? null,
            frame,
            getCommittedEntities: () => committedEntities.map((entry) => cloneSafeValue(entry)),
            getInputEntities: () => inputEntities.map((entry) => cloneSafeValue(entry)),
            unmount,
            updateNomContext,
        });
    };

    const mountFileHandler = async (relativePath, mountOptions = {}) => {
        if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
            throw new Error("mountFileHandler requires a non-empty relativePath.");
        }
        const normalizedPath = relativePath.trim();
        const fileHandlers = Array.isArray(descriptor.fileHandlers) ? descriptor.fileHandlers : [];
        const targetHandler = resolveMatchingFileHandler(
            fileHandlers,
            normalizedPath,
            mountOptions.mimeType ?? null
        );
        if (!targetHandler) {
            throw new Error(`Plugin '${pluginId}' does not declare any file_handler.`);
        }

        const fileName = path.posix.basename(normalizedPath.replace(/\\/g, "/"));
        const mimeType =
            typeof mountOptions.mimeType === "string" && mountOptions.mimeType.trim().length > 0
                ? mountOptions.mimeType.trim()
                : (targetHandler.mimeTypes?.[0] ?? "application/octet-stream");
        const sizeBytes =
            typeof mountOptions.sizeBytes === "number" && Number.isFinite(mountOptions.sizeBytes)
                ? mountOptions.sizeBytes
                : 0;

        if (typeof targetHandler.windowSlot === "string" && targetHandler.windowSlot.length > 0) {
            const siblings = Array.isArray(mountOptions.siblings) ? [...mountOptions.siblings] : null;
            const opened = {
                fileName,
                handler: { ...targetHandler },
                hasWasm: Boolean(descriptor.wasmDeclared),
                kind: "plugin_handled",
                mimeType,
                pluginId,
                relativePath: normalizedPath,
                sizeBytes,
                syncRules: mountOptions.syncRules ?? null,
                uiEntry: descriptor.ui?.entry ?? null,
                uiStyles: descriptor.ui?.styles ?? null,
                uiTagName: descriptor.ui?.tagName ?? null,
                wasmEnabled: Boolean(descriptor.wasmEnabled),
            };
            const mountedWindow = await mountWindow(targetHandler.windowSlot, {
                launchParams: { opened, relativePath: normalizedPath, siblings },
                ...(mountOptions.spawnOptions ?? {}),
            });
            const qualifiedTypeId = targetHandler.windowSlot.startsWith(`${pluginId}:`)
                ? targetHandler.windowSlot
                : `${pluginId}:${targetHandler.windowSlot}`;
            const windowType = shellHost.workspaceStore.getWindowType?.(qualifiedTypeId);
            if (typeof windowType?.onOpenVaultFile === "function") {
                windowType.onOpenVaultFile({
                    newWindow: Boolean(mountOptions.newWindow),
                    opened,
                    relativePath: normalizedPath,
                    siblings,
                    windowId: mountedWindow.windowId,
                });
                await settleSandboxMessages();
            }
            return Object.freeze({
                close: mountedWindow.close,
                container: mountedWindow.container,
                frame: mountedWindow.frame,
                unmount: mountedWindow.close,
                windowId: mountedWindow.windowId,
            });
        }

        const tagName = mountOptions.tagName ?? descriptor.ui?.tagName ?? null;
        const entryPath = mountOptions.entryPath ?? descriptor.ui?.entry ?? null;
        if (typeof tagName !== "string" || tagName.length === 0) {
            throw new Error(`Plugin '${pluginId}' requires ui.tag_name to mount an inline file_handler.`);
        }
        if (typeof entryPath !== "string" || entryPath.length === 0) {
            throw new Error(`Plugin '${pluginId}' requires ui.entry to mount an inline file_handler.`);
        }

        const { frame, unmount } = await mountDirectSurfaceFrame("file_handler", {
            entryPath,
            fileCallbacks: {
                onOpenExternally: () => {
                    mountOptions.onOpenExternally?.(normalizedPath);
                },
            },
            fileContext: {
                file: {
                    fileName,
                    mimeType,
                    relativePath: normalizedPath,
                    sizeBytes,
                    ...(mountOptions.file ?? {}),
                },
                handler: Object.freeze({ ...targetHandler }),
                hasWasm: Boolean(descriptor.wasmDeclared),
                syncRules: mountOptions.syncRules ?? null,
                wasmEnabled: Boolean(descriptor.wasmEnabled),
            },
            stylesPath:
                mountOptions.stylesPath !== undefined
                    ? mountOptions.stylesPath
                    : (descriptor.ui?.styles ?? null),
            tagName,
            title: fileName || normalizedPath,
            vaultEpoch: Number.isFinite(mountOptions.vaultEpoch) ? mountOptions.vaultEpoch : 1,
        });

        return Object.freeze({
            close: unmount,
            container: frame?.frameDocument?.body ?? null,
            frame,
            unmount,
            windowId: null,
        });
    };

    const openSettings = async (sectionName) => {
        const closeSettingsModal = async () => {
            const closeButton = documentObject.getElementById("settings-close-button");
            closeButton?.dispatchEvent({ bubbles: true, type: "click" });
            await settleSandboxMessages();
        };

        const settingsSlot = descriptor.uiSlots.find((slot) => slot.region === "settings");
        if (settingsSlot) {
            const settingsButton = documentObject.getElementById("ribbon-settings-button");
            settingsButton?.dispatchEvent({ bubbles: true, type: "click" });
            await settleSandboxMessages();

            const qualifiedTabId = settingsSlot.id.startsWith(`${pluginId}:`)
                ? settingsSlot.id
                : `${pluginId}:${settingsSlot.id}`;
            const tabButton =
                documentObject.querySelector(`button[data-settings-tab="${qualifiedTabId}"]`) ??
                documentObject.querySelector(`button[data-settings-tab="${settingsSlot.id}"]`) ??
                documentObject.querySelector(`[data-settings-tab="${qualifiedTabId}"]`) ??
                documentObject.querySelector(`[data-settings-tab="${settingsSlot.id}"]`);
            tabButton?.dispatchEvent({ bubbles: true, type: "click" });

            await waitUntilCondition(
                () =>
                    sandboxHarness.frames.some(
                        (entry) => entry.pluginId === pluginId && entry.surface === "settings"
                    ),
                DEFAULT_MOUNT_TIMEOUT_MS,
                `Timed out waiting for sandboxed settings slot '${settingsSlot.id}' iframe to mount.`
            );
            await settleSandboxMessages();
            const frame =
                [...sandboxHarness.frames]
                    .reverse()
                    .find((entry) => entry.pluginId === pluginId && entry.surface === "settings") ??
                null;
            return Object.freeze({
                close: closeSettingsModal,
                container: frame?.frameDocument?.body ?? null,
                frame,
            });
        }

        const autoSections = (
            Array.isArray(descriptor.configSections) ? descriptor.configSections : []
        ).filter(
            (entry) =>
                entry?.autoForm === true &&
                typeof entry.section === "string" &&
                entry.section.trim().length > 0
        );
        if (autoSections.length === 0) {
            throw new Error(
                `Plugin '${pluginId}' does not declare a settings ui_slot or an auto_form config_section.`
            );
        }

        const requestedSection = typeof sectionName === "string" ? sectionName.trim() : "";
        const targetSection =
            requestedSection.length > 0
                ? autoSections.find((entry) => entry.section.trim() === requestedSection)
                : autoSections[0];
        if (!targetSection) {
            throw new Error(
                `Plugin '${pluginId}' does not declare an auto_form config_section named '${requestedSection}'.`
            );
        }

        const targetSectionName = targetSection.section.trim();
        const computedTabId =
            autoSections.length === 1 && targetSectionName === "config"
                ? `${pluginId}-settings`
                : `${pluginId}-${targetSectionName}-settings`;
        const candidateTabIds = [
            computedTabId,
            `${pluginId}:${computedTabId}`,
            `${pluginId}-settings`,
            `${pluginId}:${pluginId}-settings`,
        ];

        const settingsButton = documentObject.getElementById("ribbon-settings-button");
        settingsButton?.dispatchEvent({ bubbles: true, type: "click" });
        await settleSandboxMessages();

        let tabButton = null;
        let resolvedTabId = computedTabId;
        for (const candidateId of candidateTabIds) {
            const matchedButton =
                documentObject.querySelector(`button[data-settings-tab="${candidateId}"]`) ??
                documentObject.querySelector(`[role="tab"][data-settings-tab="${candidateId}"]`);
            if (matchedButton) {
                tabButton = matchedButton;
                resolvedTabId = candidateId;
                break;
            }
        }
        if (!tabButton) {
            tabButton = documentObject.querySelector(`[role="tab"][data-plugin-id="${pluginId}"]`);
            if (tabButton) {
                resolvedTabId = tabButton.getAttribute("data-settings-tab") ?? resolvedTabId;
            }
        }
        if (!tabButton) {
            throw new Error(
                `Native auto_form settings tab '${computedTabId}' was not registered for plugin '${pluginId}'.`
            );
        }

        tabButton.dispatchEvent({ bubbles: true, type: "click" });
        const settingsPane =
            documentObject.querySelector(
                `#settings-plugin-panes [role="tabpanel"][data-settings-tab="${resolvedTabId}"]`
            ) ??
            documentObject.querySelector(`[role="tabpanel"][data-settings-tab="${resolvedTabId}"]`) ??
            documentObject.getElementById("settings-content") ??
            documentObject.querySelector(".settings-content") ??
            documentObject.getElementById("settings-plugin-panes");
        if (!settingsPane) {
            throw new Error(`Could not locate Host Settings panel for '${resolvedTabId}'.`);
        }

        await waitUntilCondition(
            () =>
                Boolean(
                    settingsPane.querySelector("[data-config-control]") ||
                        settingsPane.querySelector(".skit-config-form")
                ),
            DEFAULT_MOUNT_TIMEOUT_MS,
            `Timed out waiting for native auto_form settings controls for '${resolvedTabId}'.`
        );
        await settleSandboxMessages();

        return Object.freeze({
            close: closeSettingsModal,
            container: settingsPane,
            frame: null,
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
        getPluginSettings,
        getSavedWorkspaceState,
        mountFileHandler,
        mountNomBlock,
        mountNomEntity,
        mountWindow,
        openSettings,
        removePluginSettings,
        runCommand,
        sandboxHarness,
        schema,
        setPluginSettings,
        settle: settleSandboxMessages,
        settings: settingsContext,
        shellHost,
        transport: baseTransport,
    });
}

function buildNomBlockContext(blockAst, targetHandler, schema, mountOptions) {
    const matchedRule =
        mountOptions.blockRule ??
        schema.blockRules.find((rule) => rule.directive === targetHandler.directive) ??
        null;
    const relativePath =
        typeof mountOptions.relativePath === "string" ? mountOptions.relativePath : null;
    return {
        activeSchema: mountOptions.activeSchema ?? schema,
        block: blockAst ?? null,
        blockIndex: Number.isInteger(mountOptions.blockIndex) ? mountOptions.blockIndex : 0,
        blockRule: matchedRule,
        detail: {
            entityDirective:
                mountOptions.entityDirective ?? mountOptions.detail?.entityDirective ?? "doc",
            entityId: mountOptions.entityId ?? mountOptions.detail?.entityId ?? "0000000001",
            revision: mountOptions.revision ?? mountOptions.detail?.revision ?? "1",
            title:
                mountOptions.title ??
                mountOptions.detail?.title ??
                (relativePath ? path.posix.basename(relativePath, ".nom") : "Test document"),
            ...(mountOptions.detail ?? {}),
        },
        diagnostics: Array.isArray(mountOptions.diagnostics) ? [...mountOptions.diagnostics] : [],
        editingTarget: mountOptions.editingTarget ?? null,
        entityRule: mountOptions.entityRule ?? null,
        focusHint: mountOptions.focusHint ?? null,
        headingNumberLabel: mountOptions.headingNumberLabel ?? null,
        isEditing: Boolean(mountOptions.isEditing ?? mountOptions.isInlineEditing),
        readOnly: Boolean(mountOptions.readOnly),
        theme: typeof mountOptions.theme === "string" ? mountOptions.theme : "dark",
        vaultEpoch: Number.isFinite(mountOptions.vaultEpoch) ? mountOptions.vaultEpoch : 1,
    };
}

function buildNomEntityContext(entityAst, targetHandler, schema, mountOptions) {
    const isFullFile =
        Boolean(entityAst) &&
        typeof entityAst === "object" &&
        Boolean(entityAst.entity) &&
        typeof entityAst.entity === "object";
    const entityNode = isFullFile ? entityAst.entity : (entityAst ?? null);
    const normalizedFile = isFullFile
        ? entityAst
        : entityNode
          ? { entity: entityNode, header: "NOM 1.0.0" }
          : null;
    const entityDirective =
        mountOptions.entityDirective ??
        mountOptions.detail?.entityDirective ??
        entityNode?.directive ??
        targetHandler.directive;
    const entityId =
        mountOptions.entityId ?? mountOptions.detail?.entityId ?? entityNode?.id ?? "0000000001";
    const relativePath =
        mountOptions.relativePath ?? mountOptions.detail?.relativePath ?? `${entityId}.nom`;
    const matchedRule =
        mountOptions.entityRule ??
        schema.entityRules.find((rule) => rule.directive === targetHandler.directive) ??
        null;

    return {
        activeSchema: mountOptions.activeSchema ?? schema,
        block: null,
        blockIndex: null,
        blockRule: null,
        detail: {
            entityDirective,
            entityId,
            file: normalizedFile,
            relativePath,
            revision: mountOptions.revision ?? mountOptions.detail?.revision ?? "1",
            title:
                mountOptions.title ??
                mountOptions.detail?.title ??
                path.posix.basename(relativePath.replace(/\\/g, "/"), ".nom"),
            ...(mountOptions.detail ?? {}),
        },
        diagnostics: Array.isArray(mountOptions.diagnostics) ? [...mountOptions.diagnostics] : [],
        editingTarget: mountOptions.editingTarget ?? null,
        entityRule: matchedRule,
        file: normalizedFile,
        focusHint: mountOptions.focusHint ?? null,
        headingNumberLabel: mountOptions.headingNumberLabel ?? null,
        isEditing: Boolean(mountOptions.isEditing ?? mountOptions.isInlineEditing),
        readOnly: Boolean(mountOptions.readOnly),
        theme: typeof mountOptions.theme === "string" ? mountOptions.theme : "dark",
        vaultEpoch: Number.isFinite(mountOptions.vaultEpoch) ? mountOptions.vaultEpoch : 1,
    };
}

function cloneSafeValue(value) {
    if (value === null || value === undefined || typeof value !== "object") {
        return value;
    }
    return structuredClone(value);
}

function cloneSafeRecord(record) {
    /** @type {Record<string, any>} */
    const copy = {};
    if (!record || typeof record !== "object") {
        return copy;
    }
    for (const [key, value] of Object.entries(record)) {
        if (FORBIDDEN_SETTINGS_KEYS.has(key) || value === undefined) {
            continue;
        }
        copy[key] = cloneSafeValue(value);
    }
    return copy;
}

function createCodedError(code, message) {
    const error = new Error(message);
    /** @type {any} */ (error).code = code;
    return error;
}

function decodeBase64SextetCode(charCode) {
    if (charCode >= 65 && charCode <= 90) {
        return charCode - 65;
    }
    if (charCode >= 97 && charCode <= 122) {
        return charCode - 71;
    }
    if (charCode >= 48 && charCode <= 57) {
        return charCode + 4;
    }
    if (charCode === 43) {
        return 62;
    }
    if (charCode === 47) {
        return 63;
    }
    return -1;
}

function validateStrictBase64DecodedLength(rawBase64, maxDecodedBytes) {
    if (typeof rawBase64 !== "string") {
        throw createCodedError("invalid_binary_content", "Cache payload must be a Base64 string.");
    }
    const length = rawBase64.length;
    if (length === 0) {
        return 0;
    }
    if (length % 4 !== 0) {
        throw createCodedError(
            "invalid_binary_content",
            "Base64 input length must be a multiple of four."
        );
    }
    let padding = 0;
    if (rawBase64.charCodeAt(length - 1) === 61) {
        padding = 1;
        if (rawBase64.charCodeAt(length - 2) === 61) {
            padding = 2;
        }
    }
    const decodedLength = (length / 4) * 3 - padding;
    if (decodedLength > maxDecodedBytes) {
        throw createCodedError(
            "cache_entry_too_large",
            `Cache payload exceeds the ${maxDecodedBytes}-byte per-entry limit.`
        );
    }
    const dataEnd = length - padding;
    for (let index = 0; index < dataEnd; index += 1) {
        if (decodeBase64SextetCode(rawBase64.charCodeAt(index)) < 0) {
            throw createCodedError(
                "invalid_binary_content",
                "Base64 input contains an invalid character or misplaced padding."
            );
        }
    }
    if (padding === 1) {
        const lastSextet = decodeBase64SextetCode(rawBase64.charCodeAt(length - 2));
        if ((lastSextet & 0x03) !== 0) {
            throw createCodedError(
                "invalid_binary_content",
                "Base64 input contains non-zero trailing padding bits."
            );
        }
    } else if (padding === 2) {
        const lastSextet = decodeBase64SextetCode(rawBase64.charCodeAt(length - 3));
        if ((lastSextet & 0x0f) !== 0) {
            throw createCodedError(
                "invalid_binary_content",
                "Base64 input contains non-zero trailing padding bits."
            );
        }
    }
    return decodedLength;
}

function createInMemoryCacheStore({
    cacheQuotaBytes = undefined,
    descriptor,
    getVaultEpoch = () => 1,
}) {
    const pluginId = descriptor.id;
    const isCore = descriptor.origin === "core";
    const maxEntryBytes = isCore ? MAX_CACHE_ENTRY_BYTES_CORE : MAX_CACHE_ENTRY_BYTES_EXTERNAL;
    const defaultQuotaBytes = isCore
        ? MAX_PLUGIN_CACHE_BYTES_CORE
        : MAX_PLUGIN_CACHE_BYTES_EXTERNAL;
    const quotaBytes =
        typeof cacheQuotaBytes === "number" &&
        Number.isSafeInteger(cacheQuotaBytes) &&
        cacheQuotaBytes > 0
            ? cacheQuotaBytes
            : defaultQuotaBytes;
    const currentVaultEpoch = () => {
        const epoch = typeof getVaultEpoch === "function" ? getVaultEpoch() : 1;
        return Number.isSafeInteger(epoch) && epoch >= 0 ? epoch : 1;
    };

    /** @type {Map<string, Map<string, { contentType: string, dataBase64: string, key: string, sizeBytes: number, updatedAtMs: number }>>} */
    const partitions = new Map();

    const getBucketMap = (targetPluginId, scope) => {
        const partitionKey = `${targetPluginId}::${scope}`;
        let map = partitions.get(partitionKey);
        if (!map) {
            map = new Map();
            partitions.set(partitionKey, map);
        }
        return map;
    };

    const assertValidCacheScope = (scope) => {
        if (typeof scope !== "string" || !VALID_CACHE_SCOPES.has(scope)) {
            throw createCodedError(
                "cache_invalid_input",
                'Cache scope must be "persistent" or "temp".'
            );
        }
        return scope;
    };

    const assertValidCacheClearScope = (scope) => {
        if (typeof scope !== "string" || !VALID_CACHE_CLEAR_SCOPES.has(scope)) {
            throw createCodedError(
                "cache_invalid_input",
                'Cache clear scope must be "persistent", "temp", or "all".'
            );
        }
        return scope;
    };

    const assertValidCacheKey = (rawKey) => {
        if (
            typeof rawKey !== "string" ||
            rawKey.length === 0 ||
            rawKey.length > MAX_CACHE_KEY_BYTES ||
            rawKey.includes("..") ||
            !VALID_CACHE_KEY_PATTERN.test(rawKey)
        ) {
            throw createCodedError(
                "cache_invalid_input",
                "Cache key must be 1 to 128 ASCII characters ([A-Za-z0-9._:-], no leading '.' or '-', no '..')."
            );
        }
        const stem = rawKey.split(".")[0].toUpperCase();
        if (WINDOWS_RESERVED_CACHE_NAMES.has(stem)) {
            throw createCodedError(
                "cache_invalid_input",
                "Cache key must not use a reserved OS device name."
            );
        }
        return rawKey;
    };

    const normalizeCachePrefix = (rawPrefix) => {
        if (rawPrefix === null || rawPrefix === undefined || rawPrefix === "") {
            return null;
        }
        if (
            typeof rawPrefix !== "string" ||
            rawPrefix.length > MAX_CACHE_PREFIX_BYTES ||
            rawPrefix.includes("..") ||
            !VALID_CACHE_PREFIX_PATTERN.test(rawPrefix)
        ) {
            throw createCodedError(
                "cache_invalid_input",
                "Cache prefix must be up to 128 safe ASCII characters without '..'."
            );
        }
        return rawPrefix;
    };

    const normalizeCacheContentType = (rawContentType) => {
        if (rawContentType === null || rawContentType === undefined) {
            return "application/octet-stream";
        }
        if (typeof rawContentType !== "string") {
            throw createCodedError(
                "cache_invalid_input",
                "Cache contentType must be a valid bare MIME type string."
            );
        }
        if (/[\u0000-\u001F\u007F]/.test(rawContentType)) {
            throw createCodedError(
                "cache_invalid_input",
                "Cache contentType must not contain control characters."
            );
        }
        const trimmed = rawContentType.trim();
        if (trimmed.length === 0) {
            return "application/octet-stream";
        }
        if (
            trimmed.length > MAX_CACHE_CONTENT_TYPE_BYTES ||
            !VALID_CACHE_CONTENT_TYPE_PATTERN.test(trimmed)
        ) {
            throw createCodedError(
                "cache_invalid_input",
                "Cache contentType must be a bare MIME type such as application/json."
            );
        }
        return trimmed.toLowerCase();
    };

    const assertPluginCacheAccess = (targetPluginId, permission, expectedVaultEpoch = null) => {
        if (typeof targetPluginId !== "string" || targetPluginId !== pluginId) {
            throw createCodedError("plugin_not_found", `Unknown plugin '${String(targetPluginId)}'.`);
        }
        const isActive =
            descriptor.active !== false &&
            descriptor.enabled !== false &&
            (descriptor.status === undefined || descriptor.status === "active");
        if (!isActive) {
            throw createCodedError(
                "plugin_disabled",
                `Plugin '${targetPluginId}' is not active.`
            );
        }
        if (!Array.isArray(descriptor.permissions) || !descriptor.permissions.includes(permission)) {
            throw createCodedError(
                "plugin_permission_denied",
                `Plugin '${targetPluginId}' does not declare permission '${permission}'.`
            );
        }
        if (expectedVaultEpoch !== null && expectedVaultEpoch !== undefined) {
            if (
                typeof expectedVaultEpoch !== "number" ||
                !Number.isSafeInteger(expectedVaultEpoch) ||
                expectedVaultEpoch < 0
            ) {
                throw createCodedError(
                    "cache_invalid_input",
                    "Cache expectedVaultEpoch must be a non-negative safe integer."
                );
            }
            if (expectedVaultEpoch !== currentVaultEpoch()) {
                throw createCodedError(
                    "stale_vault_epoch",
                    "Active vault changed before cache mutation."
                );
            }
        }
    };

    const clearAll = (rawScope = "persistent", _vaultOnly = false) => {
        const normalizedScope =
            rawScope === null || rawScope === undefined
                ? "persistent"
                : assertValidCacheClearScope(rawScope);
        const scopes = normalizedScope === "all" ? ["persistent", "temp"] : [normalizedScope];
        let removedEntries = 0;
        let removedBytes = 0;
        for (const [partitionKey, map] of partitions.entries()) {
            const scopePart = partitionKey.split("::")[1];
            if (!scopes.includes(scopePart)) {
                continue;
            }
            for (const entry of map.values()) {
                removedEntries += 1;
                removedBytes += entry.sizeBytes;
            }
            map.clear();
        }
        return { removedBytes, removedEntries, scope: normalizedScope };
    };

    const getHostStats = () => {
        /** @type {Map<string, { persistentBytes: number, persistentEntries: number, pluginId: string, tempBytes: number, tempEntries: number }>} */
        const byPlugin = new Map();
        let persistentBytes = 0;
        let persistentEntries = 0;
        let tempBytes = 0;
        let tempEntries = 0;
        for (const [partitionKey, map] of partitions.entries()) {
            const sepIndex = partitionKey.indexOf("::");
            const ownerPluginId = sepIndex >= 0 ? partitionKey.slice(0, sepIndex) : partitionKey;
            const scopePart = sepIndex >= 0 ? partitionKey.slice(sepIndex + 2) : "persistent";
            let bucketBytes = 0;
            for (const entry of map.values()) {
                bucketBytes += entry.sizeBytes;
            }
            const bucketEntries = map.size;
            if (bucketEntries === 0 && bucketBytes === 0) {
                continue;
            }
            let pluginSlot = byPlugin.get(ownerPluginId);
            if (!pluginSlot) {
                pluginSlot = {
                    persistentBytes: 0,
                    persistentEntries: 0,
                    pluginId: ownerPluginId,
                    tempBytes: 0,
                    tempEntries: 0,
                };
                byPlugin.set(ownerPluginId, pluginSlot);
            }
            if (scopePart === "temp") {
                tempEntries += bucketEntries;
                tempBytes += bucketBytes;
                pluginSlot.tempEntries += bucketEntries;
                pluginSlot.tempBytes += bucketBytes;
            } else {
                persistentEntries += bucketEntries;
                persistentBytes += bucketBytes;
                pluginSlot.persistentEntries += bucketEntries;
                pluginSlot.persistentBytes += bucketBytes;
            }
        }
        const pluginPartitions = [...byPlugin.values()].sort((left, right) =>
            left.pluginId.localeCompare(right.pluginId)
        );
        return {
            persistentBytes,
            persistentEntries,
            persistentQuotaBytes: MAX_VAULT_CACHE_TOTAL_BYTES,
            pluginPartitions,
            tempBytes,
            tempEntries,
            vaultPersistentBytes: persistentBytes,
            vaultPersistentEntries: persistentEntries,
            vaultTempBytes: tempBytes,
            vaultTempEntries: tempEntries,
        };
    };

    const pluginClear = (targetPluginId, rawScope = "persistent", expectedVaultEpoch = null) => {
        const scope = assertValidCacheClearScope(rawScope);
        assertPluginCacheAccess(targetPluginId, "cache:write", expectedVaultEpoch);
        const scopes = scope === "all" ? ["persistent", "temp"] : [scope];
        let removedEntries = 0;
        let removedBytes = 0;
        for (const targetScope of scopes) {
            const map = getBucketMap(targetPluginId, targetScope);
            for (const entry of map.values()) {
                removedEntries += 1;
                removedBytes += entry.sizeBytes;
            }
            map.clear();
        }
        return { removedBytes, removedEntries, scope };
    };

    const pluginDelete = (targetPluginId, rawScope, rawKey, expectedVaultEpoch = null) => {
        const scope = assertValidCacheScope(rawScope);
        assertPluginCacheAccess(targetPluginId, "cache:write", expectedVaultEpoch);
        const safeKey = assertValidCacheKey(rawKey);
        const map = getBucketMap(targetPluginId, scope);
        const deleted = map.delete(safeKey);
        return { deleted, key: safeKey };
    };

    const pluginGet = (targetPluginId, rawScope, rawKey) => {
        const scope = assertValidCacheScope(rawScope);
        assertPluginCacheAccess(targetPluginId, "cache:read", null);
        const safeKey = assertValidCacheKey(rawKey);
        const map = getBucketMap(targetPluginId, scope);
        const found = map.get(safeKey) ?? null;
        return { entry: found ? { ...found } : null };
    };

    const pluginList = (targetPluginId, rawScope, rawPrefix = null) => {
        const scope = assertValidCacheScope(rawScope);
        assertPluginCacheAccess(targetPluginId, "cache:read", null);
        const prefix = normalizeCachePrefix(rawPrefix);
        const map = getBucketMap(targetPluginId, scope);
        const entries = [];
        let totalBytes = 0;
        for (const entry of map.values()) {
            if (prefix !== null && !entry.key.startsWith(prefix)) {
                continue;
            }
            entries.push({
                contentType: entry.contentType,
                key: entry.key,
                sizeBytes: entry.sizeBytes,
                updatedAtMs: entry.updatedAtMs,
            });
            totalBytes += entry.sizeBytes;
        }
        entries.sort((left, right) => left.key.localeCompare(right.key));
        return { entries, totalBytes };
    };

    const pluginPut = (
        targetPluginId,
        rawScope,
        rawKey,
        dataBase64,
        rawContentType = null,
        expectedVaultEpoch = null
    ) => {
        const scope = assertValidCacheScope(rawScope);
        assertPluginCacheAccess(targetPluginId, "cache:write", expectedVaultEpoch);
        const safeKey = assertValidCacheKey(rawKey);
        const contentType = normalizeCacheContentType(rawContentType);
        const decodedLen = validateStrictBase64DecodedLength(dataBase64, maxEntryBytes);
        if (decodedLen > quotaBytes) {
            throw createCodedError(
                "cache_quota_exceeded",
                `Cache entry exceeds the ${quotaBytes}-byte per-plugin quota.`
            );
        }
        const map = getBucketMap(targetPluginId, scope);
        const record = {
            contentType,
            dataBase64,
            key: safeKey,
            sizeBytes: decodedLen,
            updatedAtMs: Date.now(),
        };
        map.delete(safeKey);
        map.set(safeKey, record);

        let totalBytes = 0;
        for (const entry of map.values()) {
            totalBytes += entry.sizeBytes;
        }
        if (map.size > MAX_CACHE_ENTRIES_PER_NAMESPACE || totalBytes > quotaBytes) {
            for (const candidateKey of [...map.keys()]) {
                if (map.size <= MAX_CACHE_ENTRIES_PER_NAMESPACE && totalBytes <= quotaBytes) {
                    break;
                }
                if (candidateKey === safeKey) {
                    continue;
                }
                const evicted = map.get(candidateKey);
                if (evicted) {
                    map.delete(candidateKey);
                    totalBytes = Math.max(0, totalBytes - evicted.sizeBytes);
                }
            }
        }
        if (totalBytes > quotaBytes) {
            map.delete(safeKey);
            throw createCodedError(
                "cache_quota_exceeded",
                `Cache partition exceeds the ${quotaBytes}-byte per-plugin quota.`
            );
        }
        return {
            contentType: record.contentType,
            key: record.key,
            sizeBytes: record.sizeBytes,
            updatedAtMs: record.updatedAtMs,
        };
    };

    const pluginStats = (targetPluginId) => {
        assertPluginCacheAccess(targetPluginId, "cache:read", null);
        const persistentMap = getBucketMap(targetPluginId, "persistent");
        const tempMap = getBucketMap(targetPluginId, "temp");
        let persistentBytes = 0;
        for (const entry of persistentMap.values()) {
            persistentBytes += entry.sizeBytes;
        }
        let tempBytes = 0;
        for (const entry of tempMap.values()) {
            tempBytes += entry.sizeBytes;
        }
        return {
            persistentBytes,
            persistentEntries: persistentMap.size,
            persistentQuotaBytes: quotaBytes,
            pluginId: targetPluginId,
            tempBytes,
            tempEntries: tempMap.size,
            tempQuotaBytes: quotaBytes,
        };
    };

    return {
        clearAll,
        getHostStats,
        pluginClear,
        pluginDelete,
        pluginGet,
        pluginList,
        pluginPut,
        pluginStats,
    };
}

function createInMemorySettingsStore({
    allowExternal,
    descriptor,
    getVaultEpoch = () => 1,
    initialSettings,
    vaultPath,
}) {
    const pluginId = descriptor.id;
    const declaredSectionBucket =
        Array.isArray(descriptor.configSections) &&
        typeof descriptor.configSections[0]?.storageBucket === "string" &&
        VALID_SETTINGS_BUCKETS.has(descriptor.configSections[0].storageBucket)
            ? descriptor.configSections[0].storageBucket
            : "device";
    const currentVaultEpoch = () => {
        const candidate = typeof getVaultEpoch === "function" ? getVaultEpoch() : 1;
        return Number.isFinite(candidate) ? candidate : 1;
    };
    let eventSeq = 0;
    /** @type {Set<(envelope: Record<string, any>) => void>} */
    const eventListeners = new Set();

    /** @type {Map<string, Record<string, any>>} */
    const globalDefaults = new Map([
        [
            "app",
            {
                context_menu_mode: "classic",
                radial_marking_mode: true,
                radial_menu_trigger: "ctrl+right-click",
                reduced_motion: "system",
                restore_workspace_state: true,
                ribbon_order: [],
                vault_watch_enabled: true,
                window_frame: "custom",
                window_header_mode: "pinned",
                window_hover_focus: false,
            },
        ],
        ["core", { excluded_paths: [], seed_starter_vault: true }],
        ["editor", { auto_format: true, auto_indent: true, tab_width: 4, word_wrap: false }],
        ["global", { language: "en", theme: "dark" }],
        [
            "history",
            {
                enabled: true,
                excluded_paths: [],
                max_age_days: 30,
                max_entries_per_document: 50,
                max_total_bytes: 67_108_864,
            },
        ],
        ["logging", { enabled: false, include_plugins: true, level: "info" }],
        ["plugins", { allow_external: allowExternal, wasm_enabled: true }],
        [
            "server",
            {
                allow_remote_vault_switch: false,
                auto_start: false,
                bind_address: "127.0.0.1:3847",
                mcp_enabled: true,
            },
        ],
        [
            "sync",
            {
                tombstone_retention_days: 30,
                webdav_allow_insecure_local_http: false,
                webdav_base_path: "",
                webdav_enabled: false,
                webdav_sync_interval_seconds: 300,
                webdav_sync_mode: "manual",
                webdav_url: "",
                webdav_username: "",
            },
        ],
        ["thumbnails", { max_cache_mb: 128, max_source_file_mb: 50 }],
    ]);

    /** @type {Record<string, { global: Map<string, Record<string, any>>, plugins: Map<string, Record<string, any>> }>} */
    const tiers = {
        device: { global: new Map(), plugins: new Map() },
        vault_local: { global: new Map(), plugins: new Map() },
        vault_shared: { global: new Map(), plugins: new Map() },
    };

    const seedTierMap = (targetMap, entriesByName) => {
        if (!entriesByName || typeof entriesByName !== "object") {
            return;
        }
        for (const [scopeName, values] of Object.entries(entriesByName)) {
            if (
                FORBIDDEN_SETTINGS_KEYS.has(scopeName) ||
                !values ||
                typeof values !== "object" ||
                Array.isArray(values)
            ) {
                continue;
            }
            const existing = targetMap.get(scopeName) ?? {};
            targetMap.set(scopeName, { ...existing, ...cloneSafeRecord(values) });
        }
    };

    if (initialSettings && typeof initialSettings === "object" && !Array.isArray(initialSettings)) {
        const topKeys = Object.keys(initialSettings);
        const hasBucketKeys = topKeys.some((key) => VALID_SETTINGS_BUCKETS.has(key));
        if (hasBucketKeys) {
            for (const bucketName of SETTINGS_BUCKETS) {
                const bucketSpec = /** @type {any} */ (initialSettings)[bucketName];
                if (bucketSpec && typeof bucketSpec === "object") {
                    seedTierMap(tiers[bucketName].global, bucketSpec.global);
                    seedTierMap(tiers[bucketName].plugins, bucketSpec.plugins);
                }
            }
        } else if (
            Object.hasOwn(initialSettings, "global") ||
            Object.hasOwn(initialSettings, "plugins")
        ) {
            seedTierMap(tiers.device.global, /** @type {any} */ (initialSettings).global);
            seedTierMap(
                tiers[declaredSectionBucket].plugins,
                /** @type {any} */ (initialSettings).plugins
            );
        } else {
            seedTierMap(tiers[declaredSectionBucket].plugins, initialSettings);
        }
    }

    const assertValidBucket = (bucket) => {
        if (typeof bucket !== "string" || !VALID_SETTINGS_BUCKETS.has(bucket)) {
            throw createCodedError("config_invalid_value", `Invalid settings bucket '${bucket}'.`);
        }
        return bucket;
    };

    const assertValidView = (view) => {
        if (view === null || view === undefined || view === "") {
            return "effective";
        }
        if (typeof view !== "string" || !VALID_SETTINGS_VIEWS.has(view)) {
            throw createCodedError("config_invalid_value", `Invalid settings view '${view}'.`);
        }
        return view;
    };

    const assertValidScope = (rawScope) => {
        if (!rawScope || typeof rawScope !== "object") {
            throw createCodedError("config_invalid_scope", "Settings scope must be an object.");
        }
        const kind = rawScope.kind;
        const name = typeof rawScope.name === "string" ? rawScope.name.trim() : "";
        if (
            (kind !== "global" && kind !== "plugin") ||
            name.length === 0 ||
            FORBIDDEN_SETTINGS_KEYS.has(name)
        ) {
            throw createCodedError("config_invalid_scope", "Invalid settings scope.");
        }
        return { kind, name };
    };

    const isBucketAllowedForScope = (scope, key, bucket) => {
        if (scope.kind === "plugin") {
            return true;
        }
        switch (scope.name) {
            case "context-menus":
            case "file-handling":
            case "link-handling":
            case "logging":
            case "server":
            case "thumbnails":
            case "vaults":
                return bucket === "device";
            case "app":
                if (
                    key === null ||
                    key === "restore_workspace_state" ||
                    key === "vault_watch_enabled"
                ) {
                    return bucket === "device" || bucket === "vault_local";
                }
                return bucket === "device";
            case "core":
                return key === "seed_starter_vault" ? bucket === "device" : true;
            case "plugins":
                return key === "wasm_enabled"
                    ? bucket === "device"
                    : bucket === "device" || bucket === "vault_local";
            case "sync":
                if (typeof key === "string" && key.startsWith("webdav_")) {
                    return bucket === "device" || bucket === "vault_local";
                }
                return true;
            case "editor":
            case "global":
                return true;
            default:
                return bucket === "device" || bucket === "vault_local";
        }
    };

    const assertPluginPermission = (callingPluginId, permission) => {
        if (callingPluginId !== pluginId) {
            throw createCodedError("plugin_not_found", `Unknown plugin '${callingPluginId}'.`);
        }
        if (!Array.isArray(descriptor.permissions) || !descriptor.permissions.includes(permission)) {
            throw createCodedError(
                "plugin_permission_denied",
                `Plugin '${callingPluginId}' does not declare permission '${permission}'.`
            );
        }
    };

    const assertPluginCanRead = (callingPluginId, scope) => {
        assertPluginPermission(callingPluginId, "settings:read");
        if (scope.kind === "plugin") {
            if (scope.name !== callingPluginId) {
                throw createCodedError(
                    "config_scope_forbidden",
                    `Plugin '${callingPluginId}' cannot read plugin scope '${scope.name}'.`
                );
            }
            return;
        }
        if (PUBLIC_READABLE_GLOBAL_DOMAINS.has(scope.name)) {
            return;
        }
        const readDomains = Array.isArray(descriptor.globalReadDomains)
            ? descriptor.globalReadDomains
            : [];
        const writeDomains = Array.isArray(descriptor.globalWriteDomains)
            ? descriptor.globalWriteDomains
            : [];
        if (
            descriptor.origin === "core" &&
            (readDomains.includes(scope.name) || writeDomains.includes(scope.name))
        ) {
            return;
        }
        throw createCodedError(
            "config_scope_forbidden",
            `Plugin '${callingPluginId}' cannot read global domain '${scope.name}'.`
        );
    };

    const assertPluginCanWrite = (callingPluginId, scope, bucket, keys) => {
        assertPluginPermission(callingPluginId, "settings:write");
        for (const key of keys) {
            if (!isBucketAllowedForScope(scope, key, bucket)) {
                throw createCodedError(
                    "config_scope_forbidden",
                    `Bucket '${bucket}' is not permitted for scope '${scope.kind}:${scope.name}'.`
                );
            }
        }
        if (scope.kind === "plugin") {
            if (scope.name !== callingPluginId) {
                throw createCodedError(
                    "config_scope_forbidden",
                    `Plugin '${callingPluginId}' cannot write plugin scope '${scope.name}'.`
                );
            }
            return;
        }
        const writeDomains = Array.isArray(descriptor.globalWriteDomains)
            ? descriptor.globalWriteDomains
            : [];
        if (
            descriptor.origin !== "core" ||
            PRIVILEGED_GLOBAL_DOMAINS.has(scope.name) ||
            !writeDomains.includes(scope.name)
        ) {
            throw createCodedError(
                "config_scope_forbidden",
                `Plugin '${callingPluginId}' cannot write global domain '${scope.name}'.`
            );
        }
    };

    const getTierMapForScope = (bucket, scope) =>
        scope.kind === "global" ? tiers[bucket].global : tiers[bucket].plugins;

    const readTierEntries = (bucket, scope) => {
        const stored = getTierMapForScope(bucket, scope).get(scope.name);
        return cloneSafeRecord(stored);
    };

    const readEffectiveEntries = (scope) => {
        /** @type {Record<string, any>} */
        const merged =
            scope.kind === "global" ? cloneSafeRecord(globalDefaults.get(scope.name)) : {};
        for (const bucket of ["device", "vault_shared", "vault_local"]) {
            const layer = getTierMapForScope(bucket, scope).get(scope.name);
            if (layer && typeof layer === "object") {
                for (const [key, value] of Object.entries(layer)) {
                    if (!FORBIDDEN_SETTINGS_KEYS.has(key) && value !== undefined) {
                        merged[key] = cloneSafeValue(value);
                    }
                }
            }
        }
        return merged;
    };

    const emitSettingsChanged = (bucket, scope, keys, source) => {
        if (!Array.isArray(keys) || keys.length === 0) {
            return;
        }
        eventSeq += 1;
        const envelope = {
            event: {
                bucket,
                keys: [...keys],
                scope: { kind: scope.kind, name: scope.name },
                type: "settings_changed",
            },
            seq: eventSeq,
            source,
            vaultEpoch: currentVaultEpoch(),
        };
        for (const listener of [...eventListeners]) {
            try {
                listener(envelope);
            } catch {
                // Isolate individual listener errors inside the mock event bus.
            }
        }
    };

    const readScope = (rawScope, rawKey = null, rawView = null) => {
        const scope = assertValidScope(rawScope);
        const view = assertValidView(rawView);
        const entries =
            view === "effective" ? readEffectiveEntries(scope) : readTierEntries(view, scope);
        if (typeof rawKey === "string" && rawKey.length > 0) {
            if (FORBIDDEN_SETTINGS_KEYS.has(rawKey)) {
                throw createCodedError("config_invalid_key", `Forbidden key '${rawKey}'.`);
            }
            return {
                entries: {},
                value: Object.hasOwn(entries, rawKey) ? cloneSafeValue(entries[rawKey]) : null,
                view,
            };
        }
        return {
            entries,
            value: null,
            view,
        };
    };

    const writeBatch = (rawScope, rawBucket, rawEntries, expectedVaultEpoch = null, source = "ui") => {
        const scope = assertValidScope(rawScope);
        const bucket = assertValidBucket(rawBucket);
        if (
            expectedVaultEpoch !== null &&
            expectedVaultEpoch !== undefined &&
            expectedVaultEpoch !== currentVaultEpoch()
        ) {
            throw createCodedError("stale_vault_epoch", "Active vault changed before write.");
        }
        const normalizedEntries = normalizeSettingsBatchEntries(rawEntries);
        const targetMap = getTierMapForScope(bucket, scope);
        const nextRecord = cloneSafeRecord(targetMap.get(scope.name));
        /** @type {Array<string>} */
        const changedKeys = [];
        for (const entry of normalizedEntries) {
            if (entry.remove) {
                if (Object.hasOwn(nextRecord, entry.key)) {
                    delete nextRecord[entry.key];
                    changedKeys.push(entry.key);
                }
            } else {
                nextRecord[entry.key] = cloneSafeValue(entry.value);
                changedKeys.push(entry.key);
            }
        }
        if (Object.keys(nextRecord).length === 0) {
            targetMap.delete(scope.name);
        } else {
            targetMap.set(scope.name, nextRecord);
        }
        emitSettingsChanged(bucket, scope, changedKeys, source);
        return {
            bucket,
            bucketEntries: readTierEntries(bucket, scope),
            effectiveEntries: readEffectiveEntries(scope),
            scope: { kind: scope.kind, name: scope.name },
        };
    };

    const resetScope = (rawScope, rawBucket, expectedVaultEpoch = null, source = "ui") => {
        const scope = assertValidScope(rawScope);
        const bucket = assertValidBucket(rawBucket);
        if (
            expectedVaultEpoch !== null &&
            expectedVaultEpoch !== undefined &&
            expectedVaultEpoch !== currentVaultEpoch()
        ) {
            throw createCodedError("stale_vault_epoch", "Active vault changed before reset.");
        }
        const targetMap = getTierMapForScope(bucket, scope);
        const existing = targetMap.get(scope.name);
        const removedKeys = existing ? Object.keys(existing) : [];
        targetMap.delete(scope.name);
        emitSettingsChanged(bucket, scope, removedKeys, source);
        return {
            bucket,
            bucketEntries: {},
            effectiveEntries: readEffectiveEntries(scope),
            scope: { kind: scope.kind, name: scope.name },
        };
    };

    const serializeTierSnapshot = (bucket) => {
        /** @type {Record<string, Record<string, any>>} */
        const globalObj = {};
        for (const [domain, values] of tiers[bucket].global.entries()) {
            globalObj[domain] = cloneSafeRecord(values);
        }
        /** @type {Record<string, Record<string, any>>} */
        const pluginsObj = {};
        for (const [name, values] of tiers[bucket].plugins.entries()) {
            pluginsObj[name] = cloneSafeRecord(values);
        }
        return { global: globalObj, plugins: pluginsObj };
    };

    const snapshot = () => {
        const globalDomains = new Set(globalDefaults.keys());
        const pluginNames = new Set();
        for (const bucket of SETTINGS_BUCKETS) {
            for (const domain of tiers[bucket].global.keys()) {
                globalDomains.add(domain);
            }
            for (const name of tiers[bucket].plugins.keys()) {
                pluginNames.add(name);
            }
        }
        /** @type {Record<string, Record<string, any>>} */
        const effectiveGlobal = {};
        for (const domain of [...globalDomains].sort()) {
            effectiveGlobal[domain] = readEffectiveEntries({ kind: "global", name: domain });
        }
        /** @type {Record<string, Record<string, any>>} */
        const effectivePlugins = {};
        for (const name of [...pluginNames].sort()) {
            effectivePlugins[name] = readEffectiveEntries({ kind: "plugin", name });
        }
        return {
            device: serializeTierSnapshot("device"),
            devicePath: `${vaultPath}/.stratomicon-device/settings.json`,
            effective: { global: effectiveGlobal, plugins: effectivePlugins },
            vaultLocal: serializeTierSnapshot("vault_local"),
            vaultLocalPath: `${vaultPath}/.stratomicon-local/settings.json`,
            vaultShared: serializeTierSnapshot("vault_shared"),
            vaultSharedPath: `${vaultPath}/.stratomicon/config.nom`,
            vaultSharedWarning: null,
        };
    };

    const pluginGet = (request) => {
        const scope = assertValidScope(request?.scope);
        assertPluginCanRead(request?.pluginId, scope);
        return readScope(scope, request?.key ?? null, request?.view ?? null);
    };

    const pluginSet = (request) => {
        const scope = assertValidScope(request?.scope);
        const bucket = assertValidBucket(request?.bucket);
        const key = String(request?.key ?? "");
        assertPluginCanWrite(request?.pluginId, scope, bucket, [key]);
        return writeBatch(
            scope,
            bucket,
            [{ key, value: request?.value }],
            request?.expectedVaultEpoch ?? null,
            "plugin"
        );
    };

    const pluginSetBatch = (request) => {
        const scope = assertValidScope(request?.scope);
        const bucket = assertValidBucket(request?.bucket);
        const normalized = normalizeSettingsBatchEntries(request?.entries);
        assertPluginCanWrite(
            request?.pluginId,
            scope,
            bucket,
            normalized.map((entry) => entry.key)
        );
        return writeBatch(
            scope,
            bucket,
            normalized,
            request?.expectedVaultEpoch ?? null,
            "plugin"
        );
    };

    const pluginRemove = (request) => {
        const scope = assertValidScope(request?.scope);
        const bucket = assertValidBucket(request?.bucket);
        const key = String(request?.key ?? "");
        assertPluginCanWrite(request?.pluginId, scope, bucket, [key]);
        return writeBatch(
            scope,
            bucket,
            [{ key, remove: true }],
            request?.expectedVaultEpoch ?? null,
            "plugin"
        );
    };

    const hostGet = (request) =>
        readScope(request?.scope, request?.key ?? null, request?.view ?? null);

    const hostSet = (request) =>
        writeBatch(
            request?.scope,
            request?.bucket,
            [{ key: String(request?.key ?? ""), value: request?.value }],
            request?.expectedVaultEpoch ?? null,
            "ui"
        );

    const hostSetBatch = (request) =>
        writeBatch(
            request?.scope,
            request?.bucket,
            request?.entries,
            request?.expectedVaultEpoch ?? null,
            "ui"
        );

    const hostRemove = (request) =>
        writeBatch(
            request?.scope,
            request?.bucket,
            [{ key: String(request?.key ?? ""), remove: true }],
            request?.expectedVaultEpoch ?? null,
            "ui"
        );

    const hostResetScope = (request) =>
        resetScope(request?.scope, request?.bucket, request?.expectedVaultEpoch ?? null, "ui");

    const subscribeEvents = (listener) => {
        if (typeof listener !== "function") {
            return () => {};
        }
        eventListeners.add(listener);
        return () => {
            eventListeners.delete(listener);
        };
    };

    const createPluginSettingsContext = (callingPluginId) => {
        const resolveScope = (opts) =>
            typeof opts?.global === "string" && opts.global.trim().length > 0
                ? { kind: "global", name: opts.global.trim() }
                : { kind: "plugin", name: callingPluginId };
        return Object.freeze({
            async get(key, readOptions = {}) {
                const result = pluginGet({
                    key,
                    pluginId: callingPluginId,
                    scope: resolveScope(readOptions),
                    view: readOptions?.view ?? readOptions?.bucket ?? "effective",
                });
                return result.value;
            },
            async getAll(readOptions = {}) {
                const result = pluginGet({
                    key: null,
                    pluginId: callingPluginId,
                    scope: resolveScope(readOptions),
                    view: readOptions?.view ?? readOptions?.bucket ?? "effective",
                });
                return result.entries;
            },
            async remove(key, writeOptions) {
                return pluginRemove({
                    bucket: writeOptions?.bucket,
                    expectedVaultEpoch: writeOptions?.expectedVaultEpoch ?? null,
                    key,
                    pluginId: callingPluginId,
                    scope: resolveScope(writeOptions),
                });
            },
            async set(key, value, writeOptions) {
                return pluginSet({
                    bucket: writeOptions?.bucket,
                    expectedVaultEpoch: writeOptions?.expectedVaultEpoch ?? null,
                    key,
                    pluginId: callingPluginId,
                    scope: resolveScope(writeOptions),
                    value,
                });
            },
            async setBatch(entries, writeOptions) {
                return pluginSetBatch({
                    bucket: writeOptions?.bucket,
                    entries: normalizeSettingsBatchEntries(entries),
                    expectedVaultEpoch: writeOptions?.expectedVaultEpoch ?? null,
                    pluginId: callingPluginId,
                    scope: resolveScope(writeOptions),
                });
            },
            watch(callback, watchOptions = {}) {
                if (typeof callback !== "function") {
                    return () => {};
                }
                const targetScope = resolveScope(watchOptions);
                const bucketFilter =
                    typeof watchOptions?.bucket === "string" && watchOptions.bucket.length > 0
                        ? watchOptions.bucket
                        : null;
                const keysFilter =
                    Array.isArray(watchOptions?.keys) && watchOptions.keys.length > 0
                        ? new Set(watchOptions.keys)
                        : null;
                return subscribeEvents((envelope) => {
                    const event = envelope?.event;
                    if (!event || event.type !== "settings_changed") {
                        return;
                    }
                    if (
                        event.scope?.kind !== targetScope.kind ||
                        event.scope?.name !== targetScope.name
                    ) {
                        return;
                    }
                    if (bucketFilter !== null && event.bucket !== bucketFilter) {
                        return;
                    }
                    const changedKeys = Array.isArray(event.keys) ? event.keys : [];
                    if (
                        keysFilter !== null &&
                        changedKeys.length > 0 &&
                        !changedKeys.some((key) => keysFilter.has(key))
                    ) {
                        return;
                    }
                    callback({
                        bucket: event.bucket,
                        keys: [...changedKeys],
                        scope: { kind: event.scope.kind, name: event.scope.name },
                    });
                });
            },
        });
    };

    return {
        createPluginSettingsContext,
        defaultPluginBucket: declaredSectionBucket,
        hostGet,
        hostRemove,
        hostResetScope,
        hostSet,
        hostSetBatch,
        pluginGet,
        pluginRemove,
        pluginSet,
        pluginSetBatch,
        readScope,
        snapshot,
        subscribeEvents,
        writeBatch,
    };
}

function normalizePluginGetArgs(requestOrPluginId, maybeScope, maybeKey, maybeView) {
    if (requestOrPluginId && typeof requestOrPluginId === "object") {
        return requestOrPluginId;
    }
    return {
        key: maybeKey ?? null,
        pluginId: requestOrPluginId,
        scope: maybeScope,
        view: maybeView ?? null,
    };
}

function normalizeSettingsBatchEntries(rawEntries) {
    /** @type {Array<{ key: string, remove: boolean, value: any }>} */
    const normalized = [];
    if (Array.isArray(rawEntries)) {
        for (const item of rawEntries) {
            if (!item || typeof item !== "object" || typeof item.key !== "string") {
                throw createCodedError("config_invalid_key", "Batch entry requires a string key.");
            }
            const key = item.key.trim();
            if (key.length === 0 || FORBIDDEN_SETTINGS_KEYS.has(key)) {
                throw createCodedError("config_invalid_key", `Invalid settings key '${item.key}'.`);
            }
            const remove = item.remove === true || item.value === null || item.value === undefined;
            normalized.push({ key, remove, value: remove ? null : item.value });
        }
        return normalized;
    }
    if (rawEntries && typeof rawEntries === "object") {
        for (const [rawKey, value] of Object.entries(rawEntries)) {
            const key = rawKey.trim();
            if (key.length === 0 || FORBIDDEN_SETTINGS_KEYS.has(key)) {
                throw createCodedError("config_invalid_key", `Invalid settings key '${rawKey}'.`);
            }
            const remove = value === null || value === undefined;
            normalized.push({ key, remove, value: remove ? null : value });
        }
        return normalized;
    }
    throw createCodedError("config_invalid_value", "Batch entries must be an array or object.");
}

function extractLowercaseExtension(relativePath) {
    const normalized = String(relativePath ?? "").replace(/\\/g, "/");
    return path.posix.extname(normalized).toLowerCase();
}

function mergeNomContextPatch(currentContext, nextPatch, isEntitySurface) {
    if (!nextPatch || typeof nextPatch !== "object") {
        return currentContext;
    }
    const mergedDetail = {
        ...(currentContext.detail ?? {}),
        ...(nextPatch.detail ?? {}),
    };
    if (typeof nextPatch.entityDirective === "string") {
        mergedDetail.entityDirective = nextPatch.entityDirective;
    }
    if (typeof nextPatch.entityId === "string") {
        mergedDetail.entityId = nextPatch.entityId;
    }
    if (typeof nextPatch.relativePath === "string") {
        mergedDetail.relativePath = nextPatch.relativePath;
    }
    if (typeof nextPatch.revision === "string") {
        mergedDetail.revision = nextPatch.revision;
    }
    if (typeof nextPatch.title === "string") {
        mergedDetail.title = nextPatch.title;
    }

    const merged = {
        ...currentContext,
        ...nextPatch,
        detail: mergedDetail,
    };
    if (Object.hasOwn(nextPatch, "isInlineEditing") && !Object.hasOwn(nextPatch, "isEditing")) {
        merged.isEditing = Boolean(nextPatch.isInlineEditing);
    }
    if (isEntitySurface && nextPatch.entity && typeof nextPatch.entity === "object" && !nextPatch.file) {
        const updatedFile = {
            ...(currentContext.file ?? { header: "NOM 1.0.0" }),
            entity: nextPatch.entity,
        };
        merged.file = updatedFile;
        merged.detail.file = updatedFile;
    } else if (isEntitySurface && nextPatch.file) {
        merged.detail.file = nextPatch.file;
    }
    return merged;
}

function resolveMatchingFileHandler(fileHandlers, relativePath, mimeType) {
    if (!Array.isArray(fileHandlers) || fileHandlers.length === 0) {
        return null;
    }
    const extension = extractLowercaseExtension(relativePath);
    if (extension.length > 0) {
        const matchedByExtension = fileHandlers.find(
            (handler) =>
                Array.isArray(handler?.extensions) &&
                handler.extensions.some((declared) => {
                    const normalized = String(declared ?? "").toLowerCase();
                    return normalized === extension || `.${normalized}` === extension;
                })
        );
        if (matchedByExtension) {
            return matchedByExtension;
        }
    }
    const normalizedMime = typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
    if (normalizedMime.length > 0) {
        const matchedByMime = fileHandlers.find(
            (handler) =>
                Array.isArray(handler?.mimeTypes) &&
                handler.mimeTypes.some(
                    (declared) => String(declared ?? "").toLowerCase() === normalizedMime
                )
        );
        if (matchedByMime) {
            return matchedByMime;
        }
    }
    return fileHandlers[0];
}

async function waitUntilCondition(predicate, timeoutMs, errorMessage) {
    const matched = await waitForSandboxCondition(predicate, { timeoutMs });
    if (!matched) {
        throw new Error(errorMessage);
    }
    return matched;
}
