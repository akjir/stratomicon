// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Self-contained sandbox plugin context factory assembling scoped RPC proxies for `bridge`,
 * `config`, `files`, `log`, `state`, `transport`, `systemFs`, `shell`, `.nom` handlers,
 * file handlers, and the frozen `context.ui` kit. Captures zero module-level bindings so
 * `createSandboxPluginContext.toString()` executes directly inside isolated
 * `<iframe sandbox="allow-scripts">` documents.
 */

/**
 * Builds the frozen plugin capability context and `.nom`/file-handler context builders for an
 * initialized sandbox session.
 * @param {{
 *   activeLocalOverlayServices: Set<any>,
 *   clipboardActionHandlers?: Map<string, Function>,
 *   commandHandlers?: Map<string, Function>,
 *   contextMenuHandlers?: Map<string, Function>,
 *   createWindowController: (rootElement: any, initialDrawerState: any) => any,
 *   documentObject: any,
 *   domAndTheme: { dom: any, helpers: any, theme: any },
 *   eventListeners: Map<string, Set<Function>>,
 *   flushDirtyStateProviders: () => void,
 *   initPayload: Record<string, any>,
 *   lifecycleSignal: AbortSignal,
 *   mountedCleanups: Array<() => void>,
 *   protocol: string,
 *   runtime: {
 *     activeClipboardCutState?: Readonly<ClipboardCutState>,
 *     activeClipboardInfo?: Readonly<Record<string, any>>,
 *     activeHostContextMenuOpen?: boolean,
 *     activeHostModalOpen?: boolean,
 *     activeRestoreWorkspaceState: boolean,
 *     activeSlotId: string | null,
 *     activeSurface: string,
 *     activeTheme: "dark" | "light",
 *     activeVaultEpoch: number,
 *     activeWindowController: any,
 *     activeWindowId: string | null,
 *     activeWorkspaceId: number,
 *     disposed: boolean,
 *     stateDirty: boolean,
 *     stateSaveTimerId: any,
 *   },
 *   runtimeModules: {
 *     createSandboxComponents: (domHelpers: any) => any,
 *     createSandboxInteractions: (deps: any) => { pointerDrag: any, selection: any, shortcuts: any },
 *     createSandboxOverlayService: (deps: any) => any,
 *     shellIcons?: Record<string, Array<readonly [string, Record<string, string>]>>,
 *   },
 *   sendRpcRequest: (method: string, params?: Record<string, any>) => Promise<any>,
 *   slotActionHandlers: Array<{ id: any, onClick: Function }>,
 *   slotActivateHandlers: Array<Function>,
 *   stateProviders: Array<any>,
 *   stateSaveDebounceMs: number,
 *   windowObject: any,
 *   windowOpenEntityHandlers: Array<Function>,
 *   windowOpenLinkHandlers?: Array<Function>,
 *   windowOpenSystemFileHandlers?: Array<Function>,
 *   windowOpenVaultFileHandlers: Array<Function>,
 * }} runtimeDeps Bound sandbox bootstrap state, RPC sender, and UI factory modules.
 */
