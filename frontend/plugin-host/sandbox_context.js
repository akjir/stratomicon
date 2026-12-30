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
 *     getThumbnailDiagnostics?: (() => { thumbnailBlobUrls: number, thumbnailPoolEntries: number }) | null,
 *     stateDirty: boolean,
 *     stateSaveTimerId: any,
 *     trimThumbnailsMemory?: (() => void) | null,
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

    const SANDBOX_PUBLIC_CONFIG_MODULES = new Set(["editor", "global"]);
    const SANDBOX_CONFIG_SECTION_SUFFIX_PATTERN = /^[a-z][a-z0-9-]{0,29}$/;
    const SANDBOX_CONFIG_MODULE_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
    const SANDBOX_MAX_CONFIG_FREEZE_DEPTH = 8;
    const pluginPermissionsSet = new Set(
        Array.isArray(pluginMeta.permissions) ? pluginMeta.permissions : []
    );

    const makeSandboxConfigError = (code, message) => Object.assign(new Error(message), { code });

    const cloneAndFreezeSandboxConfigValue = (value, depth = 0) => {
        if (value === null || typeof value !== "object" || depth > SANDBOX_MAX_CONFIG_FREEZE_DEPTH) {
            return value;
        }
        if (Array.isArray(value)) {
            return Object.freeze(
                value.map((entry) => cloneAndFreezeSandboxConfigValue(entry, depth + 1))
            );
        }
        /** @type {Record<string, unknown>} */
        const copy = {};
        for (const [key, entryValue] of Object.entries(value)) {
            if (key === "__proto__" || key === "constructor" || key === "prototype") {
                continue;
            }
            copy[key] = cloneAndFreezeSandboxConfigValue(entryValue, depth + 1);
        }
        return Object.freeze(copy);
    };

    const normalizeSandboxConfigWatchScope = (rawScope, optionTier) => {
        if (pluginId.length > 0 && !pluginPermissionsSet.has("config:read")) {
            throw makeSandboxConfigError(
                "permission_denied",
                `Plugin ${pluginId} lacks required permission config:read.`
            );
        }
        const rawTier =
            rawScope &&
            typeof rawScope === "object" &&
            !Array.isArray(rawScope) &&
            rawScope.tier !== undefined &&
            rawScope.tier !== null
                ? rawScope.tier
                : optionTier;
        /** @type {"device" | "vault_local" | undefined} */
        let normalizedTier = undefined;
        if (rawTier !== undefined && rawTier !== null) {
            if (rawTier !== "device" && rawTier !== "vault_local") {
                throw makeSandboxConfigError(
                    "config_scope_forbidden",
                    "Config watch tier must be 'device' or 'vault_local'."
                );
            }
            normalizedTier = rawTier;
        }
        const isCorePlugin = pluginMeta.origin === "core";
        /** @type {"module" | "plugin"} */
        let kind;
        /** @type {string} */
        let name;
        if (rawScope === null || rawScope === undefined) {
            kind = "plugin";
            name = pluginId;
        } else if (typeof rawScope === "string") {
            const trimmed = rawScope.trim();
            if (trimmed.length === 0) {
                throw makeSandboxConfigError(
                    "config_scope_forbidden",
                    "Config watch scope name must be non-empty."
                );
            }
            if (SANDBOX_PUBLIC_CONFIG_MODULES.has(trimmed)) {
                kind = "module";
                name = trimmed;
            } else if (trimmed === pluginId) {
                kind = "plugin";
                name = pluginId;
            } else if (trimmed.includes("::")) {
                kind = "plugin";
                name = trimmed;
            } else if (SANDBOX_CONFIG_SECTION_SUFFIX_PATTERN.test(trimmed) && pluginId.length > 0) {
                kind = "plugin";
                name = `${pluginId}::${trimmed}`;
            } else {
                throw makeSandboxConfigError(
                    "config_scope_forbidden",
                    "Plugins may watch only readable configuration scopes."
                );
            }
        } else if (typeof rawScope === "object" && !Array.isArray(rawScope)) {
            const normalizedKind = rawScope.kind === "section" ? "module" : rawScope.kind;
            const normalizedName =
                typeof rawScope.name === "string" ? rawScope.name.trim() : "";
            if (
                (normalizedKind !== "plugin" && normalizedKind !== "module") ||
                normalizedName.length === 0
            ) {
                throw makeSandboxConfigError(
                    "config_scope_forbidden",
                    "Config watch scope must declare valid kind and non-empty name."
                );
            }
            kind = normalizedKind;
            name = normalizedName;
        } else {
            throw makeSandboxConfigError(
                "config_scope_forbidden",
                "Config watch scope must be a string, scope object, or omitted."
            );
        }

        const readable =
            kind === "plugin"
                ? pluginId.length > 0 &&
                  (name === pluginId ||
                      (name.startsWith(`${pluginId}::`) &&
                          SANDBOX_CONFIG_SECTION_SUFFIX_PATTERN.test(
                              name.slice(pluginId.length + 2)
                          )))
                : SANDBOX_CONFIG_MODULE_NAME_PATTERN.test(name) &&
                  (isCorePlugin || SANDBOX_PUBLIC_CONFIG_MODULES.has(name));
        if (!readable) {
            throw makeSandboxConfigError(
                "config_scope_forbidden",
                "Plugins may watch only readable configuration scopes."
            );
        }

        return normalizedTier !== undefined
            ? Object.freeze({ kind, name, tier: normalizedTier })
            : Object.freeze({ kind, name });
    };

    const matchesSandboxWatchedConfigEvent = (envelope, watchedScope) => {
        const event = envelope?.event;
        if (!event || typeof event !== "object") {
            return null;
        }
        if (event.type === "resync_required") {
            return { keys: [], reason: "resync" };
        }
        if (event.type !== "config_changed") {
            return null;
        }
        if (Array.isArray(event.keys) && event.keys.length === 0) {
            return { keys: [], reason: "config_changed" };
        }
        const eventScope = event.scope;
        if (!eventScope || typeof eventScope !== "object" || typeof eventScope.name !== "string") {
            return null;
        }
        const eventKind = eventScope.kind === "section" ? "module" : eventScope.kind;
        const eventName = eventScope.name.trim();
        const isExactMatch = eventKind === watchedScope.kind && eventName === watchedScope.name;
        const isPrimarySectionAlias =
            pluginId.length > 0 &&
            watchedScope.kind === "plugin" &&
            eventKind === "plugin" &&
            ((watchedScope.name === `${pluginId}::config` && eventName === pluginId) ||
                (watchedScope.name === pluginId && eventName === `${pluginId}::config`));
        if (!isExactMatch && !isPrimarySectionAlias) {
            return null;
        }
        const keys = Array.isArray(event.keys)
            ? event.keys.filter((key) => typeof key === "string")
            : [];
        return { keys, reason: "config_changed" };
    };

    const watchSandboxConfig = (scopeOrCallback, callbackOrOptions, maybeOptions) => {
        /** @type {unknown} */
        let rawScope = null;
        /** @type {Function | null} */
        let callback = null;
        /** @type {Record<string, any> | undefined} */
        let watchOptions = undefined;
        if (typeof scopeOrCallback === "function") {
            callback = scopeOrCallback;
            watchOptions =
                callbackOrOptions && typeof callbackOrOptions === "object"
                    ? callbackOrOptions
                    : undefined;
        } else {
            rawScope = scopeOrCallback;
            callback = typeof callbackOrOptions === "function" ? callbackOrOptions : null;
            watchOptions =
                maybeOptions && typeof maybeOptions === "object" ? maybeOptions : undefined;
        }
        if (callback === null) {
            return () => {};
        }
        const listener = callback;

        const watchedScope = normalizeSandboxConfigWatchScope(rawScope, watchOptions?.tier);
        if (runtime.disposed || lifecycleSignal?.aborted) {
            return () => {};
        }

        let unsubscribed = false;
        let scheduled = false;
        let generation = 0;
        /** @type {{ keys: Set<string>, rawAll: boolean, reason: "config_changed" | "immediate" | "resync" } | null} */
        let pendingTrigger = null;

        const isDisposed = () =>
            unsubscribed || runtime.disposed || Boolean(lifecycleSignal?.aborted);

        const runFetch = async (trigger) => {
            if (isDisposed()) {
                return;
            }
            const fetchGeneration = ++generation;
            const epochBefore = runtime.activeVaultEpoch;
            let fetched;
            try {
                fetched = await sendRpcRequest("config.get", { key: null, scope: watchedScope });
            } catch {
                return;
            }
            if (isDisposed() || fetchGeneration !== generation) {
                return;
            }
            const epochAfter = runtime.activeVaultEpoch;
            if (epochAfter !== epochBefore) {
                return;
            }
            const frozenSection =
                fetched !== null && typeof fetched === "object" && !Array.isArray(fetched)
                    ? cloneAndFreezeSandboxConfigValue(fetched, 0)
                    : Object.freeze({});
            const meta = Object.freeze({
                keys: Object.freeze([...trigger.keys]),
                reason: trigger.reason,
                scope: watchedScope,
                vaultEpoch: epochAfter,
            });
            try {
                listener(frozenSection, meta);
            } catch {
                // Isolate sandbox config watcher callback errors.
            }
        };

        const scheduleFetch = (match) => {
            if (isDisposed()) {
                return;
            }
            if (pendingTrigger === null) {
                pendingTrigger = {
                    keys: new Set(match.keys),
                    rawAll: match.keys.length === 0,
                    reason: match.reason,
                };
            } else {
                if (match.reason === "resync") {
                    pendingTrigger.reason = "resync";
                }
                if (match.keys.length === 0) {
                    pendingTrigger.rawAll = true;
                    pendingTrigger.keys.clear();
                } else if (!pendingTrigger.rawAll) {
                    for (const key of match.keys) {
                        pendingTrigger.keys.add(key);
                    }
                }
            }
            if (scheduled) {
                return;
            }
            scheduled = true;
            queueMicrotask(() => {
                scheduled = false;
                const trigger = pendingTrigger;
                pendingTrigger = null;
                if (trigger === null || isDisposed()) {
                    return;
                }
                void runFetch({
                    keys: trigger.rawAll ? [] : [...trigger.keys],
                    reason: trigger.reason,
                });
            });
        };

        const stopConfig = onLocal("core:config:changed", (envelope) => {
            if (isDisposed()) {
                return;
            }
            if (
                Number.isFinite(envelope?.vaultEpoch) &&
                envelope.vaultEpoch !== runtime.activeVaultEpoch
            ) {
                return;
            }
            const match = matchesSandboxWatchedConfigEvent(envelope, watchedScope);
            if (match !== null) {
                scheduleFetch(match);
            }
        });
        const stopResync = onLocal("core:resync", (envelope) => {
            if (isDisposed()) {
                return;
            }
            if (
                Number.isFinite(envelope?.vaultEpoch) &&
                envelope.vaultEpoch !== runtime.activeVaultEpoch
            ) {
                return;
            }
            scheduleFetch({ keys: [], reason: "resync" });
        });

        const disposeWatch = () => {
            if (unsubscribed) {
                return;
            }
            unsubscribed = true;
            generation += 1;
            pendingTrigger = null;
            const cleanupIndex = mountedCleanups.indexOf(disposeWatch);
            if (cleanupIndex >= 0) {
                mountedCleanups.splice(cleanupIndex, 1);
            }
            if (lifecycleSignal && typeof lifecycleSignal.removeEventListener === "function") {
                lifecycleSignal.removeEventListener("abort", disposeWatch);
            }
            stopConfig();
            stopResync();
        };

        mountedCleanups.push(disposeWatch);
        if (lifecycleSignal && typeof lifecycleSignal.addEventListener === "function") {
            lifecycleSignal.addEventListener("abort", disposeWatch, { once: true });
        }

        if (watchOptions?.immediate === true) {
            void runFetch({ keys: [], reason: "immediate" });
        }

        return disposeWatch;
    };

    const config = Object.freeze({
        get: (scope, key = null) => sendRpcRequest("config.get", { key, scope }),
        removeOption: (key, scope = null) => sendRpcRequest("config.removeOption", { key, scope }),
        setOption: (key, value, scope = null) =>
            sendRpcRequest("config.setOption", { key, scope, value }),
        watch: watchSandboxConfig,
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
    /** @type {Set<{ dispose: () => void, getCacheSize?: () => number, trimMemory: () => void }>} */
    const activeSandboxThumbnailPools = new Set();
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
        for (const poolEntry of [...activeSandboxThumbnailPools]) {
            try {
                poolEntry.dispose();
            } catch {
                // Isolate individual sandbox thumbnail pool cleanup errors.
            }
        }
        activeSandboxThumbnailPools.clear();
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

    const SANDBOX_VALID_THUMBNAIL_SIZES = new Set(["lg", "md", "sm", "xl"]);

    const clampSandboxPoolInt = (rawValue, fallback, minValue, maxValue) => {
        if (typeof rawValue !== "number" || !Number.isFinite(rawValue)) {
            return fallback;
        }
        return Math.min(maxValue, Math.max(minValue, Math.floor(rawValue)));
    };

    const makeSandboxThumbnailError = (code, message) => Object.assign(new Error(message), { code });

    const normalizeSandboxPoolRequest = (rawRequest) => {
        const rawTarget = rawRequest?.target;
        if (typeof rawTarget !== "object" || rawTarget === null) {
            throw makeSandboxThumbnailError(
                "invalid_thumbnail_target",
                "Target must be an object with kind 'vault' or 'system'."
            );
        }
        let target;
        let targetIdentity;
        if (rawTarget.kind === "vault") {
            const relativePath =
                typeof rawTarget.relativePath === "string" ? rawTarget.relativePath.trim() : "";
            if (relativePath.length === 0) {
                throw makeSandboxThumbnailError(
                    "invalid_relative_vault_path",
                    "Vault target requires a non-empty relativePath."
                );
            }
            target = { kind: "vault", relativePath };
            targetIdentity = relativePath;
        } else if (rawTarget.kind === "system") {
            const systemPath = typeof rawTarget.path === "string" ? rawTarget.path.trim() : "";
            if (systemPath.length === 0) {
                throw makeSandboxThumbnailError(
                    "system_fs_invalid_path",
                    "System target requires a non-empty absolute path."
                );
            }
            target = { kind: "system", path: systemPath };
            const rawGrantToken =
                typeof rawTarget.grantToken === "string" ? rawTarget.grantToken.trim() : "";
            targetIdentity =
                rawGrantToken.length > 0 ? `${systemPath}\u0000${rawGrantToken}` : systemPath;
        } else {
            throw makeSandboxThumbnailError(
                "invalid_thumbnail_target",
                "Target kind must be either 'vault' or 'system'."
            );
        }

        const rawSize = rawRequest?.size;
        let size = "md";
        if (rawSize !== undefined && rawSize !== null && rawSize !== "") {
            if (typeof rawSize !== "string" || !SANDBOX_VALID_THUMBNAIL_SIZES.has(rawSize)) {
                throw makeSandboxThumbnailError(
                    "invalid_thumbnail_bucket",
                    "Thumbnail size bucket must be one of sm, md, lg, or xl."
                );
            }
            size = rawSize;
        }
        const preserveAnimation = Boolean(rawRequest?.preserveAnimation);
        const cacheBustToken = normalizeSandboxCacheBustToken(rawRequest?.cacheBustToken);
        const key = JSON.stringify([
            target.kind,
            targetIdentity,
            size,
            preserveAnimation ? 1 : 0,
            cacheBustToken === null ? "" : String(cacheBustToken),
        ]);
        return { cacheBustToken, key, preserveAnimation, size, target };
    };

    const createSandboxThumbnailPool = (poolOptions = {}) => {
        const maxConcurrent = clampSandboxPoolInt(poolOptions?.maxConcurrent, 4, 1, 8);
        const maxEntries = clampSandboxPoolInt(poolOptions?.maxEntries, 128, 16, 512);
        let poolDisposed = runtime.disposed || Boolean(lifecycleSignal?.aborted);
        let activeCount = 0;
        /** @type {Map<string, { key: string, refCount: number, released: boolean, result: any }>} */
        const cache = new Map();
        /** @type {Map<string, any>} */
        const inflightByKey = new Map();
        /** @type {Set<any>} */
        const highQueue = new Set();
        /** @type {Set<any>} */
        const lowQueue = new Set();
        /** @type {Set<{ dispose: () => void, isRestorableOnVisibility: () => boolean, restoreIfTrimmed: () => void, trimMemory: () => void }>} */
        const poolBindings = new Set();

        const releaseCacheEntry = (entry) => {
            if (entry.released) {
                return;
            }
            entry.released = true;
            try {
                entry.result.release();
            } catch {
                // Isolate Blob URL revocation errors.
            }
        };

        const evictUnpinnedOverflow = () => {
            if (cache.size <= maxEntries) {
                return;
            }
            for (const [key, entry] of [...cache.entries()]) {
                if (cache.size <= maxEntries) {
                    break;
                }
                if (entry.refCount === 0) {
                    cache.delete(key);
                    releaseCacheEntry(entry);
                }
            }
        };

        const createPinHandle = (entry) => {
            entry.refCount += 1;
            let handleReleased = false;
            return Object.freeze({
                key: entry.key,
                release() {
                    if (handleReleased) {
                        return;
                    }
                    handleReleased = true;
                    entry.refCount = Math.max(0, entry.refCount - 1);
                    if (!poolDisposed && entry.refCount === 0 && cache.size > maxEntries) {
                        evictUnpinnedOverflow();
                    }
                },
                result: entry.result,
                url: entry.result.url,
            });
        };

        const settleWaiterAborted = (waiter) => {
            if (waiter.settled) {
                return;
            }
            waiter.settled = true;
            waiter.cleanupSignal();
            if (waiter.kind === "prefetch") {
                waiter.resolve(false);
            } else {
                waiter.reject(
                    makeSandboxThumbnailError("aborted", "Thumbnail request was aborted.")
                );
            }
        };

        const dequeueNextTask = () => {
            if (highQueue.size > 0) {
                const nextHigh = highQueue.values().next().value;
                highQueue.delete(nextHigh);
                return nextHigh;
            }
            if (lowQueue.size > 0) {
                const nextLow = lowQueue.values().next().value;
                lowQueue.delete(nextLow);
                return nextLow;
            }
            return null;
        };

        const startTask = (task) => {
            task.started = true;
            activeCount += 1;
            void (async () => {
                try {
                    const result = await requestSandboxThumbnail({
                        cacheBustToken: task.request.cacheBustToken,
                        preserveAnimation: task.request.preserveAnimation,
                        signal: task.abortController.signal,
                        size: task.request.size,
                        target: task.request.target,
                    });
                    if (
                        poolDisposed ||
                        runtime.disposed ||
                        lifecycleSignal?.aborted ||
                        task.waiters.size === 0
                    ) {
                        if (result.status === "ready") {
                            try {
                                result.release();
                            } catch {
                                // Ignore release errors on abandoned sandbox loads.
                            }
                        }
                        for (const waiter of [...task.waiters]) {
                            task.waiters.delete(waiter);
                            settleWaiterAborted(waiter);
                        }
                        return;
                    }
                    if (result.status === "unsupported") {
                        for (const waiter of [...task.waiters]) {
                            task.waiters.delete(waiter);
                            if (waiter.settled) {
                                continue;
                            }
                            waiter.settled = true;
                            waiter.cleanupSignal();
                            if (waiter.kind === "prefetch") {
                                waiter.resolve(false);
                            } else if (waiter.kind === "bind") {
                                waiter.resolve({ info: result, status: "unsupported" });
                            } else {
                                waiter.resolve(null);
                            }
                        }
                        return;
                    }

                    const existing = cache.get(task.key);
                    if (existing && existing.refCount === 0) {
                        cache.delete(task.key);
                        releaseCacheEntry(existing);
                    }
                    const entry = {
                        key: task.key,
                        refCount: 0,
                        released: false,
                        result,
                    };
                    cache.set(task.key, entry);

                    const deliveries = [];
                    for (const waiter of [...task.waiters]) {
                        task.waiters.delete(waiter);
                        if (waiter.settled) {
                            continue;
                        }
                        waiter.settled = true;
                        waiter.cleanupSignal();
                        if (waiter.kind === "prefetch") {
                            deliveries.push(() => waiter.resolve(true));
                        } else if (waiter.kind === "bind") {
                            const handle = createPinHandle(entry);
                            deliveries.push(() => waiter.resolve({ handle, status: "ready" }));
                        } else {
                            const handle = createPinHandle(entry);
                            deliveries.push(() => waiter.resolve(handle));
                        }
                    }
                    evictUnpinnedOverflow();
                    for (const deliver of deliveries) {
                        deliver();
                    }
                } catch (error) {
                    for (const waiter of [...task.waiters]) {
                        task.waiters.delete(waiter);
                        if (waiter.settled) {
                            continue;
                        }
                        waiter.settled = true;
                        waiter.cleanupSignal();
                        if (waiter.kind === "prefetch") {
                            waiter.resolve(false);
                        } else {
                            waiter.reject(error);
                        }
                    }
                } finally {
                    activeCount = Math.max(0, activeCount - 1);
                    if (inflightByKey.get(task.key) === task) {
                        inflightByKey.delete(task.key);
                    }
                    pumpQueue();
                }
            })();
        };

        const pumpQueue = () => {
            if (poolDisposed || runtime.disposed || lifecycleSignal?.aborted) {
                return;
            }
            while (activeCount < maxConcurrent) {
                const nextTask = dequeueNextTask();
                if (nextTask === null) {
                    break;
                }
                startTask(nextTask);
            }
        };

        const enqueueOrJoin = (rawRequest, priority, kind, callerSignal) => {
            if (poolDisposed || runtime.disposed || lifecycleSignal?.aborted) {
                if (kind === "prefetch") {
                    return Promise.resolve(false);
                }
                if (kind === "bind") {
                    return Promise.resolve({ status: "disposed" });
                }
                return Promise.resolve(null);
            }
            if (callerSignal?.aborted) {
                return kind === "prefetch"
                    ? Promise.resolve(false)
                    : Promise.reject(
                          makeSandboxThumbnailError("aborted", "Thumbnail request was aborted.")
                      );
            }
            let normalized;
            try {
                normalized = normalizeSandboxPoolRequest(rawRequest);
            } catch (error) {
                return kind === "prefetch" ? Promise.resolve(false) : Promise.reject(error);
            }

            const cached = cache.get(normalized.key);
            if (cached && !cached.released) {
                cache.delete(normalized.key);
                cache.set(normalized.key, cached);
                if (kind === "prefetch") {
                    return Promise.resolve(true);
                }
                const handle = createPinHandle(cached);
                return kind === "bind"
                    ? Promise.resolve({ handle, status: "ready" })
                    : Promise.resolve(handle);
            }

            let task = inflightByKey.get(normalized.key) ?? null;
            if (task !== null) {
                if (priority === "high" && task.priority === "low") {
                    task.priority = "high";
                    if (!task.started && lowQueue.delete(task)) {
                        highQueue.add(task);
                    }
                }
            } else {
                task = {
                    abortController: new AbortController(),
                    key: normalized.key,
                    priority,
                    request: normalized,
                    started: false,
                    waiters: new Set(),
                };
                inflightByKey.set(normalized.key, task);
                if (priority === "high") {
                    highQueue.add(task);
                } else {
                    lowQueue.add(task);
                }
            }

            const activeTask = task;
            return new Promise((resolve, reject) => {
                const waiter = {
                    cleanupSignal() {},
                    kind,
                    priority,
                    reject,
                    resolve,
                    settled: false,
                };
                if (callerSignal && typeof callerSignal.addEventListener === "function") {
                    const onCallerAbort = () => {
                        activeTask.waiters.delete(waiter);
                        settleWaiterAborted(waiter);
                        if (activeTask.waiters.size === 0) {
                            if (inflightByKey.get(activeTask.key) === activeTask) {
                                inflightByKey.delete(activeTask.key);
                            }
                            if (!activeTask.started) {
                                highQueue.delete(activeTask);
                                lowQueue.delete(activeTask);
                            }
                            try {
                                activeTask.abortController.abort();
                            } catch {
                                // Ignore abort listener failures.
                            }
                        } else if (!activeTask.started && activeTask.priority === "high") {
                            let hasHighWaiter = false;
                            for (const remaining of activeTask.waiters) {
                                if (remaining.priority === "high") {
                                    hasHighWaiter = true;
                                    break;
                                }
                            }
                            if (!hasHighWaiter && highQueue.delete(activeTask)) {
                                activeTask.priority = "low";
                                lowQueue.add(activeTask);
                            }
                        }
                    };
                    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
                    waiter.cleanupSignal = () => {
                        callerSignal.removeEventListener("abort", onCallerAbort);
                    };
                }
                activeTask.waiters.add(waiter);
                pumpQueue();
            });
        };

        const acquire = (requestOptions, acquireOptions = {}) => {
            const priority = acquireOptions?.priority === "low" ? "low" : "high";
            const signal = acquireOptions?.signal ?? requestOptions?.signal ?? null;
            return enqueueOrJoin(requestOptions, priority, "acquire", signal);
        };

        const prefetch = (requestOptions, prefetchOptions = {}) => {
            const signal = prefetchOptions?.signal ?? requestOptions?.signal ?? null;
            return enqueueOrJoin(requestOptions, "low", "prefetch", signal);
        };

        const bindImage = (imageElement, initialRequest, initialBindOptions = {}) => {
            if (poolDisposed || runtime.disposed || lifecycleSignal?.aborted) {
                return {
                    dispose() {},
                    reload() {},
                    restoreIfTrimmed() {},
                    trimMemory() {},
                };
            }
            let currentOptions = {
                ...(initialRequest ?? {}),
                ...(initialBindOptions ?? {}),
            };
            let bindingDisposed = false;
            let generation = 0;
            let loadScheduled = false;
            let trimmed = false;
            /** @type {AbortController | null} */
            let inFlightController = null;
            /** @type {any} */
            let activeHandle = null;
            /** @type {IntersectionObserver | null} */
            let observer = null;
            /** @type {(() => void) | null} */
            let externalSignalCleanup = null;

            const clearExternalSignal = () => {
                if (externalSignalCleanup !== null) {
                    const cleanup = externalSignalCleanup;
                    externalSignalCleanup = null;
                    cleanup();
                }
            };

            const releaseActiveHandle = () => {
                if (activeHandle !== null) {
                    const handle = activeHandle;
                    activeHandle = null;
                    handle.release();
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

            const abortInFlight = () => {
                if (inFlightController !== null) {
                    try {
                        inFlightController.abort();
                    } catch {
                        // Ignore abort errors.
                    }
                    inFlightController = null;
                }
            };

            const clearImage = () => {
                releaseActiveHandle();
                imageElement.removeAttribute("src");
            };

            const runLoad = async (loadGeneration) => {
                if (
                    bindingDisposed ||
                    trimmed ||
                    poolDisposed ||
                    runtime.disposed ||
                    loadGeneration !== generation
                ) {
                    return;
                }
                abortInFlight();
                const controller = new AbortController();
                inFlightController = controller;
                imageElement.setAttribute("data-thumbnail-state", "loading");
                imageElement.removeAttribute("data-thumbnail-error-code");
                const priority = currentOptions.priority === "low" ? "low" : "high";
                try {
                    const outcome = await enqueueOrJoin(
                        currentOptions,
                        priority,
                        "bind",
                        controller.signal
                    );
                    if (
                        bindingDisposed ||
                        trimmed ||
                        poolDisposed ||
                        runtime.disposed ||
                        loadGeneration !== generation
                    ) {
                        if (outcome?.status === "ready") {
                            outcome.handle.release();
                        }
                        return;
                    }
                    if (!outcome || outcome.status === "disposed") {
                        return;
                    }
                    if (outcome.status === "unsupported") {
                        clearImage();
                        imageElement.setAttribute("data-thumbnail-state", "unsupported");
                        imageElement.setAttribute(
                            "data-thumbnail-animated",
                            outcome.info.animated ? "true" : "false"
                        );
                        currentOptions.onUnsupported?.(outcome.info);
                        return;
                    }
                    releaseActiveHandle();
                    activeHandle = outcome.handle;
                    const meta = outcome.handle.result;
                    imageElement.setAttribute("data-thumbnail-state", "ready");
                    imageElement.setAttribute(
                        "data-thumbnail-animated",
                        meta.animated ? "true" : "false"
                    );
                    imageElement.setAttribute("data-thumbnail-provider", meta.providerId);
                    imageElement.src = outcome.handle.url;
                    currentOptions.onLoaded?.(meta);
                } catch (error) {
                    if (
                        bindingDisposed ||
                        trimmed ||
                        poolDisposed ||
                        runtime.disposed ||
                        loadGeneration !== generation ||
                        controller.signal.aborted
                    ) {
                        return;
                    }
                    clearImage();
                    const code =
                        typeof error?.code === "string" ? error.code : "thumbnail_load_failed";
                    imageElement.setAttribute("data-thumbnail-state", "error");
                    imageElement.setAttribute("data-thumbnail-error-code", code);
                    currentOptions.onError?.(error);
                } finally {
                    if (inFlightController === controller) {
                        inFlightController = null;
                    }
                }
            };

            const schedule = () => {
                if (
                    bindingDisposed ||
                    trimmed ||
                    poolDisposed ||
                    runtime.disposed ||
                    !currentOptions?.target
                ) {
                    return;
                }
                const loadGeneration = ++generation;
                disconnectObserver();
                loadScheduled = true;
                const ObserverCtor = windowObject?.IntersectionObserver;
                if (currentOptions.lazy !== false && typeof ObserverCtor === "function") {
                    const nextObserver = new ObserverCtor(
                        (entries) => {
                            if (bindingDisposed || trimmed || poolDisposed || runtime.disposed) {
                                return;
                            }
                            if (entries.some((entry) => entry.isIntersecting)) {
                                if (activeHandle === null && inFlightController === null) {
                                    const visibleGen = ++generation;
                                    void runLoad(visibleGen);
                                }
                            } else {
                                generation += 1;
                                abortInFlight();
                                clearImage();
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

            const attachExternalSignal = () => {
                clearExternalSignal();
                const extSignal = currentOptions?.signal ?? null;
                if (!extSignal) {
                    return;
                }
                if (extSignal.aborted) {
                    disposeBinding();
                    return;
                }
                if (typeof extSignal.addEventListener === "function") {
                    const onAbort = () => disposeBinding();
                    extSignal.addEventListener("abort", onAbort, { once: true });
                    externalSignalCleanup = () => extSignal.removeEventListener("abort", onAbort);
                }
            };

            const restoreIfTrimmed = () => {
                if (!bindingDisposed && !poolDisposed && trimmed) {
                    trimmed = false;
                    if (loadScheduled) {
                        schedule();
                    }
                }
            };

            const trimBindingMemory = () => {
                if (bindingDisposed || trimmed) {
                    return;
                }
                trimmed = true;
                generation += 1;
                disconnectObserver();
                abortInFlight();
                clearImage();
            };

            const disposeBinding = () => {
                if (bindingDisposed) {
                    return;
                }
                bindingDisposed = true;
                generation += 1;
                clearExternalSignal();
                disconnectObserver();
                abortInFlight();
                clearImage();
                poolBindings.delete(registryEntry);
                activeSandboxThumbnailBindings.delete(registryEntry);
                releaseSandboxVisibilityListenerIfUnused();
            };

            /** @type {{ dispose: () => void, isRestorableOnVisibility: () => boolean, restoreIfTrimmed: () => void, trimMemory: () => void }} */
            const registryEntry = {
                dispose: disposeBinding,
                isRestorableOnVisibility() {
                    return !poolDisposed && isSandboxThumbnailVisibleForRestore(imageElement);
                },
                restoreIfTrimmed,
                trimMemory: trimBindingMemory,
            };

            poolBindings.add(registryEntry);
            activeSandboxThumbnailBindings.add(registryEntry);
            ensureSandboxVisibilityListener();
            attachExternalSignal();
            if (!bindingDisposed) {
                schedule();
            }

            return {
                dispose: disposeBinding,
                reload(nextRequestOrOptions, nextOptions) {
                    if (bindingDisposed || poolDisposed) {
                        return;
                    }
                    if (nextRequestOrOptions && typeof nextRequestOrOptions === "object") {
                        currentOptions = {
                            ...currentOptions,
                            ...nextRequestOrOptions,
                            ...(nextOptions && typeof nextOptions === "object" ? nextOptions : {}),
                        };
                    }
                    trimmed = false;
                    attachExternalSignal();
                    if (!bindingDisposed) {
                        abortInFlight();
                        releaseActiveHandle();
                        schedule();
                    }
                },
                restoreIfTrimmed,
                trimMemory: trimBindingMemory,
            };
        };

        const trimPoolMemory = () => {
            if (poolDisposed) {
                return;
            }
            for (const bindingEntry of [...poolBindings]) {
                try {
                    bindingEntry.trimMemory();
                } catch {
                    // Isolate individual sandbox pool binding trim errors.
                }
            }
            for (const task of [...lowQueue]) {
                lowQueue.delete(task);
                if (inflightByKey.get(task.key) === task) {
                    inflightByKey.delete(task.key);
                }
                for (const waiter of [...task.waiters]) {
                    task.waiters.delete(waiter);
                    settleWaiterAborted(waiter);
                }
            }
            for (const [key, entry] of [...cache.entries()]) {
                if (entry.refCount === 0) {
                    cache.delete(key);
                    releaseCacheEntry(entry);
                }
            }
        };

        const getStats = () => {
            let pinnedCount = 0;
            for (const entry of cache.values()) {
                if (entry.refCount > 0) {
                    pinnedCount += 1;
                }
            }
            return Object.freeze({
                activeCount,
                cacheSize: cache.size,
                maxConcurrent,
                maxEntries,
                pinnedCount,
                queuedCount: highQueue.size + lowQueue.size,
            });
        };

        const disposePool = () => {
            if (poolDisposed) {
                return;
            }
            poolDisposed = true;
            activeSandboxThumbnailPools.delete(poolRegistryEntry);
            if (lifecycleSignal && typeof lifecycleSignal.removeEventListener === "function") {
                lifecycleSignal.removeEventListener("abort", disposePool);
            }
            for (const bindingEntry of [...poolBindings]) {
                try {
                    bindingEntry.dispose();
                } catch {
                    // Isolate individual sandbox pool binding disposal errors.
                }
            }
            poolBindings.clear();
            for (const queue of [highQueue, lowQueue]) {
                for (const task of [...queue]) {
                    queue.delete(task);
                    if (inflightByKey.get(task.key) === task) {
                        inflightByKey.delete(task.key);
                    }
                    for (const waiter of [...task.waiters]) {
                        task.waiters.delete(waiter);
                        settleWaiterAborted(waiter);
                    }
                }
            }
            for (const task of [...inflightByKey.values()]) {
                inflightByKey.delete(task.key);
                try {
                    task.abortController.abort();
                } catch {
                    // Ignore abort failures on pool dispose.
                }
                for (const waiter of [...task.waiters]) {
                    task.waiters.delete(waiter);
                    settleWaiterAborted(waiter);
                }
            }
            for (const [key, entry] of [...cache.entries()]) {
                cache.delete(key);
                releaseCacheEntry(entry);
            }
        };

        const poolRegistryEntry = {
            dispose: disposePool,
            getCacheSize: () => cache.size,
            trimMemory: trimPoolMemory,
        };
        if (!poolDisposed) {
            activeSandboxThumbnailPools.add(poolRegistryEntry);
            if (lifecycleSignal && typeof lifecycleSignal.addEventListener === "function") {
                lifecycleSignal.addEventListener("abort", disposePool, { once: true });
            }
        }

        return Object.freeze({
            acquire,
            bindImage,
            dispose: disposePool,
            getStats,
            prefetch,
            trimMemory: trimPoolMemory,
        });
    };

    const trimSandboxThumbnailsMemory = () => {
        for (const entry of [...activeSandboxThumbnailBindings]) {
            try {
                entry.trimMemory();
            } catch {
                // Isolate individual sandbox binding trim errors.
            }
        }
        for (const poolEntry of [...activeSandboxThumbnailPools]) {
            try {
                poolEntry.trimMemory();
            } catch {
                // Isolate individual sandbox pool trim errors.
            }
        }
    };
    runtime.trimThumbnailsMemory = trimSandboxThumbnailsMemory;
    runtime.getThumbnailDiagnostics = () => {
        let thumbnailPoolEntries = 0;
        for (const poolEntry of activeSandboxThumbnailPools) {
            if (typeof poolEntry.getCacheSize === "function") {
                thumbnailPoolEntries += poolEntry.getCacheSize();
            }
        }
        return {
            thumbnailBlobUrls: activeSandboxBlobUrls.size,
            thumbnailPoolEntries,
        };
    };

    const previews = Object.freeze({
        inspect: (request) =>
            sendRpcRequest("previews.inspect", { target: request?.target ?? request ?? null }),
    });

    const thumbnails = Object.freeze({
        bindImage: bindSandboxThumbnailImage,
        createPool: createSandboxThumbnailPool,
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
