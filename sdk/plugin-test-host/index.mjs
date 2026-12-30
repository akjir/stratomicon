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
 *   runCommand: (commandId: string, context?: Record<string, any>) => Promise<boolean>,
 *   sandboxHarness: ReturnType<typeof createSandboxTestHarness>,
 *   schema: { blockRules: Array<Record<string, any>>, entityRules: Array<Record<string, any>>, rulesets: Array<Record<string, any>>, subBlockRules?: Array<Record<string, any>> },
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

    const getPluginConfig = (section = "") => {
        const key = resolveConfigScopeName(pluginId, section);
        return { ...(pluginConfigSections.get(key) ?? {}) };
    };

    const setPluginConfig = (section, key, value) => {
        if (typeof key !== "string" || key.length === 0 || FORBIDDEN_CONFIG_KEYS.has(key)) {
            return;
        }
        const sectionKey = resolveConfigScopeName(pluginId, section);
        const current = pluginConfigSections.get(sectionKey) ?? Object.create(null);
        current[key] = value;
        pluginConfigSections.set(sectionKey, current);
    };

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
        async getActiveSchema() {
            return {
                blockRules: schema.blockRules,
                entityRules: schema.entityRules,
                rulesets: schema.rulesets,
                subBlockRules: schema.subBlockRules ?? [],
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
            const scopeName = resolveConfigScopeName(targetPluginId, scope);
            const sectionValues = pluginConfigSections.get(scopeName) ?? {};
            if (typeof key === "string" && key.length > 0) {
                return Object.hasOwn(sectionValues, key) ? sectionValues[key] : null;
            }
            return { ...sectionValues };
        },
        async pluginRemoveConfigOption(targetPluginId, key, scope) {
            const scopeName = resolveConfigScopeName(targetPluginId, scope);
            const current = { ...(pluginConfigSections.get(scopeName) ?? {}) };
            if (typeof key === "string" && !FORBIDDEN_CONFIG_KEYS.has(key)) {
                delete current[key];
            }
            pluginConfigSections.set(scopeName, current);
            return current;
        },
        async pluginSetConfigOption(targetPluginId, key, value, scope) {
            const scopeName = resolveConfigScopeName(targetPluginId, scope);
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
        getPluginConfig,
        getSavedWorkspaceState,
        mountFileHandler,
        mountNomBlock,
        mountNomEntity,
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

function resolveConfigScopeName(targetPluginId, scopeOrSection) {
    if (
        scopeOrSection &&
        typeof scopeOrSection === "object" &&
        typeof scopeOrSection.name === "string"
    ) {
        const trimmedName = scopeOrSection.name.trim();
        if (trimmedName.length > 0) {
            return trimmedName;
        }
    }
    if (typeof scopeOrSection === "string") {
        const trimmed = scopeOrSection.trim();
        if (trimmed.length === 0 || trimmed === "config" || trimmed === targetPluginId) {
            return targetPluginId;
        }
        return trimmed.startsWith(`${targetPluginId}::`)
            ? trimmed
            : `${targetPluginId}::${trimmed}`;
    }
    return targetPluginId;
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