export function createSandboxPluginContext(runtimeDeps) {
    const {
        activeLocalOverlayServices,
        clipboardActionHandlers = new Map(),
        commandHandlers = new Map(),
        contextMenuHandlers = new Map(),
        createWindowController,
        documentObject,
        domAndTheme,
        eventListeners,
        flushDirtyStateProviders,
        initPayload,
        lifecycleSignal,
        mountedCleanups,
        protocol,
        runtime,
        runtimeModules,
        sendRpcRequest,
        slotActionHandlers,
        slotActivateHandlers,
        stateProviders,
        stateSaveDebounceMs,
        windowObject,
        windowOpenEntityHandlers,
        windowOpenLinkHandlers = [],
        windowOpenSystemFileHandlers = [],
        windowOpenVaultFileHandlers,
    } = runtimeDeps;

    const pluginMeta = Object.freeze({ ...(initPayload.plugin ?? {}) });
    const pluginId = String(pluginMeta.id ?? "");
    const rootElement = documentObject?.getElementById?.("plugin-root") ?? documentObject?.body;

    const onLocal = (topic, handler) => {
        if (typeof topic !== "string" || typeof handler !== "function") {
            return () => {};
        }
        let bucket = eventListeners.get(topic);
        if (!bucket) {
            bucket = new Set();
            eventListeners.set(topic, bucket);
        }
        bucket.add(handler);
        const activeBucket = bucket;
        return () => activeBucket.delete(handler);
    };

    const runSurfaceMount = (mountFunction, mountArg) => {
        if (runtime.disposed || typeof mountFunction !== "function") {
            return () => {};
        }
        const cleanup = mountFunction(mountArg);
        let cleaned = false;
        const disposer = () => {
            if (cleaned) {
                return;
            }
            cleaned = true;
            const index = mountedCleanups.indexOf(disposer);
            if (index >= 0) {
                mountedCleanups.splice(index, 1);
            }
            if (typeof cleanup === "function") {
                cleanup();
            } else if (cleanup && typeof cleanup.dispose === "function") {
                cleanup.dispose();
            }
        };
        mountedCleanups.push(disposer);
        return disposer;
    };

    const matchesSlot = (surfaceKind, candidateId) => {
        if (runtime.activeSurface !== surfaceKind) {
            return false;
        }
        if (runtime.activeSlotId === null || candidateId === undefined) {
            return true;
        }
        return (
            candidateId === runtime.activeSlotId ||
            candidateId === `${pluginId}:${runtime.activeSlotId}` ||
            `${pluginId}:${candidateId}` === runtime.activeSlotId
        );
    };

    const bridge = Object.freeze({ on: onLocal, protocol, request: sendRpcRequest });

    const config = Object.freeze({
        get: (scope, key = null) => sendRpcRequest("config.get", { key, scope }),
        removeOption: (key, scope = null) => sendRpcRequest("config.removeOption", { key, scope }),
        setOption: (key, value, scope = null) =>
            sendRpcRequest("config.setOption", { key, scope, value }),
    });

    const files = Object.freeze({
        copyFolder: (sourceRelativePath, targetRelativePath) =>
            sendRpcRequest("files.copyFolder", { sourceRelativePath, targetRelativePath }),
        copyVaultFile: (sourceRelativePath, targetRelativePath) =>
            sendRpcRequest("files.copyVaultFile", { sourceRelativePath, targetRelativePath }),
        createBinaryVaultFile: (relativePath, bytesBase64 = "") =>
            sendRpcRequest("files.createBinaryVaultFile", { bytesBase64, relativePath }),
        createRawTextFile: (relativePath, content = "") =>
            sendRpcRequest("files.createRawTextFile", { content, relativePath }),
        deleteFolder: (relativePath, deleteOptions = {}) =>
            sendRpcRequest("files.deleteFolder", {
                recursive:
                    typeof deleteOptions === "boolean"
                        ? deleteOptions
                        : Boolean(deleteOptions?.recursive),
                relativePath,
            }),
        deleteVaultFile: (relativePath, expectedRevision = null) =>
            sendRpcRequest("files.deleteVaultFile", { expectedRevision, relativePath }),
        moveFolder: (oldRelativePath, newRelativePath) =>
            sendRpcRequest("files.moveFolder", { newRelativePath, oldRelativePath }),
        moveVaultFile: (oldRelativePath, newRelativePath, expectedRevision = null) =>
            sendRpcRequest("files.moveVaultFile", {
                expectedRevision,
                newRelativePath,
                oldRelativePath,
            }),
        renameFolder: (oldRelativePath, newName) =>
            sendRpcRequest("files.renameFolder", { newName, oldRelativePath }),
    });

    /**
     * @param {unknown} rawFields
     * @param {Record<string, unknown> | null} [baseFields]
     * @returns {Record<string, string>}
     */
    const normalizeSandboxLogFields = (rawFields, baseFields = null) => {
        const merged = {};
        const sources = [];
        if (baseFields && typeof baseFields === "object" && !Array.isArray(baseFields)) {
            sources.push(baseFields);
        }
        if (rawFields && typeof rawFields === "object" && !Array.isArray(rawFields)) {
            sources.push(rawFields);
        }
        let count = 0;
        for (const source of sources) {
            for (const key of Object.keys(source)) {
                const trimmed = String(key).trim();
                if (
                    trimmed.length === 0 ||
                    trimmed === "__proto__" ||
                    trimmed === "constructor" ||
                    trimmed === "prototype"
                ) {
                    continue;
                }
                const value = source[key];
                if (
                    value === undefined ||
                    typeof value === "function" ||
                    typeof value === "symbol"
                ) {
                    continue;
                }
                const boundedKey = trimmed.length > 64 ? trimmed.slice(0, 64) : trimmed;
                if (!Object.hasOwn(merged, boundedKey)) {
                    if (count >= 24) {
                        continue;
                    }
                    count += 1;
                }
                if (value === null) {
                    merged[boundedKey] = "null";
                } else if (typeof value === "boolean") {
                    merged[boundedKey] = value ? "true" : "false";
                } else if (typeof value === "number") {
                    merged[boundedKey] = Number.isFinite(value) ? String(value) : "null";
                } else if (typeof value === "string") {
                    merged[boundedKey] = value.length > 512 ? value.slice(0, 512) : value;
                } else if (Array.isArray(value)) {
                    merged[boundedKey] = `[array len=${value.length}]`;
                } else if (typeof value === "object") {
                    merged[boundedKey] = `{object keys=${Object.keys(value).length}}`;
                }
            }
        }
        return merged;
    };

    /**
     * @param {Record<string, unknown> | null} [baseFields]
     */
    const buildSandboxLogApi = (baseFields = null) => {
        const frozenBase = baseFields !== null ? normalizeSandboxLogFields(baseFields) : null;
        /**
         * @param {string} level
         * @param {string} event
         * @param {Record<string, unknown>} [fields]
         * @param {string | null} [message]
         */
        const emitLog = (level, event, fields = {}, message = null) =>
            sendRpcRequest("log.event", {
                event: String(event ?? "plugin.event"),
                fields: normalizeSandboxLogFields(fields, frozenBase),
                level: String(level ?? "info"),
                message: typeof message === "string" ? message : null,
            }).catch(() => ({ recorded: false }));
        const emitBatch = (entries) => {
            if (!Array.isArray(entries) || entries.length === 0) {
                return Promise.resolve({ droppedCount: 0, recordedCount: 0 });
            }
            const normalizedEntries = [];
            const limit = Math.min(entries.length, 32);
            for (let index = 0; index < limit; index += 1) {
                const entry = entries[index];
                if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
                    continue;
                }
                normalizedEntries.push({
                    event: String(entry.event ?? "plugin.event"),
                    fields: normalizeSandboxLogFields(entry.fields, frozenBase),
                    level: String(entry.level ?? "info"),
                    message: typeof entry.message === "string" ? entry.message : null,
                });
            }
            if (normalizedEntries.length === 0) {
                return Promise.resolve({ droppedCount: 0, recordedCount: 0 });
            }
            return sendRpcRequest("log.batch", { entries: normalizedEntries }).catch(() => ({
                droppedCount: normalizedEntries.length,
                recordedCount: 0,
            }));
        };
        return Object.freeze({
            batch: emitBatch,
            debug: (event, fields = {}, message = null) => emitLog("debug", event, fields, message),
            error: (event, fields = {}, message = null) => emitLog("error", event, fields, message),
            event: emitLog,
            info: (event, fields = {}, message = null) => emitLog("info", event, fields, message),
            warn: (event, fields = {}, message = null) => emitLog("warn", event, fields, message),
            withContext: (extraFields) =>
                buildSandboxLogApi(normalizeSandboxLogFields(extraFields, frozenBase)),
        });
    };
    const log = buildSandboxLogApi(null);

    const state = Object.freeze({
        clear: (expectedVaultEpoch = undefined) => {
            if (runtime.stateSaveTimerId !== null) {
                clearTimeout(runtime.stateSaveTimerId);
                runtime.stateSaveTimerId = null;
            }
            runtime.stateDirty = false;
            return sendRpcRequest("state.clear", {
                expectedVaultEpoch:
                    expectedVaultEpoch === undefined ? runtime.activeVaultEpoch : expectedVaultEpoch,
            }).then((result) => Boolean(result?.saved));
        },
        isEnabled: () => runtime.activeRestoreWorkspaceState,
        load: () => {
            if (runtime.disposed || !runtime.activeRestoreWorkspaceState) {
                return Promise.resolve(null);
            }
            return sendRpcRequest("state.load", {});
        },
        markDirty: () => {
            if (runtime.disposed || !runtime.activeRestoreWorkspaceState) {
                return;
            }
            runtime.activeWindowController?.markStateDirty?.();
            if (stateProviders.length === 0) {
                return;
            }
            runtime.stateDirty = true;
            if (runtime.stateSaveTimerId !== null) {
                clearTimeout(runtime.stateSaveTimerId);
            }
            const timerId = setTimeout(flushDirtyStateProviders, stateSaveDebounceMs);
            const timerHandle = /** @type {any} */ (timerId);
            if (typeof timerHandle?.unref === "function") {
                timerHandle.unref();
            }
            runtime.stateSaveTimerId = timerId;
        },
        registerProvider: (provider) => {
            if (
                !provider ||
                typeof provider.capture !== "function" ||
                typeof provider.restore !== "function"
            ) {
                return () => {};
            }
            stateProviders.push(provider);
            if (provider.autoRestore !== false && runtime.activeRestoreWorkspaceState) {
                void sendRpcRequest("state.load", {})
                    .then((entry) => {
                        if (
                            !runtime.disposed &&
                            runtime.activeRestoreWorkspaceState &&
                            stateProviders.includes(provider) &&
                            entry &&
                            typeof entry === "object" &&
                            "data" in entry
                        ) {
                            return provider.restore({
                                data: entry.data,
                                version: entry.version ?? 1,
                            });
                        }
                        return undefined;
                    })
                    .catch(() => {});
            }
            return () => {
                const idx = stateProviders.indexOf(provider);
                if (idx >= 0) {
                    stateProviders.splice(idx, 1);
                }
            };
        },
        runRestore: async () => {
            if (runtime.disposed || !runtime.activeRestoreWorkspaceState) {
                return false;
            }
            const entry = await sendRpcRequest("state.load", {});
            if (
                runtime.disposed ||
                !runtime.activeRestoreWorkspaceState ||
                !entry ||
                typeof entry !== "object" ||
                !("data" in entry)
            ) {
                return false;
            }
            for (const provider of [...stateProviders]) {
                if (runtime.disposed || !stateProviders.includes(provider)) {
                    continue;
                }
                await provider.restore({ data: entry.data, version: entry.version ?? 1 });
            }
            return true;
        },
        save: (data, rawSaveOptions = {}) => {
            if (runtime.disposed || !runtime.activeRestoreWorkspaceState) {
                return Promise.resolve(false);
            }
            const saveOptions = /** @type {Record<string, any>} */ (
                rawSaveOptions && typeof rawSaveOptions === "object" ? rawSaveOptions : {}
            );
            const resolvedEpoch =
                Object.hasOwn(saveOptions, "expectedVaultEpoch") &&
                saveOptions.expectedVaultEpoch !== undefined
                    ? saveOptions.expectedVaultEpoch
                    : runtime.activeVaultEpoch;
            return sendRpcRequest("state.save", {
                data,
                expectedVaultEpoch: resolvedEpoch,
                version:
                    Number.isSafeInteger(saveOptions.version) && saveOptions.version >= 1
                        ? saveOptions.version
                        : 1,
            }).then((result) => Boolean(result?.saved));
        },
    });

    const transport = Object.freeze({
        appendBlock: (request) => sendRpcRequest("transport.appendBlock", { request }),
        beginChangeGroup: (request) => sendRpcRequest("transport.beginChangeGroup", { request }),
        call: (command, args = {}) => sendRpcRequest("transport.call", { args, command }),
        cancelChangeGroup: (changeGroupId, reason = null) =>
            sendRpcRequest("transport.cancelChangeGroup", { changeGroupId, reason }),
        createBinaryVaultFile: (relativePath, bytesBase64 = "") =>
            sendRpcRequest("transport.createBinaryVaultFile", { bytesBase64, relativePath }),
        createEntity: (request) => sendRpcRequest("transport.createEntity", { request }),
        createFolder: (relativePath) => sendRpcRequest("transport.createFolder", { relativePath }),
        deleteBlock: (request) => sendRpcRequest("transport.deleteBlock", { request }),
        deleteEntity: (entityId, expectedRevision = null, changeGroupId = null) =>
            sendRpcRequest("transport.deleteEntity", {
                changeGroupId,
                entityId,
                expectedRevision,
            }),
        finishChangeGroup: (changeGroupId) =>
            sendRpcRequest("transport.finishChangeGroup", { changeGroupId }),
        getActiveSchema: () => sendRpcRequest("transport.getActiveSchema", {}),
        getChangeGroup: (changeGroupId) =>
            sendRpcRequest("transport.getChangeGroup", { changeGroupId }),
        getEntity: (entityId) => sendRpcRequest("transport.getEntity", { entityId }),
        getHistorySnapshot: (entryId) => sendRpcRequest("transport.getHistorySnapshot", { entryId }),
        getLinkGraph: (request = {}) => sendRpcRequest("transport.getLinkGraph", { request }),
        getSyncRulesFor: (relativePath) =>
            sendRpcRequest("transport.getSyncRulesFor", { relativePath }),
        getVaultSnapshot: () => sendRpcRequest("transport.getVaultSnapshot", {}),
        insertBlockAfter: (request) => sendRpcRequest("transport.insertBlockAfter", { request }),
        invokePluginCommand: (_ignored, command, payload = {}) =>
            sendRpcRequest("transport.invokePluginCommand", { command, payload }),
        kind: "plugin-bridge/1",
        listDocumentHistory: (request = {}) =>
            sendRpcRequest("transport.listDocumentHistory", { request }),
        listEntities: (filter = {}) => sendRpcRequest("transport.listEntities", { filter }),
        listEntitiesPage: (filter = {}) => sendRpcRequest("transport.listEntitiesPage", { filter }),
        listFolders: () => sendRpcRequest("transport.listFolders", {}),
        listVaultFiles: () => sendRpcRequest("transport.listVaultFiles", {}),
        listVaultFilesPage: (filter = {}) =>
            sendRpcRequest("transport.listVaultFilesPage", { filter }),
        moveBlock: (request) => sendRpcRequest("transport.moveBlock", { request }),
        moveEntity: (entityId, newRelativePath, expectedRevision = null, changeGroupId = null) =>
            sendRpcRequest("transport.moveEntity", {
                changeGroupId,
                entityId,
                expectedRevision,
                newRelativePath,
            }),
        openFileExternally: (relativePath) =>
            sendRpcRequest("transport.openFileExternally", { relativePath }),
        openVaultFile: (relativePath, mimeType = null) =>
            sendRpcRequest("transport.openVaultFile", { mimeType, relativePath }),
        pluginClearWorkspaceState: (_ignored, expectedVaultEpoch = null) =>
            sendRpcRequest("state.clear", { expectedVaultEpoch }),
        pluginGetConfig: (_ignored, scope, key = null) =>
            sendRpcRequest("config.get", { key, scope }),
        pluginGetWorkspaceState: () => sendRpcRequest("state.load", {}),
        pluginLogBatch: (_ignored, entries = []) => log.batch(entries),
        pluginLogEvent: (_ignored, level, event, fields = {}, message = null) =>
            sendRpcRequest("log.event", {
                event,
                fields: normalizeSandboxLogFields(fields),
                level,
                message,
            }),
        pluginRemoveConfigOption: (_ignored, key, scope = null) =>
            sendRpcRequest("config.removeOption", { key, scope }),
        pluginSaveWorkspaceState: (_ignored, version, data, expectedVaultEpoch = null) =>
            sendRpcRequest("state.save", { data, expectedVaultEpoch, version }),
        pluginSetConfigOption: (_ignored, key, value, scope = null) =>
            sendRpcRequest("config.setOption", { key, scope, value }),
        queryVault: (query = {}) => sendRpcRequest("transport.queryVault", { query }),
        readVaultFileBase64: (relativePath) =>
            sendRpcRequest("transport.readVaultFileBase64", { relativePath }),
        removeEntityField: (request) => sendRpcRequest("transport.removeEntityField", { request }),
        restoreDocumentVersion: (request) =>
            sendRpcRequest("transport.restoreDocumentVersion", { request }),
        saveEntity: (file, expectedRevision, changeGroupId = null) =>
            sendRpcRequest("transport.saveEntity", { changeGroupId, expectedRevision, file }),
        saveRawNom: (entityId, rawSource, expectedRevision, changeGroupId = null) =>
            sendRpcRequest("transport.saveRawNom", {
                changeGroupId,
                entityId,
                expectedRevision,
                rawSource,
            }),
        saveRawNomFile: (relativePath, rawSource, expectedRevision) =>
            sendRpcRequest("transport.saveRawNomFile", {
                expectedRevision,
                rawSource,
                relativePath,
            }),
        saveRawTextFile: (relativePath, content, expectedRevision) =>
            sendRpcRequest("transport.saveRawTextFile", {
                content,
                expectedRevision,
                relativePath,
            }),
        setEntityField: (request) => sendRpcRequest("transport.setEntityField", { request }),
        updateBlock: (request) => sendRpcRequest("transport.updateBlock", { request }),
        validateRawNom: (rawSource, relativePath = null) =>
            sendRpcRequest("transport.validateRawNom", { rawSource, relativePath }),
    });

    const SYSTEM_FS_WRAPPERS = {
        cancelJob: (jobId) => sendRpcRequest("systemFs.cancelJob", { jobId }),
        compressEntries: (paths, targetArchivePath, options = null) =>
            sendRpcRequest("systemFs.compressEntries", { options, paths, targetArchivePath }),
        copyEntries: (sourcePaths, targetDir, options = null) =>
            sendRpcRequest("systemFs.copyEntries", { options, sourcePaths, targetDir }),
        createDirectory: (parentPath, name) =>
            sendRpcRequest("systemFs.createDirectory", { name, parentPath }),
        createFile: (parentPath, name) =>
            sendRpcRequest("systemFs.createFile", { name, parentPath }),
        createSymlink: (parentPath, name, targetPath, options = null) =>
            sendRpcRequest("systemFs.createSymlink", { name, options, parentPath, targetPath }),
        deletePermanently: (paths, options = null) =>
            sendRpcRequest("systemFs.deletePermanently", { options, paths }),
        ejectDevice: (deviceId) => sendRpcRequest("systemFs.ejectDevice", { deviceId }),
        emptyTrash: () => sendRpcRequest("systemFs.emptyTrash", {}),
        extractArchive: (archivePath, targetDir, options = null) =>
            sendRpcRequest("systemFs.extractArchive", { archivePath, options, targetDir }),
        getCapabilities: () => sendRpcRequest("systemFs.getCapabilities", {}),
        getDiskSpace: (path) => sendRpcRequest("systemFs.getDiskSpace", { path }),
        listDevices: () => sendRpcRequest("systemFs.listDevices", {}),
        listDirectory: (path, options = null) =>
            sendRpcRequest("systemFs.listDirectory", { options, path }),
        listOpenWithApps: (path) => sendRpcRequest("systemFs.listOpenWithApps", { path }),
        listPlaces: () => sendRpcRequest("systemFs.listPlaces", {}),
        listRecents: (options = null) => sendRpcRequest("systemFs.listRecents", { options }),
        listTrash: () => sendRpcRequest("systemFs.listTrash", {}),
        measureDirectorySize: (path, options = null) =>
            sendRpcRequest("systemFs.measureDirectorySize", { options, path }),
        mountDevice: (deviceId) => sendRpcRequest("systemFs.mountDevice", { deviceId }),
        moveEntries: (sourcePaths, targetDir, options = null) =>
            sendRpcRequest("systemFs.moveEntries", { options, sourcePaths, targetDir }),
        onJobProgress: (handler) => onLocal("system-fs:job-progress", handler),
        openTerminal: (directoryPath) =>
            sendRpcRequest("systemFs.openTerminal", { directoryPath }),
        openWithApp: (path, appId = null) =>
            sendRpcRequest("systemFs.openWithApp", { appId, path }),
        renameEntry: (path, newName) => sendRpcRequest("systemFs.renameEntry", { newName, path }),
        restoreTrashEntries: (ids) => sendRpcRequest("systemFs.restoreTrashEntries", { ids }),
        searchDirectory: (rootPath, options = null) =>
            sendRpcRequest("systemFs.searchDirectory", { options, rootPath }),
        setDefaultApp: (path, appId) => sendRpcRequest("systemFs.setDefaultApp", { appId, path }),
        setExecutable: (path, executable) =>
            sendRpcRequest("systemFs.setExecutable", { executable: Boolean(executable), path }),
        setPermissions: (path, options) =>
            sendRpcRequest("systemFs.setPermissions", { options, path }),
        statPath: (path) => sendRpcRequest("systemFs.statPath", { path }),
        trashEntries: (paths) => sendRpcRequest("systemFs.trashEntries", { paths }),
        unmountDevice: (deviceId) => sendRpcRequest("systemFs.unmountDevice", { deviceId }),
        unwatchDevices: (watchId) => sendRpcRequest("systemFs.unwatchDevices", { watchId }),
        unwatchDirectory: (watchId) => sendRpcRequest("systemFs.unwatchDirectory", { watchId }),
        watchDevices: () => sendRpcRequest("systemFs.watchDevices", {}),
        watchDirectory: (path) => sendRpcRequest("systemFs.watchDirectory", { path }),
    };
    const hostEnabledSystemFsMethods = Array.isArray(initPayload.systemFsMethods)
        ? initPayload.systemFsMethods
        : ["getCapabilities"];
    const systemFsMethods = { getCapabilities: SYSTEM_FS_WRAPPERS.getCapabilities };
    for (const methodName of hostEnabledSystemFsMethods) {
        if (typeof methodName === "string" && Object.hasOwn(SYSTEM_FS_WRAPPERS, methodName)) {
            systemFsMethods[methodName] = SYSTEM_FS_WRAPPERS[methodName];
        }
    }
    const systemFs = Object.freeze(systemFsMethods);

    const createShellIconInSandbox = (iconName, extraClass = "") => {
        const iconMap = runtimeModules?.shellIcons ?? {};
        const shapes =
            typeof iconName === "string" && Object.hasOwn(iconMap, iconName)
                ? iconMap[iconName]
                : (iconMap.plug ?? []);
        return domAndTheme.dom.createSvgIcon(documentObject, shapes, {
            className: domAndTheme.helpers.composeClasses("ui-icon", extraClass),
            fill: "none",
            strokeWidth: "1.8",
            viewBox: "0 0 24 24",
        });
    };

    const registerSandboxedActionOrCommand = (spec, registerMethod, unregisterMethod) => {
        if (
            runtime.disposed ||
            !spec ||
            typeof spec !== "object" ||
            typeof spec.id !== "string" ||
            typeof spec.title !== "string" ||
            typeof spec.run !== "function"
        ) {
            return () => {};
        }
        const rawId = spec.id.trim();
        const title = spec.title.trim();
        if (rawId.length === 0 || !/^[a-z0-9:_-]+$/.test(rawId) || title.length === 0) {
            return () => {};
        }
        const commandId = rawId.length > 64 ? rawId.slice(0, 64) : rawId;
        /** @type {Record<string, unknown>} */
        const payload = { id: commandId, title: title.length > 80 ? title.slice(0, 80) : title };
        /** @type {ReadonlyArray<readonly [string, number]>} */
        const optionalCommandFields = [
            ["category", 40],
            ["description", 160],
            ["menuGroup", 32],
            ["shortLabel", 32],
            ["shortcut", 32],
        ];
        for (const [key, maxLen] of optionalCommandFields) {
            if (typeof spec[key] === "string" && spec[key].trim().length > 0) {
                const trimmed = spec[key].trim();
                payload[key] = trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
            }
        }
        if (typeof spec.danger === "boolean") {
            payload.danger = spec.danger;
        }
        if (typeof spec.menuOrder === "number" && Number.isFinite(spec.menuOrder)) {
            payload.menuOrder = Math.round(spec.menuOrder);
        }
        if (typeof spec.icon === "string" && spec.icon.trim().length > 0) {
            payload.icon = spec.icon.trim();
        }
        if (spec.routing === "focused_window" || spec.routing === "spawn_or_focus") {
            payload.routing = spec.routing;
        }
        if (typeof spec.windowTypeId === "string" && spec.windowTypeId.trim().length > 0) {
            const trimmedWindowTypeId = spec.windowTypeId.trim();
            payload.windowTypeId =
                trimmedWindowTypeId.length > 128
                    ? trimmedWindowTypeId.slice(0, 128)
                    : trimmedWindowTypeId;
        }
        if (Array.isArray(spec.contexts)) {
            const contexts = [];
            for (const rawContext of spec.contexts) {
                if (contexts.length >= 8) {
                    break;
                }
                if (typeof rawContext === "string" && rawContext.trim().length > 0) {
                    const trimmed = rawContext.trim();
                    contexts.push(trimmed.length > 64 ? trimmed.slice(0, 64) : trimmed);
                }
            }
            if (contexts.length > 0) {
                payload.contexts = contexts;
            }
        }
        if (spec.whenContext && typeof spec.whenContext === "object" && !Array.isArray(spec.whenContext)) {
            /** @type {Record<string, boolean | number | string>} */
            const whenContext = {};
            let count = 0;
            for (const key of Object.keys(spec.whenContext)) {
                if (count >= 8) {
                    break;
                }
                if (key === "__proto__" || key === "constructor" || key === "prototype") {
                    continue;
                }
                const value = spec.whenContext[key];
                if (typeof value === "boolean") {
                    whenContext[key] = value;
                    count += 1;
                } else if (typeof value === "number" && Number.isFinite(value)) {
                    whenContext[key] = value;
                    count += 1;
                } else if (typeof value === "string" && value.trim().length > 0) {
                    const trimmed = value.trim();
                    whenContext[key] = trimmed.length > 128 ? trimmed.slice(0, 128) : trimmed;
                    count += 1;
                }
            }
            if (count > 0) {
                payload.whenContext = whenContext;
            }
        }
        if (Array.isArray(spec.keywords)) {
            const keywords = [];
            for (const rawKeyword of spec.keywords) {
                if (keywords.length >= 8) {
                    break;
                }
                if (typeof rawKeyword === "string" && rawKeyword.trim().length > 0) {
                    const trimmed = rawKeyword.trim();
                    keywords.push(trimmed.length > 32 ? trimmed.slice(0, 32) : trimmed);
                }
            }
            if (keywords.length > 0) {
                payload.keywords = keywords;
            }
        }
        const runHandler = spec.run;
        commandHandlers.set(commandId, runHandler);
        void sendRpcRequest(registerMethod, payload).catch(() => {
            if (commandHandlers.get(commandId) === runHandler) {
                commandHandlers.delete(commandId);
            }
        });
        let removed = false;
        return () => {
            if (removed) {
                return;
            }
            removed = true;
            if (commandHandlers.get(commandId) === runHandler) {
                commandHandlers.delete(commandId);
                if (!runtime.disposed) {
                    void sendRpcRequest(unregisterMethod, { id: commandId }).catch(() => {});
                }
            }
        };
    };

    const clipboard = Object.freeze({
        clear: () => sendRpcRequest("shell.clipboard.clear", {}),
        consumeCut: (expectedItemId = null) =>
            sendRpcRequest("shell.clipboard.consumeCut", { expectedItemId }),
        executeAction: (actionId, surfaceContext = {}) =>
            sendRpcRequest("shell.clipboard.executeAction", { actionId, surfaceContext }),
        getCutState: () => runtime.activeClipboardCutState,
        getInfo: () => runtime.activeClipboardInfo,
        onCutStateChange: (handler) => {
            if (typeof handler !== "function") {
                return () => {};
            }
            return onLocal("clipboard:cut-changed", handler);
        },
        paste: (surfaceContext = {}) =>
            sendRpcRequest("shell.clipboard.paste", { surfaceContext }),
        read: () => sendRpcRequest("shell.clipboard.read", {}),
        registerAction: (spec) => {
            if (
                runtime.disposed ||
                !spec ||
                typeof spec !== "object" ||
                typeof spec.id !== "string" ||
                typeof spec.label !== "string" ||
                typeof spec.run !== "function"
            ) {
                return () => {};
            }
            const rawId = spec.id.trim();
            if (rawId.length === 0) {
                return () => {};
            }
            const scopedActionId = rawId.startsWith(`${pluginId}:`) ? rawId : `${pluginId}:${rawId}`;
            const payload = {
                accepts: Array.isArray(spec.accepts) ? spec.accepts : [],
                icon: typeof spec.icon === "string" ? spec.icon : null,
                id: rawId,
                label: spec.label,
                priority: Number.isFinite(spec.priority) ? spec.priority : 100,
                surfaces: Array.isArray(spec.surfaces) ? spec.surfaces : ["global"],
                whenHints:
                    spec.whenHints && typeof spec.whenHints === "object" ? spec.whenHints : null,
            };
            const runHandler = spec.run;
            clipboardActionHandlers.set(scopedActionId, runHandler);
            void sendRpcRequest("shell.clipboard.registerAction", payload).catch(() => {
                if (clipboardActionHandlers.get(scopedActionId) === runHandler) {
                    clipboardActionHandlers.delete(scopedActionId);
                }
            });
            let removed = false;
            return () => {
                if (removed) {
                    return;
                }
                removed = true;
                if (clipboardActionHandlers.get(scopedActionId) === runHandler) {
                    clipboardActionHandlers.delete(scopedActionId);
                    if (!runtime.disposed) {
                        void sendRpcRequest("shell.clipboard.unregisterAction", {
                            actionId: scopedActionId,
                        }).catch(() => {});
                    }
                }
            };
        },
        resolvePasteMenu: (surfaceContext = {}) =>
            sendRpcRequest("shell.clipboard.resolvePasteMenu", { surfaceContext }).then((items) =>
                Object.freeze(
                    (Array.isArray(items) ? items : []).map((item) =>
                        Object.freeze({
                            actionId: item.actionId,
                            icon: item.icon ?? null,
                            label: item.label,
                            priority: item.priority,
                            run: () =>
                                sendRpcRequest("shell.clipboard.executeAction", {
                                    actionId: item.actionId,
                                    surfaceContext,
                                }),
                        })
                    )
                )
            ),
        syncFromOs: () =>
            sendRpcRequest("shell.clipboard.syncFromOs", {}).then((info) => {
                if (info && typeof info === "object") {
                    runtime.activeClipboardInfo = Object.freeze({ ...info });
                }
                return runtime.activeClipboardInfo;
            }),
        write: (spec) =>
            sendRpcRequest("shell.clipboard.write", { spec }).then((info) => {
                if (info && typeof info === "object") {
                    runtime.activeClipboardInfo = Object.freeze({ ...info });
                    return runtime.activeClipboardInfo;
                }
                return null;
            }),
    });

    let nextContextMenuTokenSeq = 0;
    const MAX_SANDBOX_CONTEXT_MENU_ITEMS = 32;
    const MAX_SANDBOX_CONTEXT_MENU_DEPTH = 4;
    const DEFAULT_SANDBOX_MAX_TOP_LEVEL_ITEMS = 16;

    const isAnyLocalModalOpen = () => {
        for (const service of activeLocalOverlayServices) {
            if (typeof service?.isModalOpen === "function" && service.isModalOpen()) {
                return true;
            }
        }
        return false;
    };

    const budgetSandboxMenuItems = (rawItems, maxTopLevelOverride) => {
        const maxTopLevel =
            typeof maxTopLevelOverride === "number" && Number.isFinite(maxTopLevelOverride)
                ? Math.max(2, Math.min(MAX_SANDBOX_CONTEXT_MENU_ITEMS, Math.floor(maxTopLevelOverride)))
                : DEFAULT_SANDBOX_MAX_TOP_LEVEL_ITEMS;

        const normalizeList = (items) => {
            const cleaned = [];
            for (const item of items) {
                if (!item || typeof item !== "object") {
                    continue;
                }
                if (item.type === "separator") {
                    if (cleaned.length === 0 || cleaned[cleaned.length - 1].type === "separator") {
                        continue;
                    }
                    cleaned.push(item);
                    continue;
                }
                cleaned.push(item);
            }
            while (cleaned.length > 0 && cleaned[cleaned.length - 1].type === "separator") {
                cleaned.pop();
            }
            return cleaned;
        };

        const MAX_TRAVERSAL_DEPTH = 16;
        const MAX_TRAVERSAL_NODES = 512;
        const visitedArrays = new WeakSet();
        let visitedNodeCount = 0;

        const flattenAtDepth = (items, depth, rawDepth = 1) => {
            if (
                !Array.isArray(items) ||
                rawDepth > MAX_TRAVERSAL_DEPTH ||
                visitedArrays.has(items)
            ) {
                return [];
            }
            visitedArrays.add(items);
            const out = [];
            try {
                for (const entry of items) {
                    if (visitedNodeCount >= MAX_TRAVERSAL_NODES) {
                        break;
                    }
                    if (!entry || typeof entry !== "object") {
                        continue;
                    }
                    visitedNodeCount += 1;
                    if (entry.type === "separator") {
                        out.push({ type: "separator" });
                        continue;
                    }
                    if (Array.isArray(entry.children)) {
                        if (entry.children.length === 0) {
                            if (typeof entry.onSelect === "function") {
                                const leaf = { ...entry };
                                delete leaf.children;
                                out.push(leaf);
                            }
                            continue;
                        }
                        if (depth >= MAX_SANDBOX_CONTEXT_MENU_DEPTH) {
                            const flattened = flattenAtDepth(entry.children, depth, rawDepth + 1);
                            for (const child of flattened) {
                                if (child.type !== "separator") {
                                    out.push(child);
                                }
                            }
                            continue;
                        }
                        const nested = normalizeList(
                            flattenAtDepth(entry.children, depth + 1, rawDepth + 1)
                        );
                        if (nested.length === 0) {
                            continue;
                        }
                        out.push({ ...entry, children: nested });
                        continue;
                    }
                    out.push({ ...entry });
                }
            } finally {
                visitedArrays.delete(items);
            }
            return normalizeList(out);
        };

        const countTree = (items) => {
            let total = 0;
            for (const item of items) {
                total += 1;
                if (Array.isArray(item.children) && item.children.length > 0) {
                    total += countTree(item.children);
                }
            }
            return total;
        };

        const stripSeparators = (items) => {
            const out = [];
            for (const item of items) {
                if (item.type === "separator") {
                    continue;
                }
                if (Array.isArray(item.children) && item.children.length > 0) {
                    const stripped = stripSeparators(item.children);
                    if (stripped.length > 0) {
                        out.push({ ...item, children: stripped });
                    }
                } else {
                    out.push(item);
                }
            }
            return out;
        };

        let normalized = flattenAtDepth(rawItems, 1);
        if (countTree(normalized) > MAX_SANDBOX_CONTEXT_MENU_ITEMS) {
            normalized = stripSeparators(normalized);
        }
        if (normalized.length > maxTopLevel) {
            const directLimit = Math.max(1, maxTopLevel - 1);
            const leading = normalizeList(normalized.slice(0, directLimit));
            const overflowChildren = normalizeList(flattenAtDepth(normalized.slice(directLimit), 2));
            if (overflowChildren.length > 0) {
                const folded = [...leading, { children: overflowChildren, label: "More" }];
                normalized =
                    countTree(folded) > MAX_SANDBOX_CONTEXT_MENU_ITEMS
                        ? stripSeparators(folded)
                        : folded;
            }
        }
        return normalized;
    };

    const shell = Object.freeze({
        clipboard,
        closeSettings: () => sendRpcRequest("shell.closeSettings", {}),
        closeWindow: (windowId) => sendRpcRequest("shell.closeWindow", { windowId }),
        copyText: (text) => sendRpcRequest("shell.copyText", { text }),
        createIcon: createShellIconInSandbox,
        emit: (eventName, payload) => sendRpcRequest("shell.emit", { eventName, payload }),
        focusWindow: (windowId) => sendRpcRequest("shell.focusWindow", { windowId }),
        getFocusedWindowId: () => sendRpcRequest("shell.getFocusedWindowId", {}),
        getOpenWindows: () => sendRpcRequest("shell.getOpenWindows", {}),
        getPlatformCapabilities: () => sendRpcRequest("shell.getPlatformCapabilities", {}),
        getTheme: () => runtime.activeTheme,
        getVaultEpoch: () => runtime.activeVaultEpoch,
        getVaultSnapshot: () => sendRpcRequest("shell.getVaultSnapshot", {}),
        isContextMenuOpen: () => Boolean(runtime.activeHostContextMenuOpen),
        isModalOpen: () => Boolean(runtime.activeHostModalOpen || isAnyLocalModalOpen()),
        mountWindowSlot: (slotId, mountOrOptions) => {
            if (typeof slotId !== "string" || slotId.trim().length === 0) {
                return () => {};
            }
            const trimmedSlotId = slotId.trim();
            if (!matchesSlot("window", trimmedSlotId)) {
                return () => {};
            }
            const options =
                typeof mountOrOptions === "function"
                    ? { mount: mountOrOptions }
                    : mountOrOptions &&
                        typeof mountOrOptions === "object" &&
                        !Array.isArray(mountOrOptions)
                      ? mountOrOptions
                      : null;
            if (options === null || typeof options.mount !== "function") {
                return () => {};
            }
            if (runtime.activeWindowController === null && rootElement) {
                runtime.activeWindowController = createWindowController(
                    rootElement,
                    initPayload.initialDrawerState ?? null
                );
            }
            const openEntityHandler =
                typeof options.onOpenEntity === "function" ? options.onOpenEntity : null;
            if (openEntityHandler !== null) {
                windowOpenEntityHandlers.push(openEntityHandler);
            }
            const openLinkHandler =
                typeof options.onOpenLink === "function" ? options.onOpenLink : null;
            if (openLinkHandler !== null) {
                windowOpenLinkHandlers.push(openLinkHandler);
            }
            const openSystemFileHandler =
                typeof options.onOpenSystemFile === "function" ? options.onOpenSystemFile : null;
            if (openSystemFileHandler !== null) {
                windowOpenSystemFileHandlers.push(openSystemFileHandler);
            }
            const openVaultFileHandler =
                typeof options.onOpenVaultFile === "function" ? options.onOpenVaultFile : null;
            if (openVaultFileHandler !== null) {
                windowOpenVaultFileHandlers.push(openVaultFileHandler);
            }
            const controller = runtime.activeWindowController;
            const windowContext = Object.freeze({
                container: controller?.surface ?? rootElement,
                launchParams: initPayload.launchParams ?? null,
                restoredState: initPayload.restoredState ?? null,
                signal: lifecycleSignal,
                windowId: runtime.activeWindowId,
                windowShell: controller?.windowShellApi ?? null,
                workspaceId: runtime.activeWorkspaceId,
            });
            const disposeMount = runSurfaceMount(options.mount, windowContext);
            let removed = false;
            return () => {
                if (removed) {
                    return;
                }
                removed = true;
                if (openEntityHandler !== null) {
                    const idx = windowOpenEntityHandlers.indexOf(openEntityHandler);
                    if (idx >= 0) {
                        windowOpenEntityHandlers.splice(idx, 1);
                    }
                }
                if (openLinkHandler !== null) {
                    const idx = windowOpenLinkHandlers.indexOf(openLinkHandler);
                    if (idx >= 0) {
                        windowOpenLinkHandlers.splice(idx, 1);
                    }
                }
                if (openSystemFileHandler !== null) {
                    const idx = windowOpenSystemFileHandlers.indexOf(openSystemFileHandler);
                    if (idx >= 0) {
                        windowOpenSystemFileHandlers.splice(idx, 1);
                    }
                }
                if (openVaultFileHandler !== null) {
                    const idx = windowOpenVaultFileHandlers.indexOf(openVaultFileHandler);
                    if (idx >= 0) {
                        windowOpenVaultFileHandlers.splice(idx, 1);
                    }
                }
                disposeMount();
            };
        },
        notify: (message, tone = "info") => sendRpcRequest("shell.notify", { message, tone }),
        on: onLocal,
        openContextMenu: (spec) => {
            if (!spec || typeof spec !== "object") {
                return Promise.resolve(false);
            }
            contextMenuHandlers.clear();
            const budget = { count: 0 };
            /** @type {Array<string>} */
            const registeredTokens = [];
            const budgetedItems = Array.isArray(spec.items)
                ? budgetSandboxMenuItems(spec.items, spec.maxTopLevelItems)
                : [];
            const serializeMenuItems = (rawItems, depth) => {
                if (!Array.isArray(rawItems) || depth > MAX_SANDBOX_CONTEXT_MENU_DEPTH) {
                    return [];
                }
                const out = [];
                for (const entry of rawItems) {
                    if (
                        budget.count >= MAX_SANDBOX_CONTEXT_MENU_ITEMS ||
                        !entry ||
                        typeof entry !== "object"
                    ) {
                        continue;
                    }
                    if (entry.type === "separator") {
                        budget.count += 1;
                        out.push({ type: "separator" });
                        continue;
                    }
                    budget.count += 1;
                    /** @type {Record<string, unknown>} */
                    const projected = {
                        checked: Boolean(entry.checked),
                        danger: Boolean(entry.danger),
                        disabled: Boolean(entry.disabled),
                        label: typeof entry.label === "string" ? entry.label : "",
                    };
                    if (typeof entry.actionId === "string" && entry.actionId.length > 0) {
                        projected.actionId = entry.actionId;
                    }
                    if (typeof entry.icon === "string" && entry.icon.length > 0) {
                        projected.icon = entry.icon;
                    }
                    if (typeof entry.shortLabel === "string" && entry.shortLabel.length > 0) {
                        projected.shortLabel = entry.shortLabel;
                    }
                    if (typeof entry.shortcut === "string" && entry.shortcut.length > 0) {
                        projected.shortcut = entry.shortcut;
                    }
                    if (
                        Array.isArray(entry.children) &&
                        entry.children.length > 0 &&
                        depth < MAX_SANDBOX_CONTEXT_MENU_DEPTH
                    ) {
                        projected.children = serializeMenuItems(entry.children, depth + 1);
                    } else if (typeof entry.onSelect === "function") {
                        nextContextMenuTokenSeq += 1;
                        const token = `cm-${nextContextMenuTokenSeq}`;
                        contextMenuHandlers.set(token, entry.onSelect);
                        registeredTokens.push(token);
                        projected.selectToken = token;
                    }
                    out.push(projected);
                }
                return out;
            };
            const rawTrigger = spec.trigger && typeof spec.trigger === "object" ? spec.trigger : null;
            const projectedTrigger =
                rawTrigger !== null
                    ? {
                          altKey: Boolean(rawTrigger.altKey),
                          buttons:
                              typeof rawTrigger.buttons === "number" &&
                              Number.isFinite(rawTrigger.buttons)
                                  ? rawTrigger.buttons
                                  : null,
                          ctrlKey: Boolean(rawTrigger.ctrlKey),
                          metaKey: Boolean(rawTrigger.metaKey),
                          shiftKey: Boolean(rawTrigger.shiftKey),
                          source:
                              typeof rawTrigger.source === "string"
                                  ? rawTrigger.source
                                  : rawTrigger.type === "keydown"
                                    ? "keyboard"
                                    : rawTrigger.type === "contextmenu"
                                      ? "contextmenu"
                                      : "pointer",
                      }
                    : null;
            return sendRpcRequest("shell.openContextMenu", {
                clientX: Number.isFinite(spec.clientX) ? spec.clientX : 0,
                clientY: Number.isFinite(spec.clientY) ? spec.clientY : 0,
                context: spec.context ?? null,
                includeGlobal: Boolean(spec.includeGlobal),
                items: serializeMenuItems(budgetedItems, 1),
                trigger: projectedTrigger,
            }).catch((error) => {
                for (const token of registeredTokens) {
                    contextMenuHandlers.delete(token);
                }
                throw error;
            });
        },
        openEntity: (entityId, blockId = null, options = {}) =>
            sendRpcRequest("shell.openEntity", { blockId, entityId, options }),
        openExternalLink: (kind, target, options = {}) =>
            sendRpcRequest("shell.openExternalLink", { kind, options, target }),
        openSettings: (tabId) => sendRpcRequest("shell.openSettings", { tabId }),
        openSystemFile: (absolutePath, options = {}) =>
            sendRpcRequest("shell.openSystemFile", { absolutePath, options }),
        openVaultFile: (relativePath, options = {}) =>
            sendRpcRequest("shell.openVaultFile", { options, relativePath }),
        registerAction: (spec) => registerSandboxedActionOrCommand(spec, "shell.registerAction", "shell.unregisterAction"),
        registerCommand: (spec) => registerSandboxedActionOrCommand(spec, "shell.registerCommand", "shell.unregisterCommand"),
        registerRibbonAction: (spec) => {
            if (typeof spec?.onClick !== "function") {
                return () => {};
            }
            const entry = { id: spec.id, onClick: spec.onClick };
            slotActionHandlers.push(entry);
            let removed = false;
            return () => {
                if (removed) {
                    return;
                }
                removed = true;
                const index = slotActionHandlers.indexOf(entry);
                if (index >= 0) {
                    slotActionHandlers.splice(index, 1);
                }
            };
        },
        registerSettingsSection: (spec) => {
            if (!matchesSlot("settings", spec?.id)) {
                return () => {};
            }
            const activateHandler = typeof spec?.onActivate === "function" ? spec.onActivate : null;
            if (activateHandler !== null) {
                slotActivateHandlers.push(activateHandler);
            }
            const disposeMount = runSurfaceMount(spec?.mount, rootElement);
            let removed = false;
            return () => {
                if (removed) {
                    return;
                }
                removed = true;
                if (activateHandler !== null) {
                    const index = slotActivateHandlers.indexOf(activateHandler);
                    if (index >= 0) {
                        slotActivateHandlers.splice(index, 1);
                    }
                }
                disposeMount();
            };
        },
        registerTopBarStatusItem: (spec) =>
            matchesSlot("top_bar", spec?.id) ? runSurfaceMount(spec?.mount, rootElement) : () => {},
        showConfirm: (spec) => {
            /** @type {Record<string, unknown>} */
            const projected = {};
            if (spec && typeof spec === "object") {
                if (typeof spec.body === "string") {
                    projected.body = spec.body;
                }
                if (typeof spec.cancelLabel === "string") {
                    projected.cancelLabel = spec.cancelLabel;
                }
                if (spec.confirmDanger !== undefined) {
                    projected.confirmDanger = Boolean(spec.confirmDanger);
                }
                if (typeof spec.confirmLabel === "string") {
                    projected.confirmLabel = spec.confirmLabel;
                }
                if (typeof spec.title === "string" || typeof spec.title === "number") {
                    projected.title = String(spec.title);
                }
            }
            return sendRpcRequest("shell.showConfirm", projected);
        },
        showPrompt: (spec) => {
            /** @type {Record<string, unknown>} */
            const projected = {};
            if (spec && typeof spec === "object") {
                if (typeof spec.confirmLabel === "string") {
                    projected.confirmLabel = spec.confirmLabel;
                }
                if (typeof spec.defaultValue === "string") {
                    projected.defaultValue = spec.defaultValue;
                }
                if (typeof spec.label === "string") {
                    projected.label = spec.label;
                }
                if (typeof spec.placeholder === "string") {
                    projected.placeholder = spec.placeholder;
                }
                if (spec.selectStem !== undefined) {
                    projected.selectStem = Boolean(spec.selectStem);
                }
                if (typeof spec.title === "string" || typeof spec.title === "number") {
                    projected.title = String(spec.title);
                }
            }
            return sendRpcRequest("shell.showPrompt", projected);
        },
        spawnWindow: (typeId, options = {}) =>
            sendRpcRequest("shell.spawnWindow", { options, typeId }),
    });

    const components = runtimeModules.createSandboxComponents(domAndTheme.helpers);
    const overlays = runtimeModules.createSandboxOverlayService({
        activeLocalOverlayServices,
        defaultShell: initPayload.hasShellApi ? shell : null,
        documentObject,
        domHelpers: domAndTheme.helpers,
        windowObject,
    });
    const { pointerDrag, selection, shortcuts } = runtimeModules.createSandboxInteractions({
        defaultShell: initPayload.hasShellApi ? shell : null,
        documentObject,
        domHelpers: domAndTheme.helpers,
        windowObject,
    });
    const ui = Object.freeze({
        components,
        dom: domAndTheme.dom,
        overlays,
        pointerDrag,
        selection,
        shortcuts,
        theme: domAndTheme.theme,
        version: "1.0.0",
    });

    /** @type {Set<string>} */
    const activeSandboxBlobUrls = new Set();
    /** @type {Set<{ dispose: () => void, isRestorableOnVisibility: () => boolean, restoreIfTrimmed: () => void, trimMemory: () => void }>} */
    const activeSandboxThumbnailBindings = new Set();
    /** @type {(() => void) | null} */
    let sandboxVisibilityCleanup = null;

    const isSandboxThumbnailVisibleForRestore = (imageElement) => {
        if (!imageElement || imageElement.isConnected === false) {
            return false;
        }
        let current = /** @type {any} */ (imageElement);
        while (current !== null && current !== undefined) {
            const hasAttr = typeof current.getAttribute === "function";
            if (
                current.hidden ||
                current.inert ||
                (hasAttr &&
                    (current.getAttribute("hidden") !== null ||
                        current.getAttribute("inert") !== null ||
                        current.getAttribute("aria-hidden") === "true")) ||
                current.classList?.contains?.("is-hidden-tile")
            ) {
                return false;
            }
            current = current.parentNode ?? null;
        }
        return true;
    };

    const ensureSandboxVisibilityListener = () => {
        if (
            sandboxVisibilityCleanup !== null ||
            typeof documentObject?.addEventListener !== "function"
        ) {
            return;
        }
        const onVisibilityChange = () => {
            if (documentObject.visibilityState !== "visible") {
                return;
            }
            for (const entry of [...activeSandboxThumbnailBindings]) {
                if (!entry.isRestorableOnVisibility()) {
                    continue;
                }
                try {
                    entry.restoreIfTrimmed();
                } catch {
                    // Isolate individual sandbox thumbnail restore errors.
                }
            }
        };
        documentObject.addEventListener("visibilitychange", onVisibilityChange);
        sandboxVisibilityCleanup = () => {
            documentObject.removeEventListener?.("visibilitychange", onVisibilityChange);
        };
    };

    const releaseSandboxVisibilityListenerIfUnused = () => {
        if (activeSandboxThumbnailBindings.size === 0 && sandboxVisibilityCleanup !== null) {
            const cleanup = sandboxVisibilityCleanup;
            sandboxVisibilityCleanup = null;
            cleanup();
        }
    };

    const revokeSandboxBlobUrl = (blobUrl) => {
        if (!activeSandboxBlobUrls.has(blobUrl)) {
            return;
        }
        activeSandboxBlobUrls.delete(blobUrl);
        try {
            windowObject?.URL?.revokeObjectURL?.(blobUrl);
        } catch {
            // Ignore already-revoked object URLs during sandbox teardown.
        }
    };
    mountedCleanups.push(() => {
        for (const entry of [...activeSandboxThumbnailBindings]) {
            try {
                entry.dispose();
            } catch {
                // Isolate individual sandbox binding cleanup errors.
            }
        }
        activeSandboxThumbnailBindings.clear();
        releaseSandboxVisibilityListenerIfUnused();
        for (const blobUrl of [...activeSandboxBlobUrls]) {
            revokeSandboxBlobUrl(blobUrl);
        }
    });

    const normalizeSandboxCacheBustToken = (rawToken) => {
        if (typeof rawToken === "number") {
            return Number.isFinite(rawToken) ? rawToken : null;
        }
        if (typeof rawToken === "string") {
            const trimmed = rawToken.trim();
            if (trimmed.length === 0) {
                return null;
            }
            return trimmed.length > 128 ? trimmed.slice(0, 128) : trimmed;
        }
        return null;
    };

    const decodeSandboxBase64 = (rawBase64) => {
        const atobFunction = windowObject?.atob ?? globalThis.atob;
        if (typeof atobFunction !== "function") {
            return new Uint8Array(0);
        }
        const binary = atobFunction(rawBase64);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
            bytes[index] = binary.charCodeAt(index);
        }
        return bytes;
    };

    const requestSandboxThumbnail = async (requestOptions) => {
        const signal = requestOptions?.signal ?? null;
        if (signal?.aborted) {
            const abortError = new Error("Thumbnail request was aborted.");
            /** @type {any} */ (abortError).code = "aborted";
            throw abortError;
        }
        const cacheBustToken = normalizeSandboxCacheBustToken(requestOptions?.cacheBustToken);
        /** @type {Record<string, unknown>} */
        const rpcParams = {
            preserveAnimation: Boolean(requestOptions?.preserveAnimation),
            size: requestOptions?.size ?? "md",
            target: requestOptions?.target ?? null,
        };
        if (cacheBustToken !== null) {
            rpcParams.cacheBustToken = cacheBustToken;
        }
        const response = await sendRpcRequest("thumbnails.request", rpcParams);
        if (runtime.disposed) {
            const unloadedError = new Error("Plugin sandbox is disposed.");
            /** @type {any} */ (unloadedError).code = "plugin_unloaded";
            throw unloadedError;
        }
        if (signal?.aborted) {
            const abortError = new Error("Thumbnail request was aborted.");
            /** @type {any} */ (abortError).code = "aborted";
            throw abortError;
        }
        if (!response || response.status === "unsupported") {
            return Object.freeze({
                animated: Boolean(response?.animated),
                mimeType: String(response?.mimeType ?? "application/octet-stream"),
                status: "unsupported",
            });
        }
        const contentType = String(response.contentType ?? "image/png");
        const BlobCtor = windowObject?.Blob ?? globalThis.Blob;
        const createObjectURL = windowObject?.URL?.createObjectURL;
        let url = `data:${contentType};base64,${String(response.bytesBase64 ?? "")}`;
        let release = () => {};
        if (typeof BlobCtor === "function" && typeof createObjectURL === "function") {
            const blob = new BlobCtor([decodeSandboxBase64(String(response.bytesBase64 ?? ""))], {
                type: contentType,
            });
            url = createObjectURL.call(windowObject.URL, blob);
            activeSandboxBlobUrls.add(url);
            const trackedUrl = url;
            release = () => revokeSandboxBlobUrl(trackedUrl);
        }
        return Object.freeze({
            animated: Boolean(response.animated),
            cacheHit: Boolean(response.cacheHit),
            contentType,
            etag: String(response.etag ?? ""),
            height: Number(response.height ?? 0),
            providerId: String(response.providerId ?? ""),
            release,
            sourceHeight: response.sourceHeight ?? null,
            sourceWidth: response.sourceWidth ?? null,
            status: "ready",
            url,
            width: Number(response.width ?? 0),
        });
    };

    const bindSandboxThumbnailImage = (imageElement, initialOptions) => {
        if (runtime.disposed) {
            return {
                dispose() {},
                reload() {},
                restoreIfTrimmed() {},
                trimMemory() {},
            };
        }
        let currentOptions = initialOptions;
        let disposed = false;
        let generation = 0;
        /** @type {(() => void) | null} */
        let activeRelease = null;
        /** @type {IntersectionObserver | null} */
        let observer = null;
        let loadScheduled = false;
        let trimmed = false;

        const clearRelease = () => {
            if (activeRelease !== null) {
                const releaseCallback = activeRelease;
                activeRelease = null;
                releaseCallback();
            }
        };

        const disconnectObserver = () => {
            if (observer !== null) {
                try {
                    observer.disconnect();
                } catch {
                    // Ignore observer teardown errors.
                }
                observer = null;
            }
        };

        const runLoad = async (loadGeneration) => {
            if (disposed || trimmed || runtime.disposed || loadGeneration !== generation) {
                return;
            }
            imageElement.setAttribute("data-thumbnail-state", "loading");
            imageElement.removeAttribute("data-thumbnail-error-code");
            try {
                const result = await requestSandboxThumbnail({
                    cacheBustToken: currentOptions?.cacheBustToken ?? null,
                    preserveAnimation: Boolean(currentOptions?.preserveAnimation),
                    signal: currentOptions?.signal ?? null,
                    size: currentOptions?.size ?? "md",
                    target: currentOptions?.target,
                });
                if (disposed || trimmed || runtime.disposed || loadGeneration !== generation) {
                    if (result.status === "ready") {
                        result.release();
                    }
                    return;
                }
                if (result.status === "unsupported") {
                    clearRelease();
                    imageElement.removeAttribute("src");
                    imageElement.setAttribute("data-thumbnail-state", "unsupported");
                    imageElement.setAttribute(
                        "data-thumbnail-animated",
                        result.animated ? "true" : "false"
                    );
                    currentOptions?.onUnsupported?.(result);
                    return;
                }
                clearRelease();
                activeRelease = result.release;
                imageElement.setAttribute("data-thumbnail-state", "ready");
                imageElement.setAttribute(
                    "data-thumbnail-animated",
                    result.animated ? "true" : "false"
                );
                imageElement.setAttribute("data-thumbnail-provider", result.providerId);
                imageElement.src = result.url;
                currentOptions?.onLoaded?.(result);
            } catch (error) {
                if (disposed || trimmed || runtime.disposed || loadGeneration !== generation) {
                    return;
                }
                clearRelease();
                imageElement.removeAttribute("src");
                const code = typeof error?.code === "string" ? error.code : "thumbnail_load_failed";
                imageElement.setAttribute("data-thumbnail-state", "error");
                imageElement.setAttribute("data-thumbnail-error-code", code);
                currentOptions?.onError?.(error);
            }
        };

        const schedule = () => {
            if (disposed || trimmed || runtime.disposed || !currentOptions?.target) {
                return;
            }
            const loadGeneration = ++generation;
            disconnectObserver();
            loadScheduled = true;
            const ObserverCtor = windowObject?.IntersectionObserver;
            if (currentOptions?.lazy !== false && typeof ObserverCtor === "function") {
                const nextObserver = new ObserverCtor(
                    (entries) => {
                        if (disposed || trimmed || loadGeneration !== generation) {
                            return;
                        }
                        if (entries.some((entry) => entry.isIntersecting)) {
                            disconnectObserver();
                            void runLoad(loadGeneration);
                        }
                    },
                    { rootMargin: "200px" }
                );
                observer = nextObserver;
                nextObserver.observe(imageElement);
                return;
            }
            void runLoad(loadGeneration);
        };

        const restoreIfTrimmed = () => {
            if (!disposed && trimmed) {
                trimmed = false;
                if (loadScheduled) {
                    schedule();
                }
            }
        };

        const trimMemory = () => {
            if (disposed || trimmed) {
                return;
            }
            trimmed = true;
            generation += 1;
            disconnectObserver();
            clearRelease();
            imageElement.removeAttribute("src");
        };

        /** @type {{ dispose: () => void, isRestorableOnVisibility: () => boolean, restoreIfTrimmed: () => void, trimMemory: () => void }} */
        const registryEntry = {
            dispose() {
                disposeBinding();
            },
            isRestorableOnVisibility() {
                return isSandboxThumbnailVisibleForRestore(imageElement);
            },
            restoreIfTrimmed,
            trimMemory,
        };

        const disposeBinding = () => {
            if (disposed) {
                return;
            }
            disposed = true;
            generation += 1;
            disconnectObserver();
            clearRelease();
            imageElement.removeAttribute("src");
            activeSandboxThumbnailBindings.delete(registryEntry);
            releaseSandboxVisibilityListenerIfUnused();
        };
        activeSandboxThumbnailBindings.add(registryEntry);
        ensureSandboxVisibilityListener();
        schedule();

        return {
            dispose: disposeBinding,
            reload(nextOptions) {
                if (disposed) {
                    return;
                }
                if (nextOptions && typeof nextOptions === "object") {
                    currentOptions = { ...currentOptions, ...nextOptions };
                }
                trimmed = false;
                schedule();
            },
            restoreIfTrimmed,
            trimMemory,
        };
    };

    const trimSandboxThumbnailsMemory = () => {
        for (const entry of [...activeSandboxThumbnailBindings]) {
            try {
                entry.trimMemory();
            } catch {
                // Isolate individual sandbox binding trim errors.
            }
        }
    };

    const previews = Object.freeze({
        inspect: (request) =>
            sendRpcRequest("previews.inspect", { target: request?.target ?? request ?? null }),
    });

    const thumbnails = Object.freeze({
        bindImage: bindSandboxThumbnailImage,
        request: requestSandboxThumbnail,
        trimMemory: trimSandboxThumbnailsMemory,
    });

    const sandboxContext = Object.freeze({
        bridge,
        config,
        documentObject,
        files,
        globalObject: windowObject,
        log,
        plugin: pluginMeta,
        pluginId,
        previews,
        shell,
        signal: lifecycleSignal,
        state,
        systemFs,
        thumbnails,
        transport,
        ui,
    });

    const buildNomContextProxy = (nomSnapshot) =>
        Object.freeze({
            ...(nomSnapshot ?? {}),
            createIcon: createShellIconInSandbox,
            onCancelInline: () => sendRpcRequest("nom.cancelInline", {}),
            onCommitInline: () => sendRpcRequest("nom.commitInline", {}),
            onDirtyChange: () => sendRpcRequest("nom.dirtyChange", {}),
            onInputBlock: (block) => sendRpcRequest("nom.inputBlock", { block }),
            onInputFile: (file) => sendRpcRequest("nom.inputFile", { file }),
            onMutateBlock: (block) => sendRpcRequest("nom.mutateBlock", { block }),
            onMutateFile: (file) => sendRpcRequest("nom.mutateFile", { file }),
            onNavigateEntity: (entityId, blockPath = null) =>
                sendRpcRequest("nom.navigateEntity", { blockPath, entityId }),
            onOpenExternalLink: (kind, target, options = {}) =>
                sendRpcRequest("nom.openExternalLink", { kind, options, target }),
            onRegisterCardChrome: (chrome) => sendRpcRequest("nom.registerCardChrome", { chrome }),
            onRegisterCommitMode: (mode) => sendRpcRequest("nom.registerCommitMode", { mode }),
            onRegisterFocusTarget: (element) => {
                if (
                    !runtime.disposed &&
                    nomSnapshot?.isEditing &&
                    element &&
                    typeof element.focus === "function"
                ) {
                    queueMicrotask(() => {
                        if (!runtime.disposed && element.isConnected !== false) {
                            element.focus();
                        }
                    });
                }
            },
            onStartEdit: (focusHint = null) => sendRpcRequest("nom.startEdit", { focusHint }),
            reportHeight: (heightPx) => sendRpcRequest("nom.reportHeight", { heightPx }),
        });

    const buildNomBaseContext = () =>
        Object.freeze({
            clipboard: sandboxContext.shell.clipboard,
            config: sandboxContext.config,
            handler: Object.freeze({ ...(initPayload.handler ?? {}) }),
            log: sandboxContext.log,
            pluginId: sandboxContext.pluginId,
            previews: sandboxContext.previews,
            resolveAssetUrl: () => null,
            signal: sandboxContext.signal,
            thumbnails: sandboxContext.thumbnails,
            transport: sandboxContext.transport,
            ui: sandboxContext.ui,
        });

    const buildFileHandlerContext = () =>
        Object.freeze({
            config: sandboxContext.config,
            file: Object.freeze({ ...(initPayload.fileContext?.file ?? {}) }),
            handler: Object.freeze({ ...(initPayload.fileContext?.handler ?? {}) }),
            hasWasm: Boolean(initPayload.fileContext?.hasWasm),
            log: sandboxContext.log,
            openExternally: () => sendRpcRequest("file.openExternally", {}),
            pluginId: sandboxContext.pluginId,
            previews: sandboxContext.previews,
            signal: sandboxContext.signal,
            syncRules: initPayload.fileContext?.syncRules ?? null,
            thumbnails: sandboxContext.thumbnails,
            transport: sandboxContext.transport,
            ui: sandboxContext.ui,
            wasmEnabled: Boolean(initPayload.fileContext?.wasmEnabled),
        });

    return {
        buildFileHandlerContext,
        buildNomBaseContext,
        buildNomContextProxy,
        sandboxContext,
    };
}
