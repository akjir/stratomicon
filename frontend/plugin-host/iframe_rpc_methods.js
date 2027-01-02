// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Permission-enforced `plugin-bridge/1` RPC method table builders and parameter sanitizers for
 * sandboxed external UI plugin `<iframe>` instances.
 */

import {
    MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN,
    normalizeClipboardActionSpec,
    normalizeTransferTypes,
} from "../shared/data_transfer.js";
import { TransportError } from "../transport/errors.js";
import { isPluginActive } from "./helpers.js";
import { attachSystemFsRpcMethods } from "./iframe_rpc_system_fs.js";
import { isReservedShellEventTopic } from "./sandbox.js";
import { PLUGIN_BRIDGE_PROTOCOL } from "./sandbox_crypto.js";

const COMMAND_CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]+/g;
const COMMAND_FIELD_LIMITS = Object.freeze({
    category: 40,
    context: 64,
    contexts: 8,
    description: 160,
    id: 64,
    keyword: 32,
    keywords: 8,
    menuGroup: 32,
    shortLabel: 32,
    shortcut: 32,
    title: 80,
    whenContextEntries: 8,
    whenContextKey: 32,
    whenContextValue: 128,
});
const COMMAND_CUSTOM_CONTEXT_PATTERN = /^[a-z][a-z0-9-]{0,31}:[a-z][a-z0-9_-]{0,31}$/;
const COMMAND_ID_PATTERN = /^[a-z0-9:_-]+$/;
const COMMAND_STANDARD_CONTEXTS = new Set([
    "bookmark",
    "global",
    "graph-node",
    "log-entry",
    "nom-block",
    "nom-entity",
    "tag",
    "text-input",
    "vault-file",
    "vault-folder",
    "window",
    "workspace-pill",
    "workspace-surface",
]);
const COMMAND_WHEN_KEY_PATTERN = /^[a-zA-Z0-9_.-]+$/;
const VALID_COMMAND_ROUTINGS = new Set(["focused_window", "spawn_or_focus"]);
const FORBIDDEN_WHEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const EMPTY_PLUGIN_EVENT_PERMISSIONS = Object.freeze({ approvedHost: new Set(), permissions: new Set(), rawApprovedHost: null, rawPermissions: null });
const FILTER_TRANSPORT_METHODS = Object.freeze(["listEntities", "listEntitiesPage", "listVaultFilesPage"]);
const GROUP_ID_TRANSPORT_METHODS = Object.freeze(["finishChangeGroup", "getChangeGroup"]);
/** @type {WeakMap<object, { blurTarget: any, captureTarget: any, holders: Set<{ documentObject: any, getIframe: (() => any) | null, now: () => number }>, onBlur: (event: any) => void, onTrustedInput: (event: any) => void }>} */
const HOST_INTERACTION_TRACKER_BY_GLOBAL = new WeakMap();
/** @type {WeakMap<object, number>} */
const LAST_TRUSTED_INTERACTION_BY_GLOBAL = new WeakMap();
const MAX_COMMANDS_PER_EXTERNAL_PLUGIN = 32;
const MAX_CONCURRENT_PLUGIN_MODALS = 1;
const MAX_EXTERNAL_CONTEXT_MENU_DEPTH = 4;
const MAX_EXTERNAL_CONTEXT_MENU_ITEMS = 32;
const MAX_EXTERNAL_CONTEXT_MENU_TOKEN_CHARS = 32;
const MAX_HEADER_ACTIONS = 6;
const MAX_ICON_NAME_CHARS = 32;
const MAX_KNOWN_MODULE_PATHS = 512;
const MAX_LABEL_CHARS = 80;
const MAX_MODAL_BODY_CHARS = 2_000;
const MAX_MODULE_PATH_CHARS = 256;
const MAX_PROMPT_FIELD_CHARS = 512;
const MAX_STATE_VERSION = 0xffff_ffff;
const MAX_TITLE_CHARS = 160;
const MAX_WINDOW_TYPE_ID_CHARS = 128;
const NO_ARG_TRANSPORT_METHODS = Object.freeze([
    "getActiveSchema",
    "getVaultSnapshot",
    "listFolders",
    "listVaultFiles",
]);
const PLUGIN_EVENT_PERMISSION_CACHE = new WeakMap();
const REQUEST_OBJECT_TRANSPORT_METHODS = Object.freeze([
    "appendBlock", "beginChangeGroup", "deleteBlock", "insertBlockAfter", "listDocumentHistory",
    "moveBlock", "removeEntityField", "restoreDocumentVersion", "setEntityField", "updateBlock",
]);
/** @type {ReadonlyArray<readonly [string, string, boolean]>} */
const SINGLE_KEY_TRANSPORT_METHODS = Object.freeze([
    ["createEntity", "request", false],
    ["createFolder", "relativePath", false],
    ["getEntity", "entityId", false],
    ["getHistorySnapshot", "entryId", false],
    ["getLinkGraph", "request", true],
    ["queryVault", "query", true],
]);
const TRUSTED_INTERACTION_WINDOW_MS = 5_000;

let nextFallbackFrameSeq = 0;

/**
 * Acquires a single ref-counted trusted host interaction tracker per `globalObject` so any number
 * of mounted external plugin iframes share exactly 2 capture listeners (`pointerdown`, `keydown`)
 * plus 1 non-capture host `window` `blur` listener (detecting OS/browser focus transfer into a
 * live mounted sandbox iframe). All listeners detach cleanly when the ref-count drops to `0`.
 * @param {unknown} globalObject Host window/global object.
 * @param {{ documentObject?: Document | null, getIframe?: (() => HTMLIFrameElement | null) | null, now?: (() => number) | null }} [options] Optional document, live iframe getter, and clock source.
 * @returns {() => void} Idempotent release function.
 */
export function acquireHostTrustedInteractionTracker(globalObject, options = {}) {
    if (
        !globalObject ||
        (typeof globalObject !== "object" && typeof globalObject !== "function")
    ) {
        return () => {};
    }
    const hostGlobal = /** @type {Record<string, any>} */ (globalObject);
    const holder = {
        documentObject: options?.documentObject ?? hostGlobal.document ?? null,
        getIframe: typeof options?.getIframe === "function" ? options.getIframe : null,
        now: typeof options?.now === "function" ? options.now : defaultNowMs,
    };

    let tracker = HOST_INTERACTION_TRACKER_BY_GLOBAL.get(hostGlobal);
    if (!tracker) {
        const captureTarget =
            typeof hostGlobal.addEventListener === "function"
                ? hostGlobal
                : typeof holder.documentObject?.addEventListener === "function"
                  ? holder.documentObject
                  : null;
        const blurTarget = typeof hostGlobal.addEventListener === "function" ? hostGlobal : null;
        const holders = new Set();
        const resolveNowMs = () => {
            /** @type {() => number} */
            let clockFn = defaultNowMs;
            for (const activeHolder of holders) {
                if (activeHolder.now !== defaultNowMs) {
                    clockFn = activeHolder.now;
                }
            }
            return clockFn();
        };
        const onTrustedInput = (event) => {
            if (event?.isTrusted === true) {
                recordHostTrustedInteraction(hostGlobal, resolveNowMs());
            }
        };
        const onBlur = (event) => {
            if (event?.isTrusted !== true) {
                return;
            }
            for (const activeHolder of holders) {
                const doc = activeHolder.documentObject ?? hostGlobal.document ?? null;
                const activeElement = doc?.activeElement ?? null;
                if (!activeElement) {
                    continue;
                }
                const iframe = activeHolder.getIframe?.() ?? null;
                if (
                    iframe !== null &&
                    activeElement === iframe &&
                    !iframe.hidden &&
                    Boolean(iframe.parentNode)
                ) {
                    recordHostTrustedInteraction(hostGlobal, resolveNowMs());
                    return;
                }
            }
        };
        if (captureTarget !== null) {
            captureTarget.addEventListener("pointerdown", onTrustedInput, {
                capture: true,
                passive: true,
            });
            captureTarget.addEventListener("keydown", onTrustedInput, {
                capture: true,
                passive: true,
            });
        }
        if (blurTarget !== null) {
            blurTarget.addEventListener("blur", onBlur, { passive: true });
        }
        tracker = { blurTarget, captureTarget, holders, onBlur, onTrustedInput };
        HOST_INTERACTION_TRACKER_BY_GLOBAL.set(hostGlobal, tracker);
    }

    tracker.holders.add(holder);
    let released = false;
    return () => {
        if (released) {
            return;
        }
        released = true;
        const currentTracker = HOST_INTERACTION_TRACKER_BY_GLOBAL.get(hostGlobal);
        if (!currentTracker) {
            return;
        }
        currentTracker.holders.delete(holder);
        if (currentTracker.holders.size === 0) {
            if (currentTracker.captureTarget !== null) {
                currentTracker.captureTarget.removeEventListener?.(
                    "pointerdown",
                    currentTracker.onTrustedInput,
                    true
                );
                currentTracker.captureTarget.removeEventListener?.(
                    "keydown",
                    currentTracker.onTrustedInput,
                    true
                );
            }
            if (currentTracker.blurTarget !== null) {
                currentTracker.blurTarget.removeEventListener?.("blur", currentTracker.onBlur);
            }
            HOST_INTERACTION_TRACKER_BY_GLOBAL.delete(hostGlobal);
        }
    };
}

/**
 * Builds the complete `plugin-bridge/1` RPC handler table scoped to one verified plugin's
 * transport, settings, files, log, state, systemFs, shell, windowShell, and surface callbacks.
 * @param {Record<string, any>} options Bound host capabilities and policy checks.
 * @param {Set<() => void>} activeModalReleasers Modal release hooks invoked on dispose/unmount.
 * @returns {Map<string, (params: Record<string, any>) => unknown>}
 */
export function buildRpcMethodTable(options, activeModalReleasers) {
    const {
        documentObject = null,
        fileCallbacks = null,
        frameId = null,
        getFrameClientRect = null,
        getLastTrustedInteractionMs = null,
        getPluginDescriptor = null,
        getSessionIframe = null,
        globalObject = globalThis,
        isAuthorizedInteractive: explicitInteractiveCheck = null,
        isModalOpen: explicitModalCheck = null,
        loadPluginModule = null,
        nomCallbacks = null,
        now = null,
        onBridgeDiagnostic = null,
        onCustomShellEvent = null,
        plugin,
        requestClipboardAction = null,
        scopedCache = null,
        scopedFiles = null,
        scopedLog,
        scopedPreviews = null,
        scopedSecrets = null,
        scopedState = null,
        scopedSystemFs = null,
        scopedThumbnailRpc = null,
        scopedTransport,
        scopedWindowState = null,
        sendEvent = null,
        sharedClipboardActionState = null,
        sharedCommandState = null,
        sharedModalState = null,
        shellApi = null,
        slotId = null,
        surface = "background",
        surfaceCallbacks = null,
        windowId: hostWindowId = null,
        windowShellCallbacks = null,
    } = options;
    const pluginId = String(plugin?.id ?? "");
    const isCore = plugin?.origin === "core";
    const resolvedFrameId =
        typeof frameId === "string" && frameId.length > 0
            ? frameId
            : `${pluginId || "plugin"}:frame-local-${++nextFallbackFrameSeq}`;
    const resolveLivePlugin = () =>
        typeof getPluginDescriptor === "function" ? (getPluginDescriptor() ?? null) : plugin;
    const clipboardActionState =
        sharedClipboardActionState && typeof sharedClipboardActionState === "object"
            ? sharedClipboardActionState
            : { activeCount: 0, owners: new Map() };
    if (!(clipboardActionState.owners instanceof Map)) {
        clipboardActionState.owners = new Map();
    }
    if (
        !Number.isSafeInteger(clipboardActionState.activeCount) ||
        clipboardActionState.activeCount < 0
    ) {
        clipboardActionState.activeCount = 0;
    }
    const commandState =
        sharedCommandState && typeof sharedCommandState === "object"
            ? sharedCommandState
            : {
                  activeCount: 0,
                  entries: new Map(),
                  frameSendersById: new Map(),
                  windowHandlesById: new Map(),
              };
    if (!(commandState.entries instanceof Map)) {
        commandState.entries = new Map();
    }
    if (!(commandState.frameSendersById instanceof Map)) {
        commandState.frameSendersById = new Map();
    }
    if (!(commandState.windowHandlesById instanceof Map)) {
        commandState.windowHandlesById = new Map();
    }
    if (!Number.isSafeInteger(commandState.activeCount) || commandState.activeCount < 0) {
        commandState.activeCount = commandState.entries.size;
    }
    const modalState =
        sharedModalState && typeof sharedModalState === "object"
            ? sharedModalState
            : { activeCount: 0 };

    const isModalOpen = () =>
        Boolean(
            (typeof explicitModalCheck === "function" && explicitModalCheck()) ||
                (typeof shellApi?.isModalOpen === "function" && shellApi.isModalOpen())
        );

    const isInteractiveAuthorized = () => {
        if (typeof explicitInteractiveCheck === "function") {
            return Boolean(explicitInteractiveCheck());
        }
        const shellRecord = /** @type {Record<string, any> | null} */ (shellApi);
        if (typeof shellRecord?.isAuthorizedInteractive === "function") {
            return Boolean(shellRecord.isAuthorizedInteractive());
        }
        if (shellApi !== null && typeof shellApi.getFocusedWindowId === "function") {
            return !isModalOpen() && shellApi.getFocusedWindowId() !== null;
        }
        return false;
    };

    const nowFunction = typeof now === "function" ? now : defaultNowMs;
    const releaseInteractionTracker = acquireHostTrustedInteractionTracker(globalObject, {
        documentObject,
        getIframe: getSessionIframe,
        now: nowFunction,
    });
    activeModalReleasers.add(releaseInteractionTracker);

    const requireExternalLaunchActivation = (methodLabel) => {
        if (!isInteractiveAuthorized()) {
            throw bridgeError(
                "permission_denied",
                `Plugin ${pluginId} requires active focus to invoke ${methodLabel}.`,
                "not_interactive"
            );
        }
        const userActivation = globalObject?.navigator?.userActivation;
        if (userActivation && typeof userActivation.isActive === "boolean") {
            if (!userActivation.isActive) {
                throw bridgeError(
                    "permission_denied",
                    `Plugin ${pluginId} requires active user interaction to invoke ${methodLabel}.`,
                    "missing_user_activation"
                );
            }
            return;
        }
        // Fail closed when Navigator.userActivation is unavailable: require a recent trusted
        // host-side interaction (trusted host pointer/key input or OS/browser host window blur
        // onto a live mounted sandbox iframe; never untrusted sandbox:focus messages).
        const nowMs = nowFunction();
        const globalInteractionMs =
            globalObject !== null &&
            globalObject !== undefined &&
            (typeof globalObject === "object" || typeof globalObject === "function")
                ? (LAST_TRUSTED_INTERACTION_BY_GLOBAL.get(globalObject) ?? -Infinity)
                : -Infinity;
        const hostInteractionMs =
            typeof getLastTrustedInteractionMs === "function"
                ? Number(getLastTrustedInteractionMs())
                : -Infinity;
        const latestInteractionMs = Math.max(globalInteractionMs, hostInteractionMs);
        if (
            !Number.isFinite(latestInteractionMs) ||
            nowMs < latestInteractionMs ||
            nowMs - latestInteractionMs > TRUSTED_INTERACTION_WINDOW_MS
        ) {
            throw bridgeError(
                "permission_denied",
                `Plugin ${pluginId} requires active user interaction to invoke ${methodLabel}.`,
                "missing_user_activation"
            );
        }
    };

    const recordSilentDenial = (methodLabel, reason) => {
        if (!onBridgeDiagnostic) {
            return;
        }
        const denialEvent = {
            method: methodLabel,
            pluginId,
            reason,
            slotId: typeof slotId === "string" ? slotId : null,
            surface,
            windowId: typeof hostWindowId === "string" ? hostWindowId : null,
        };
        try {
            if (typeof onBridgeDiagnostic === "function") {
                onBridgeDiagnostic({ ...denialEvent, kind: "denial" });
            } else if (typeof onBridgeDiagnostic.recordDenial === "function") {
                onBridgeDiagnostic.recordDenial(denialEvent);
            }
        } catch {
            // Isolate diagnostics observer failures.
        }
    };

    const invokeOptionalTransport = (methodName, args) => {
        const candidate = /** @type {Record<string, any>} */ (scopedTransport)?.[methodName];
        if (typeof candidate !== "function") {
            throw bridgeError("transport_unavailable", `Operation ${methodName} is unavailable in this environment.`);
        }
        return candidate(...args);
    };

    /** @type {Map<string, (params: Record<string, any>) => unknown>} */
    const table = new Map();
    const setTransport = (methodName, buildArgs) =>
        table.set(`transport.${methodName}`, (params) =>
            invokeOptionalTransport(methodName, buildArgs(params))
        );

    // Settings RPC strictly pins verified session `pluginId` (never trusts `params.pluginId`).
    table.set("settings.get", (params) =>
        scopedTransport.pluginSettingsGet({
            key: typeof params.key === "string" ? params.key : null,
            pluginId,
            scope: params.scope ?? { kind: "plugin", name: pluginId },
            view: params.view ?? "effective",
        })
    );
    table.set("settings.remove", (params) =>
        scopedTransport.pluginSettingsRemove({
            bucket: params.bucket ?? "device",
            expectedVaultEpoch: parseExpectedVaultEpoch(params.expectedVaultEpoch),
            key: params.key,
            pluginId,
            scope: params.scope ?? { kind: "plugin", name: pluginId },
        })
    );
    table.set("settings.set", (params) =>
        scopedTransport.pluginSettingsSet({
            bucket: params.bucket ?? "device",
            expectedVaultEpoch: parseExpectedVaultEpoch(params.expectedVaultEpoch),
            key: params.key,
            pluginId,
            scope: params.scope ?? { kind: "plugin", name: pluginId },
            value: params.value,
        })
    );
    table.set("settings.setBatch", (params) =>
        scopedTransport.pluginSettingsSetBatch({
            bucket: params.bucket ?? "device",
            entries: params.entries,
            expectedVaultEpoch: parseExpectedVaultEpoch(params.expectedVaultEpoch),
            pluginId,
            scope: params.scope ?? { kind: "plugin", name: pluginId },
        })
    );
    // Cache RPC strictly uses the host-bound `scopedCache` (never accepts `params.pluginId`).
    const requireScopedCache = (methodName) => {
        if (!scopedCache || typeof scopedCache[methodName] !== "function") {
            throw bridgeError(
                "transport_unavailable",
                `Plugin cache storage (cache.${methodName}) is unavailable in this environment.`
            );
        }
        return scopedCache;
    };
    table.set("cache.clear", (params) =>
        requireScopedCache("clear").clear({
            expectedVaultEpoch: parseExpectedVaultEpoch(params.expectedVaultEpoch),
            scope: params.scope ?? "persistent",
        })
    );
    table.set("cache.delete", (params) =>
        requireScopedCache("delete").delete(params.key, {
            expectedVaultEpoch: parseExpectedVaultEpoch(params.expectedVaultEpoch),
            scope: params.scope ?? "persistent",
        })
    );
    table.set("cache.get", (params) =>
        requireScopedCache("get").get(params.key, { scope: params.scope ?? "persistent" })
    );
    table.set("cache.list", (params) =>
        requireScopedCache("list").list({
            prefix: params.prefix ?? null,
            scope: params.scope ?? "persistent",
        })
    );
    table.set("cache.put", (params) =>
        requireScopedCache("put").put(params.key, params.dataBase64, {
            contentType: params.contentType ?? null,
            expectedVaultEpoch: parseExpectedVaultEpoch(params.expectedVaultEpoch),
            scope: params.scope ?? "persistent",
        })
    );
    table.set("cache.stats", () => requireScopedCache("stats").stats());
    // Secrets RPC strictly uses the host-bound `scopedSecrets` (never accepts `params.pluginId`).
    const requireScopedSecrets = (methodName) => {
        if (!scopedSecrets || typeof scopedSecrets[methodName] !== "function") {
            throw bridgeError(
                "transport_unavailable",
                `Plugin secret storage (secrets.${methodName}) is unavailable in this environment.`
            );
        }
        return scopedSecrets;
    };
    table.set("secrets.delete", (params) =>
        requireScopedSecrets("delete").delete(params.key, { scope: params.scope ?? "vault" })
    );
    table.set("secrets.get", (params) =>
        requireScopedSecrets("get").get(params.key, { scope: params.scope ?? "vault" })
    );
    table.set("secrets.getStorageStatus", (params) =>
        requireScopedSecrets("getStorageStatus").getStorageStatus({
            scope: params.scope ?? "vault",
        })
    );
    table.set("secrets.has", (params) =>
        requireScopedSecrets("has").has(params.key, { scope: params.scope ?? "vault" })
    );
    table.set("secrets.set", (params) =>
        requireScopedSecrets("set").set(params.key, params.value, {
            scope: params.scope ?? "vault",
        })
    );
    table.set("log.batch", (params) => {
        if (!Array.isArray(params.entries)) {
            throw bridgeError("invalid_params", "log.batch requires an array of log entries.");
        }
        const sanitizedEntries = [];
        for (let index = 0; index < Math.min(params.entries.length, 32); index += 1) {
            const entry = params.entries[index];
            if (isPlainObject(entry)) {
                sanitizedEntries.push({
                    event: String(entry.event ?? "plugin.event"),
                    fields: isPlainObject(entry.fields) ? entry.fields : {},
                    level: String(entry.level ?? "info"),
                    message: typeof entry.message === "string" ? entry.message : null,
                });
            }
        }
        return typeof scopedLog.batch === "function"
            ? scopedLog.batch(sanitizedEntries)
            : Promise.resolve({ droppedCount: sanitizedEntries.length, recordedCount: 0 });
    });
    table.set("log.event", (params) =>
        scopedLog.event(
            String(params.level ?? "info"),
            String(params.event ?? "plugin.event"),
            isPlainObject(params.fields) ? params.fields : {},
            typeof params.message === "string" ? params.message : null
        )
    );
    table.set("state.clear", (params) => {
        const expectedVaultEpoch = parseExpectedVaultEpoch(params.expectedVaultEpoch);
        return typeof scopedState?.clear === "function"
            ? Promise.resolve(scopedState.clear(expectedVaultEpoch)).then((saved) => ({ saved: Boolean(saved) }))
            : scopedTransport.pluginClearWorkspaceState(pluginId, expectedVaultEpoch);
    });
    table.set("state.load", () =>
        typeof scopedState?.load === "function" ? scopedState.load() : scopedTransport.pluginGetWorkspaceState(pluginId)
    );
    table.set("state.save", (params) => {
        const version = parseStateVersion(params.version);
        const expectedVaultEpoch = parseExpectedVaultEpoch(params.expectedVaultEpoch);
        return typeof scopedState?.save === "function"
            ? Promise.resolve(scopedState.save(params.data, { expectedVaultEpoch, immediate: true, version })).then(
                  (saved) => ({ saved: Boolean(saved) })
              )
            : scopedTransport.pluginSaveWorkspaceState(pluginId, version, params.data, expectedVaultEpoch);
    });

    const requireWindowStateSurface = (methodName) => {
        if (surface !== "window" || typeof hostWindowId !== "string" || hostWindowId.length === 0) {
            throw bridgeError(
                "invalid_surface",
                `${methodName} is only available on mounted window surfaces.`
            );
        }
        if (scopedWindowState === null) {
            throw bridgeError(
                "transport_unavailable",
                "Per-window workspace state is unavailable in this environment."
            );
        }
        return scopedWindowState;
    };
    table.set("windowShell.state.clear", (params) => {
        const api = requireWindowStateSurface("windowShell.state.clear");
        const expectedVaultEpoch = parseExpectedVaultEpoch(params.expectedVaultEpoch);
        return Promise.resolve(api.clear(expectedVaultEpoch)).then((saved) => ({
            saved: Boolean(saved),
        }));
    });
    table.set("windowShell.state.load", () =>
        requireWindowStateSurface("windowShell.state.load").load()
    );
    table.set("windowShell.state.save", (params) => {
        const api = requireWindowStateSurface("windowShell.state.save");
        const version = parseStateVersion(params.version);
        const expectedVaultEpoch = parseExpectedVaultEpoch(params.expectedVaultEpoch);
        return Promise.resolve(
            api.save(params.data, { expectedVaultEpoch, immediate: true, version })
        ).then((saved) => ({ saved: Boolean(saved) }));
    });

    table.set("transport.call", (params) => {
        const command = String(params.command ?? "");
        if (command === "open_file_externally" && !isCore) {
            requireExternalLaunchActivation("open_file_externally");
        }
        return scopedTransport.call(command, isPlainObject(params.args) ? params.args : {});
    });
    table.set("transport.createBinaryVaultFile", (params) =>
        scopedTransport.pluginCreateBinaryVaultFile(pluginId, params.relativePath, params.bytesBase64 ?? "")
    );
    table.set("transport.getSyncRulesFor", (params) =>
        scopedTransport.pluginGetSyncRulesFor(pluginId, params.relativePath)
    );
    table.set("transport.invokePluginCommand", (params) =>
        scopedTransport.invokePluginCommand(pluginId, String(params.command ?? ""), params.payload ?? {})
    );
    table.set("transport.openFileExternally", (params) => {
        if (!isCore) {
            requireExternalLaunchActivation("transport.openFileExternally");
        }
        return invokeOptionalTransport("openFileExternally", [params.relativePath]);
    });
    table.set("transport.readVaultFileBase64", (params) =>
        scopedTransport.pluginReadVaultFileBase64(pluginId, params.relativePath)
    );
    table.set("transport.saveRawTextFile", (params) =>
        scopedTransport.pluginSaveRawTextFile(pluginId, params.relativePath, params.content, params.expectedRevision)
    );

    setTransport("cancelChangeGroup", (params) => [params.changeGroupId ?? params.groupId, params.reason ?? null]);
    setTransport("deleteEntity", (params) => [params.entityId, params.expectedRevision ?? null, params.changeGroupId ?? null]);
    setTransport("moveEntity", (params) => [params.entityId, params.newRelativePath, params.expectedRevision ?? null, params.changeGroupId ?? null]);
    setTransport("openVaultFile", (params) => [params.relativePath, params.mimeType ?? null]);
    setTransport("saveEntity", (params) => [params.file, params.expectedRevision, params.changeGroupId ?? null]);
    setTransport("saveRawNom", (params) => [params.entityId, params.rawSource, params.expectedRevision, params.changeGroupId ?? null]);
    setTransport("saveRawNomFile", (params) => [params.relativePath, params.rawSource, params.expectedRevision]);
    setTransport("validateRawNom", (params) => [params.rawSource, params.relativePath ?? null]);

    for (const methodName of REQUEST_OBJECT_TRANSPORT_METHODS) {
        setTransport(methodName, (params) => [params.request ?? params]);
    }
    for (const methodName of FILTER_TRANSPORT_METHODS) {
        setTransport(methodName, (params) => [params.filter ?? {}]);
    }
    for (const methodName of NO_ARG_TRANSPORT_METHODS) {
        setTransport(methodName, () => []);
    }
    for (const methodName of GROUP_ID_TRANSPORT_METHODS) {
        setTransport(methodName, (params) => [params.changeGroupId ?? params.groupId]);
    }
    for (const [methodName, paramKey, defaultEmptyObject] of SINGLE_KEY_TRANSPORT_METHODS) {
        setTransport(methodName, (params) => [
            defaultEmptyObject ? (params[paramKey] ?? {}) : params[paramKey],
        ]);
    }

    if (typeof loadPluginModule === "function") {
        table.set("plugin.loadModuleGraph", (params) => {
            const fromPath = typeof params.fromPath === "string" ? params.fromPath : "";
            const specifier = typeof params.specifier === "string" ? params.specifier : "";
            if (fromPath.length === 0 || specifier.length === 0) {
                throw bridgeError(
                    "invalid_params",
                    "plugin.loadModuleGraph requires non-empty fromPath and specifier strings."
                );
            }
            /** @type {Array<string>} */
            const knownPaths = [];
            if (Array.isArray(params.knownPaths)) {
                const maxKnown = Math.min(params.knownPaths.length, MAX_KNOWN_MODULE_PATHS);
                for (let index = 0; index < maxKnown; index += 1) {
                    const candidate = params.knownPaths[index];
                    if (
                        typeof candidate === "string" &&
                        candidate.length > 0 &&
                        candidate.length <= MAX_MODULE_PATH_CHARS
                    ) {
                        knownPaths.push(candidate);
                    }
                }
            }
            return loadPluginModule({ fromPath, knownPaths, specifier });
        });
    }

    attachFilesRpcMethods(table, scopedFiles);
    attachSystemFsRpcMethods(table, scopedSystemFs, pluginId, {
        getPluginDescriptor: typeof getPluginDescriptor === "function" ? resolveLivePlugin : null,
        isCore,
        isInteractiveAuthorized,
        requireExternalLaunchActivation,
    });
    table.set("previews.inspect", (params) => {
        if (typeof scopedPreviews?.inspect !== "function") {
            throw bridgeError("transport_unavailable", "File preview inspection is unavailable.");
        }
        return scopedPreviews.inspect(isPlainObject(params) ? params : {});
    });
    table.set("thumbnails.request", (params) => {
        if (typeof scopedThumbnailRpc !== "function") {
            throw bridgeError("transport_unavailable", "Thumbnail service is unavailable.");
        }
        return scopedThumbnailRpc(isPlainObject(params) ? params : {});
    });
    const dispatchCommandRun = (commandId, actionContext = null) => {
        const eventPayload =
            actionContext !== null && actionContext !== undefined
                ? { commandId, context: actionContext }
                : { commandId };
        if (typeof sendEvent === "function") {
            sendEvent("shell:command-run", eventPayload);
            return;
        }
        onCustomShellEvent?.("shell:command-run", eventPayload);
    };
    const dispatchContextMenuSelect = (itemToken) => {
        const eventPayload = { itemToken };
        if (typeof sendEvent === "function") {
            sendEvent("shell:context-menu-select", eventPayload);
            return;
        }
        onCustomShellEvent?.("shell:context-menu-select", eventPayload);
    };
    attachShellRpcMethods(
        table,
        shellApi,
        resolveLivePlugin,
        pluginId,
        isCore,
        resolvedFrameId,
        sendEvent,
        clipboardActionState,
        commandState,
        modalState,
        activeModalReleasers,
        onCustomShellEvent,
        dispatchCommandRun,
        dispatchContextMenuSelect,
        getFrameClientRect,
        isInteractiveAuthorized,
        requireExternalLaunchActivation,
        requestClipboardAction,
        hostWindowId
    );
    attachWindowShellRpcMethods(
        table,
        windowShellCallbacks,
        isInteractiveAuthorized,
        isModalOpen,
        recordSilentDenial
    );
    attachSurfaceRpcMethods(
        table,
        nomCallbacks,
        fileCallbacks,
        surfaceCallbacks,
        plugin,
        resolveLivePlugin,
        requireExternalLaunchActivation
    );
    return table;
}

/**
 * Truncates `value` to at most `maxLength` UTF-16 code units.
 * @param {string} value Source string.
 * @param {number} maxLength Maximum length ceiling.
 * @returns {string}
 */
export function clampString(value, maxLength) {
    return value.length > maxLength ? value.slice(0, maxLength) : value;
}

/**
 * Returns true when `value` is a plain JSON-compatible object (`Object.prototype` or `null` proto).
 * @param {unknown} value Candidate value.
 * @returns {boolean}
 */
export function isPlainObject(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/**
 * Records a validated host-side trusted user interaction timestamp for `globalObject` as the
 * fail-closed fallback when `navigator.userActivation` is unavailable.
 * @param {unknown} globalObject Target host global object.
 * @param {number} [timestampMs] Monotonic wall-clock timestamp in milliseconds.
 */
export function recordHostTrustedInteraction(globalObject, timestampMs = Date.now()) {
    if (
        !globalObject ||
        (typeof globalObject !== "object" && typeof globalObject !== "function") ||
        !Number.isFinite(timestampMs)
    ) {
        return;
    }
    const previous = LAST_TRUSTED_INTERACTION_BY_GLOBAL.get(globalObject);
    if (previous === undefined || timestampMs >= previous) {
        LAST_TRUSTED_INTERACTION_BY_GLOBAL.set(globalObject, timestampMs);
    }
}

/**
 * Resolves and WeakMap-caches the declared permission and approved host permission sets for a plugin.
 * @param {{ approvedHostPermissions?: Array<string>, permissions?: Array<string> } | null | undefined} plugin Plugin descriptor.
 * @returns {{ approvedHost: Set<string>, permissions: Set<string>, rawApprovedHost: Array<string> | null, rawPermissions: Array<string> | null }}
 */
export function resolvePluginEventPermissions(plugin) {
    if (!plugin || typeof plugin !== "object") {
        return EMPTY_PLUGIN_EVENT_PERMISSIONS;
    }
    const rawPermissions = Array.isArray(plugin.permissions) ? plugin.permissions : null;
    const rawApprovedHost = Array.isArray(plugin.approvedHostPermissions)
        ? plugin.approvedHostPermissions
        : null;
    const cached = PLUGIN_EVENT_PERMISSION_CACHE.get(plugin);
    if (
        cached !== undefined &&
        cached.rawPermissions === rawPermissions &&
        cached.rawApprovedHost === rawApprovedHost
    ) {
        return cached;
    }
    const entry = {
        approvedHost: new Set(rawApprovedHost ?? []),
        permissions: new Set(rawPermissions ?? []),
        rawApprovedHost,
        rawPermissions,
    };
    PLUGIN_EVENT_PERMISSION_CACHE.set(plugin, entry);
    return entry;
}

function attachFilesRpcMethods(table, scopedFiles) {
    if (scopedFiles === null) {
        return;
    }
    table.set("files.batchUpdateVaultFileTags", (params) =>
        scopedFiles.batchUpdateVaultFileTags(
            Array.isArray(params.relativePaths) ? params.relativePaths : [],
            Array.isArray(params.addTags) ? params.addTags : [],
            Array.isArray(params.removeTags) ? params.removeTags : []
        )
    );
    table.set("files.copyFolder", (params) => scopedFiles.copyFolder(params.sourceRelativePath, params.targetRelativePath));
    table.set("files.copyVaultFile", (params) => scopedFiles.copyVaultFile(params.sourceRelativePath, params.targetRelativePath));
    table.set("files.createBinaryVaultFile", (params) => scopedFiles.createBinaryVaultFile(params.relativePath, params.bytesBase64 ?? ""));
    table.set("files.createRawTextFile", (params) => scopedFiles.createRawTextFile(params.relativePath, params.content ?? ""));
    table.set("files.deleteFolder", (params) => scopedFiles.deleteFolder(params.relativePath, { recursive: Boolean(params.recursive) }));
    table.set("files.deleteVaultFile", (params) => scopedFiles.deleteVaultFile(params.relativePath, params.expectedRevision ?? null));
    table.set("files.getVaultFileTags", (params) => scopedFiles.getVaultFileTags(params.relativePath));
    table.set("files.listVaultFileTags", (params) =>
        scopedFiles.listVaultFileTags(isPlainObject(params.filter) ? params.filter : {})
    );
    table.set("files.moveFolder", (params) => scopedFiles.moveFolder(params.oldRelativePath, params.newRelativePath));
    table.set("files.moveVaultFile", (params) => scopedFiles.moveVaultFile(params.oldRelativePath, params.newRelativePath, params.expectedRevision ?? null));
    table.set("files.probeVaultMedia", (params) => scopedFiles.probeVaultMedia(params.relativePath));
    table.set("files.renameFolder", (params) => scopedFiles.renameFolder(params.oldRelativePath, params.newName));
    table.set("files.setVaultFileTags", (params) =>
        scopedFiles.setVaultFileTags(params.relativePath, Array.isArray(params.tags) ? params.tags : [])
    );
}

function attachShellRpcMethods(
    table,
    shellApi,
    resolveLivePlugin,
    pluginId,
    isCore,
    frameId,
    sendEvent,
    clipboardActionState,
    commandState,
    modalState,
    activeModalReleasers,
    onCustomShellEvent,
    dispatchCommandRun,
    dispatchContextMenuSelect,
    getFrameClientRect,
    isInteractiveAuthorized,
    requireExternalLaunchActivation,
    requestClipboardAction,
    hostWindowId = null
) {
    if (shellApi === null) {
        return;
    }
    const getLivePluginPermissions = () => resolvePluginEventPermissions(resolveLivePlugin());
    /** @type {Set<string>} */
    const frameHeldCommandKeys = new Set();
    /** @type {Map<string, () => void>} */
    const registeredClipboardActions = new Map();
    const registeredMediaSessions = new Map();
    if (typeof sendEvent === "function") {
        commandState.frameSendersById.set(frameId, sendEvent);
    }
    const disposeCommandEntry = (registryKey, entry) => {
        if (commandState.entries.get(registryKey) === entry) {
            commandState.entries.delete(registryKey);
        }
        commandState.activeCount = commandState.entries.size;
        if (typeof entry.disposeHost === "function") {
            try {
                entry.disposeHost();
            } catch {
                // Isolate host command cleanup errors on teardown.
            }
        }
    };
    const releaseFrameCommands = () => {
        commandState.frameSendersById.delete(frameId);
        for (const registryKey of [...frameHeldCommandKeys]) {
            frameHeldCommandKeys.delete(registryKey);
            const entry = commandState.entries.get(registryKey);
            if (!entry) {
                continue;
            }
            entry.holders.delete(frameId);
            if (entry.holders.size === 0 && entry.routing !== "spawn_or_focus") {
                disposeCommandEntry(registryKey, entry);
            }
        }
    };
    activeModalReleasers.add(releaseFrameCommands);
    const shellRecord = /** @type {Record<string, any>} */ (shellApi);
    const hasClipboardPermission = (permission) => {
        const livePlugin = resolveLivePlugin();
        if (!livePlugin || !isPluginActive(/** @type {PluginDescriptor} */ (livePlugin))) {
            return false;
        }
        const pluginPermissions = resolvePluginEventPermissions(livePlugin);
        if (!pluginPermissions.permissions.has(permission)) {
            return false;
        }
        return isCore || pluginPermissions.approvedHost.has(permission);
    };
    const requireClipboardPermission = (permission, methodLabel) => {
        if (!hasClipboardPermission(permission)) {
            throw bridgeError(
                "permission_denied",
                `Plugin ${pluginId} lacks declared and approved host permission ${permission} for ${methodLabel}.`
            );
        }
    };
    const runInteractiveModal = async (invokeModal) => {
        if (modalState.activeCount >= MAX_CONCURRENT_PLUGIN_MODALS) {
            throw bridgeError("too_many_requests", "Plugin already has an active interactive modal dialog.");
        }
        modalState.activeCount += 1;
        let released = false;
        const release = () => {
            if (!released) {
                released = true;
                activeModalReleasers.delete(release);
                modalState.activeCount = Math.max(0, modalState.activeCount - 1);
            }
        };
        activeModalReleasers.add(release);
        try {
            return await invokeModal();
        } finally {
            release();
        }
    };

    table.set("shell.closeSettings", () => (shellApi.closeSettings(), true));
    table.set("shell.closeWindow", (params) => shellApi.closeWindow(String(params.windowId ?? "")));
    table.set("shell.copyText", (params) => {
        requireClipboardPermission("clipboard:write", "shell.copyText");
        return shellApi.copyText(String(params.text ?? ""));
    });
    table.set("shell.clipboard.clear", () => {
        requireClipboardPermission("clipboard:write", "shell.clipboard.clear");
        return typeof shellRecord.clipboard?.clear === "function"
            ? shellRecord.clipboard.clear()
            : false;
    });
    table.set("shell.clipboard.consumeCut", (params) => {
        requireClipboardPermission("clipboard:read", "shell.clipboard.consumeCut");
        return typeof shellRecord.clipboard?.consumeCut === "function"
            ? shellRecord.clipboard.consumeCut(
                  typeof params.expectedItemId === "string" ? params.expectedItemId : null
              )
            : false;
    });
    table.set("shell.clipboard.executeAction", (params) => {
        requireClipboardPermission("clipboard:read", "shell.clipboard.executeAction");
        return typeof shellRecord.clipboard?.executeAction === "function"
            ? shellRecord.clipboard.executeAction(
                  String(params.actionId ?? ""),
                  isPlainObject(params.surfaceContext) ? params.surfaceContext : {}
              )
            : { accepted: false, consumeCut: false, effect: "none", message: null };
    });
    table.set("shell.clipboard.getCutState", () => {
        if (
            !hasClipboardPermission("clipboard:write") &&
            !hasClipboardPermission("clipboard:read")
        ) {
            throw bridgeError(
                "permission_denied",
                `Plugin ${pluginId} lacks declared and approved host permission clipboard:read or clipboard:write for shell.clipboard.getCutState.`
            );
        }
        return typeof shellRecord.clipboard?.getCutState === "function"
            ? shellRecord.clipboard.getCutState()
            : { active: false, itemId: null, keys: [], revision: 0, sourceWindowId: null };
    });
    table.set("shell.clipboard.getInfo", () => {
        requireClipboardPermission("clipboard:read", "shell.clipboard.getInfo");
        return typeof shellRecord.clipboard?.getInfo === "function"
            ? shellRecord.clipboard.getInfo()
            : null;
    });
    table.set("shell.clipboard.paste", (params) => {
        requireClipboardPermission("clipboard:read", "shell.clipboard.paste");
        return typeof shellRecord.clipboard?.paste === "function"
            ? shellRecord.clipboard.paste(
                  isPlainObject(params.surfaceContext) ? params.surfaceContext : {}
              )
            : { accepted: false, consumeCut: false, effect: "none", message: null };
    });
    table.set("shell.clipboard.read", () => {
        requireClipboardPermission("clipboard:read", "shell.clipboard.read");
        return typeof shellRecord.clipboard?.read === "function"
            ? shellRecord.clipboard.read()
            : null;
    });
    table.set("shell.clipboard.registerAction", (params) => {
        requireClipboardPermission("clipboard:read", "shell.clipboard.registerAction");
        if (
            typeof shellRecord.clipboard?.registerAction !== "function" ||
            typeof requestClipboardAction !== "function"
        ) {
            throw bridgeError(
                "transport_unavailable",
                "Clipboard action registration is unavailable in this environment."
            );
        }
        const normalized = normalizeClipboardActionSpec(params, pluginId);
        if (!normalized.ok || normalized.value === null) {
            throw bridgeError(
                "invalid_params",
                normalized.reason || "Invalid clipboard action specification."
            );
        }
        const actionId = normalized.value.actionId;
        const existingOwner = clipboardActionState.owners.get(actionId) ?? null;
        if (
            existingOwner === null &&
            !isCore &&
            clipboardActionState.activeCount >= MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN
        ) {
            throw bridgeError(
                "too_many_requests",
                `Plugin ${pluginId} exceeded maximum registered clipboard actions (${MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN}).`
            );
        }
        existingOwner?.();
        const disposeHostAction = shellRecord.clipboard.registerAction({
            ...normalized.value,
            run: (payload, surfaceContext) => {
                if (!hasClipboardPermission("clipboard:read")) {
                    return Promise.resolve({
                        accepted: false,
                        consumeCut: false,
                        effect: "none",
                        message: null,
                    });
                }
                return requestClipboardAction(actionId, payload, surfaceContext);
            },
        });
        clipboardActionState.activeCount += 1;
        let released = false;
        const releaseAction = () => {
            if (released) {
                return;
            }
            released = true;
            if (registeredClipboardActions.get(actionId) === releaseAction) {
                registeredClipboardActions.delete(actionId);
            }
            activeModalReleasers.delete(releaseAction);
            if (clipboardActionState.owners.get(actionId) === releaseAction) {
                clipboardActionState.owners.delete(actionId);
                clipboardActionState.activeCount = Math.max(
                    0,
                    clipboardActionState.activeCount - 1
                );
            }
            if (typeof disposeHostAction === "function") {
                try {
                    disposeHostAction();
                } catch {
                    // Isolate host clipboard action cleanup errors on teardown.
                }
            }
        };
        clipboardActionState.owners.set(actionId, releaseAction);
        registeredClipboardActions.set(actionId, releaseAction);
        activeModalReleasers.add(releaseAction);
        return { actionId };
    });
    table.set("shell.clipboard.resolvePasteMenu", async (params) => {
        requireClipboardPermission("clipboard:read", "shell.clipboard.resolvePasteMenu");
        if (typeof shellRecord.clipboard?.resolvePasteMenu !== "function") {
            return [];
        }
        const items = await shellRecord.clipboard.resolvePasteMenu(
            isPlainObject(params.surfaceContext) ? params.surfaceContext : {}
        );
        return Array.isArray(items)
            ? items.map((item) => ({
                  actionId: item.actionId,
                  icon: item.icon ?? null,
                  label: item.label,
                  priority: item.priority,
              }))
            : [];
    });
    table.set("shell.clipboard.syncFromOs", () => {
        requireClipboardPermission("clipboard:read", "shell.clipboard.syncFromOs");
        return typeof shellRecord.clipboard?.syncFromOs === "function"
            ? shellRecord.clipboard.syncFromOs()
            : null;
    });
    table.set("shell.clipboard.unregisterAction", (params) => {
        const rawId = typeof params.actionId === "string" ? params.actionId.trim() : "";
        const scopedId =
            rawId.length === 0
                ? ""
                : rawId.startsWith(`${pluginId}:`)
                  ? rawId
                  : `${pluginId}:${rawId}`;
        const release = registeredClipboardActions.get(scopedId);
        if (release === undefined) {
            return false;
        }
        release();
        return true;
    });
    table.set("shell.clipboard.write", (params) => {
        requireClipboardPermission("clipboard:write", "shell.clipboard.write");
        if (!isPlainObject(params.spec)) {
            throw bridgeError("invalid_params", "shell.clipboard.write requires a spec object.");
        }
        return typeof shellRecord.clipboard?.write === "function"
            ? shellRecord.clipboard.write(params.spec)
            : null;
    });
    table.set("shell.clipboard.writeImage", (params) => {
        requireClipboardPermission("clipboard:write", "shell.clipboard.writeImage");
        if (typeof params.pngBase64 !== "string" || params.pngBase64.length === 0) {
            throw bridgeError(
                "invalid_params",
                "shell.clipboard.writeImage requires a non-empty PNG base64 string."
            );
        }
        return typeof shellRecord.clipboard?.writeImage === "function"
            ? shellRecord.clipboard.writeImage(params.pngBase64)
            : false;
    });
    table.set("shell.focusWindow", (params) => shellApi.focusWindow(String(params.windowId ?? "")));
    table.set("shell.emit", (params) => {
        const eventName = params.eventName;
        if (isReservedShellEventTopic(eventName, { external: !isCore })) {
            throw bridgeError("permission_denied", `Plugins may not emit reserved shell event topic ${String(eventName)}.`);
        }
        shellApi.emit(String(eventName), params.payload);
        onCustomShellEvent?.(String(eventName), params.payload);
        return true;
    });
    for (const methodName of [
        "getFocusedWindowId",
        "getOpenWindows",
        "getPlatformCapabilities",
        "getTheme",
        "getVaultEpoch",
    ]) {
        table.set(`shell.${methodName}`, () => shellApi[methodName]());
    }
    table.set("shell.getVaultSnapshot", () => {
        const pluginPermissions = getLivePluginPermissions();
        if (!isCore && !pluginPermissions.permissions.has("file:read")) {
            throw bridgeError("permission_denied", `Plugin ${pluginId} lacks required permission file:read.`);
        }
        const snapshot =
            typeof shellApi.getVaultSnapshot === "function" ? shellApi.getVaultSnapshot() : null;
        if (!snapshot || typeof snapshot !== "object") {
            return null;
        }
        return {
            fileCount: Number.isFinite(snapshot.fileCount) ? snapshot.fileCount : 0,
            vaultName: typeof snapshot.vaultName === "string" ? snapshot.vaultName : "",
            vaultPath: typeof snapshot.vaultPath === "string" ? snapshot.vaultPath : "",
        };
    });
    table.set("shell.media.getActiveSession", () =>
        typeof shellRecord.media?.getActiveSession === "function"
            ? shellRecord.media.getActiveSession()
            : null
    );
    table.set("shell.media.registerSession", (params) => {
        if (typeof shellRecord.media?.registerSession !== "function") {
            return { sessionId: null };
        }
        const localSessionId =
            typeof params.sessionId === "string" && params.sessionId.trim().length > 0
                ? clampString(params.sessionId.trim(), 64)
                : "";
        if (localSessionId.length === 0) {
            throw bridgeError("invalid_params", "shell.media.registerSession requires sessionId.");
        }
        const existing = registeredMediaSessions.get(localSessionId);
        if (existing) {
            existing.release();
        }
        const dispatchCommand = (action, seconds = undefined) => {
            if (typeof sendEvent === "function") {
                sendEvent(
                    "shell:media-session-command",
                    seconds === undefined
                        ? { action, sessionId: localSessionId }
                        : { action, seconds, sessionId: localSessionId }
                );
            }
        };
        const hostHandle = shellRecord.media.registerSession({
            canNext: Boolean(params.canNext),
            canPrevious: Boolean(params.canPrevious),
            canSeek: params.canSeek !== false,
            currentTimeSeconds:
                typeof params.currentTimeSeconds === "number" ? params.currentTimeSeconds : 0,
            durationSeconds:
                typeof params.durationSeconds === "number" ? params.durationSeconds : 0,
            kind: params.kind === "video" ? "video" : "audio",
            onFocusSource: () => dispatchCommand("focusSource"),
            onNext: () => dispatchCommand("next"),
            onPause: () => dispatchCommand("pause"),
            onPlay: () => dispatchCommand("play"),
            onPrevious: () => dispatchCommand("previous"),
            onSeekTo: (seconds) => dispatchCommand("seekTo", seconds),
            onStop: () => dispatchCommand("stop"),
            playbackRate: typeof params.playbackRate === "number" ? params.playbackRate : 1,
            playing: Boolean(params.playing),
            subtitle: typeof params.subtitle === "string" ? params.subtitle : "",
            title: typeof params.title === "string" ? params.title : "",
            windowId: hostWindowId ?? null,
        });
        if (!hostHandle) {
            return { sessionId: null };
        }
        let released = false;
        const release = () => {
            if (released) {
                return;
            }
            released = true;
            if (registeredMediaSessions.get(localSessionId)?.release === release) {
                registeredMediaSessions.delete(localSessionId);
            }
            activeModalReleasers.delete(release);
            hostHandle.unregister();
        };
        registeredMediaSessions.set(localSessionId, { handle: hostHandle, release });
        activeModalReleasers.add(release);
        return { sessionId: localSessionId };
    });
    table.set("shell.media.unregisterSession", (params) => {
        const localSessionId =
            typeof params.sessionId === "string" ? params.sessionId.trim() : "";
        const entry = registeredMediaSessions.get(localSessionId);
        if (!entry) {
            return false;
        }
        entry.release();
        return true;
    });
    table.set("shell.media.updateSession", (params) => {
        const localSessionId =
            typeof params.sessionId === "string" ? params.sessionId.trim() : "";
        const entry = registeredMediaSessions.get(localSessionId);
        if (!entry || !isPlainObject(params.patch)) {
            return false;
        }
        entry.handle.update(params.patch);
        return true;
    });
    table.set("shell.notify", (params) => {
        const tone =
            params.tone === "error" || params.tone === "warn" || params.tone === "success"
                ? params.tone
                : "info";
        shellApi.notify(clampString(String(params.message ?? ""), MAX_MODAL_BODY_CHARS), tone);
        return true;
    });
    table.set("shell.openContextMenu", (params) => {
        if (!isInteractiveAuthorized()) {
            throw bridgeError(
                "permission_denied",
                `Plugin ${pluginId} requires active focus to invoke shell.openContextMenu.`,
                "not_interactive"
            );
        }
        if (typeof shellRecord.openContextMenu !== "function") {
            throw bridgeError(
                "transport_unavailable",
                "Context menu host is unavailable in this environment."
            );
        }
        const hostCoords = translateIframeContextMenuCoords(
            params.clientX,
            params.clientY,
            typeof getFrameClientRect === "function" ? getFrameClientRect() : null
        );
        const sanitizedContext = sanitizeExternalContextMenuContext(params.context, pluginId);
        const sanitizedItems = sanitizeExternalContextMenuItems(
            params.items,
            dispatchContextMenuSelect,
            1,
            { count: 0 }
        );
        const sanitizedTrigger = sanitizeExternalContextMenuTrigger(params.trigger);
        shellRecord.openContextMenu({
            clientX: hostCoords.clientX,
            clientY: hostCoords.clientY,
            context: sanitizedContext,
            includeGlobal: Boolean(params.includeGlobal),
            items: sanitizedItems,
            trigger: sanitizedTrigger,
        });
        return true;
    });
    table.set("shell.openEntity", (params) =>
        shellApi.openEntity(
            String(params.entityId ?? ""),
            typeof params.blockId === "string" ? params.blockId : null,
            isPlainObject(params.options) ? params.options : {}
        )
    );
    table.set("shell.openExternalLink", (params) => {
        if (!isCore) {
            requireExternalLaunchActivation("shell.openExternalLink");
        }
        return typeof shellApi.openExternalLink === "function"
            ? shellApi.openExternalLink(
                  /** @type {LinkTargetKind} */ (String(params.kind ?? "")),
                  String(params.target ?? ""),
                  isPlainObject(params.options) ? params.options : {}
              )
            : false;
    });
    table.set("shell.openSettings", (params) => {
        shellApi.openSettings(
            isCore ? params.tabId : normalizeExternalSettingsTabId(pluginId, params.tabId)
        );
        return true;
    });
    table.set("shell.openSystemFile", (params) => {
        if (!isCore) {
            requireExternalLaunchActivation("shell.openSystemFile");
        } else if (!isInteractiveAuthorized()) {
            throw bridgeError(
                "permission_denied",
                `Plugin ${pluginId} requires active focus to invoke shell.openSystemFile.`,
                "not_interactive"
            );
        }
        const pluginPermissions = getLivePluginPermissions();
        if (
            !pluginPermissions.permissions.has("system_fs:read") ||
            (!isCore && !pluginPermissions.approvedHost.has("system_fs:read"))
        ) {
            throw bridgeError(
                "permission_denied",
                `Plugin ${pluginId} lacks declared and approved host permission system_fs:read.`
            );
        }
        return typeof shellApi.openSystemFile === "function"
            ? shellApi.openSystemFile(
                  String(params.absolutePath ?? ""),
                  isPlainObject(params.options) ? params.options : {}
              )
            : false;
    });
    table.set("shell.openVaultFile", (params) =>
        typeof shellApi.openVaultFile === "function"
            ? shellApi.openVaultFile(
                  String(params.relativePath ?? ""),
                  isPlainObject(params.options) ? params.options : {}
              )
            : false
    );
    const canonicalCommandKey = (rawCommandId) =>
        !isCore && pluginId.length > 0 && !rawCommandId.startsWith(`${pluginId}:`)
            ? `${pluginId}:${rawCommandId}`
            : rawCommandId;
    const executeCoordinatedEntry = (entry, actionContext) => {
        if (typeof commandState.dispatchCommand === "function") {
            commandState.dispatchCommand(entry, actionContext);
            return;
        }
        dispatchCommandRun(entry.commandId, actionContext);
    };
    const registerHostActionOrCommand = (params) => {
        const registerFn =
            typeof shellRecord.registerAction === "function"
                ? shellRecord.registerAction
                : shellRecord.registerCommand;
        if (typeof registerFn !== "function") {
            throw bridgeError("transport_unavailable", "Command registration is unavailable in this environment.");
        }
        const livePlugin = resolveLivePlugin();
        const sanitized = sanitizeCommandSpec(params, pluginId, isCore, livePlugin);
        const registryKey = canonicalCommandKey(sanitized.id);
        const existingEntry = commandState.entries.get(registryKey) ?? null;
        if (existingEntry !== null) {
            const specChanged = JSON.stringify(existingEntry.spec) !== JSON.stringify(sanitized);
            if (specChanged) {
                const previousDispose = existingEntry.disposeHost;
                const previousSpec = existingEntry.spec;
                const previousCommandId = existingEntry.commandId;
                const previousRouting = existingEntry.routing;
                const previousTargetWindowTypeId = existingEntry.targetWindowTypeId;
                if (typeof previousDispose === "function") {
                    try {
                        previousDispose();
                    } catch {
                        // Isolate prior host disposer error during replacement.
                    }
                }
                existingEntry.commandId = sanitized.id;
                existingEntry.routing = sanitized.routing;
                existingEntry.spec = sanitized;
                existingEntry.targetWindowTypeId = sanitized.windowTypeId ?? null;
                try {
                    const nextDispose = registerFn({
                        ...sanitized,
                        run: (actionContext) => executeCoordinatedEntry(existingEntry, actionContext),
                    });
                    existingEntry.disposeHost =
                        typeof nextDispose === "function" ? nextDispose : () => {};
                } catch (error) {
                    existingEntry.commandId = previousCommandId;
                    existingEntry.routing = previousRouting;
                    existingEntry.spec = previousSpec;
                    existingEntry.targetWindowTypeId = previousTargetWindowTypeId;
                    try {
                        const restoredDispose = registerFn({
                            ...previousSpec,
                            run: (actionContext) =>
                                executeCoordinatedEntry(existingEntry, actionContext),
                        });
                        existingEntry.disposeHost =
                            typeof restoredDispose === "function" ? restoredDispose : () => {};
                    } catch {
                        commandState.entries.delete(registryKey);
                        commandState.activeCount = commandState.entries.size;
                    }
                    throw bridgeError(
                        "invalid_params",
                        error instanceof Error
                            ? error.message
                            : "Invalid command or action specification."
                    );
                }
            }
            existingEntry.holders.add(frameId);
            frameHeldCommandKeys.add(registryKey);
            commandState.activeCount = commandState.entries.size;
            return true;
        }
        if (!isCore && commandState.entries.size >= MAX_COMMANDS_PER_EXTERNAL_PLUGIN) {
            throw bridgeError(
                "too_many_requests",
                `Plugin ${pluginId} exceeded maximum registered commands (${MAX_COMMANDS_PER_EXTERNAL_PLUGIN}).`
            );
        }
        const entry = {
            commandId: sanitized.id,
            disposeHost: () => {},
            holders: new Set([frameId]),
            routing: sanitized.routing,
            spec: sanitized,
            targetWindowTypeId: sanitized.windowTypeId ?? null,
        };
        let disposeHostCommand;
        try {
            disposeHostCommand = registerFn({
                ...sanitized,
                run: (actionContext) => executeCoordinatedEntry(entry, actionContext),
            });
        } catch (error) {
            throw bridgeError(
                "invalid_params",
                error instanceof Error ? error.message : "Invalid command or action specification."
            );
        }
        entry.disposeHost = typeof disposeHostCommand === "function" ? disposeHostCommand : () => {};
        commandState.entries.set(registryKey, entry);
        commandState.activeCount = commandState.entries.size;
        frameHeldCommandKeys.add(registryKey);
        return true;
    };
    const unregisterHostActionOrCommand = (params) => {
        const commandId = sanitizeCommandId(params.id);
        if (commandId === null) {
            throw bridgeError("invalid_params", "Command id must be a non-empty string matching [a-z0-9:_-]+.");
        }
        const registryKey = canonicalCommandKey(commandId);
        const entry = commandState.entries.get(registryKey);
        if (!entry) {
            return false;
        }
        const removed = entry.holders.delete(frameId);
        frameHeldCommandKeys.delete(registryKey);
        if (entry.holders.size === 0) {
            disposeCommandEntry(registryKey, entry);
        }
        return removed || entry.holders.size === 0;
    };
    table.set("shell.registerAction", registerHostActionOrCommand);
    table.set("shell.registerCommand", registerHostActionOrCommand);
    table.set("shell.showConfirm", (params) =>
        runInteractiveModal(() =>
            shellApi.showConfirm({
                body: typeof params.body === "string" ? clampString(params.body, MAX_MODAL_BODY_CHARS) : "",
                cancelLabel: clampOptionalString(params.cancelLabel, MAX_LABEL_CHARS),
                confirmDanger: Boolean(params.confirmDanger),
                confirmLabel: clampOptionalString(params.confirmLabel, MAX_LABEL_CHARS),
                title: clampString(String(params.title ?? "Confirm"), MAX_TITLE_CHARS),
            })
        )
    );
    table.set("shell.showPrompt", (params) =>
        runInteractiveModal(() =>
            shellApi.showPrompt({
                confirmLabel: clampOptionalString(params.confirmLabel, MAX_LABEL_CHARS),
                defaultValue: clampOptionalString(params.defaultValue, MAX_PROMPT_FIELD_CHARS),
                label: clampOptionalString(params.label, MAX_TITLE_CHARS),
                placeholder: clampOptionalString(params.placeholder, MAX_PROMPT_FIELD_CHARS),
                selectStem: Boolean(params.selectStem),
                title: clampString(String(params.title ?? "Input"), MAX_TITLE_CHARS),
            })
        )
    );
    table.set("shell.spawnWindow", (params) =>
        shellApi.spawnWindow(String(params.typeId ?? ""), isPlainObject(params.options) ? params.options : {})
    );
    table.set("shell.unregisterAction", unregisterHostActionOrCommand);
    table.set("shell.unregisterCommand", unregisterHostActionOrCommand);
}

function attachSurfaceRpcMethods(
    table,
    nomCallbacks,
    fileCallbacks,
    surfaceCallbacks,
    plugin,
    resolveLivePlugin,
    requireExternalLaunchActivation
) {
    const isCore = plugin?.origin === "core";
    const pluginId = String(plugin?.id ?? "");
    if (nomCallbacks !== null) {
        const setNom = (method, handler) =>
            table.set(method, (params) => {
                handler(params);
                return true;
            });
        const setNomResult = (method, handler) =>
            table.set(method, (params) =>
                Promise.resolve(handler(params)).then((result) =>
                    result === undefined ? true : Boolean(result)
                )
            );
        const requirePlainParam = (value, message) => {
            if (!isPlainObject(value)) {
                throw bridgeError("invalid_params", message);
            }
            return value;
        };
        setNom("nom.cancelInline", () => nomCallbacks.onCancelInline?.());
        setNomResult("nom.commitInline", () => nomCallbacks.onCommitInline?.());
        setNom("nom.dirtyChange", () => nomCallbacks.onDirtyChange?.());
        for (const [method, paramKey, callbackName, label] of [
            ["nom.inputBlock", "block", "onInputBlock", "block"],
            ["nom.inputFile", "file", "onInputFile", "file"],
        ]) {
            setNom(method, (params) =>
                nomCallbacks[callbackName]?.(
                    requirePlainParam(
                        params[paramKey],
                        `${method} requires a plain object ${label} payload.`
                    )
                )
            );
        }
        for (const [method, paramKey, callbackName, label] of [
            ["nom.mutateBlock", "block", "onMutateBlock", "block"],
            ["nom.mutateFile", "file", "onMutateFile", "file"],
        ]) {
            setNomResult(method, (params) =>
                nomCallbacks[callbackName]?.(
                    requirePlainParam(
                        params[paramKey],
                        `${method} requires a plain object ${label} payload.`
                    )
                )
            );
        }
        setNom("nom.navigateEntity", (params) =>
            nomCallbacks.onNavigateEntity?.(String(params.entityId ?? ""), params.blockPath ?? null)
        );
        setNomResult("nom.openExternalLink", (params) => {
            if (!isCore) {
                requireExternalLaunchActivation("nom.openExternalLink");
            }
            return typeof nomCallbacks.onOpenExternalLink === "function"
                ? nomCallbacks.onOpenExternalLink(
                      /** @type {LinkTargetKind} */ (String(params.kind ?? "")),
                      String(params.target ?? ""),
                      isPlainObject(params.options) ? params.options : {}
                  )
                : false;
        });
        setNom("nom.registerCardChrome", (params) =>
            nomCallbacks.onRegisterCardChrome?.(params.chrome === "framed" ? "framed" : "default")
        );
        setNom("nom.registerCommitMode", (params) =>
            nomCallbacks.onRegisterCommitMode?.(params.mode === "enter" ? "enter" : "ctrl-enter")
        );
        setNom("nom.reportHeight", (params) => {
            const heightPx = Number(params.heightPx);
            if (Number.isFinite(heightPx) && typeof nomCallbacks.onReportHeight === "function") {
                nomCallbacks.onReportHeight(heightPx);
            }
        });
        setNom("nom.startEdit", (params) => nomCallbacks.onStartEdit?.(params.focusHint ?? null));
    }

    if (fileCallbacks !== null && typeof fileCallbacks.onOpenExternally === "function") {
        table.set("file.openExternally", () => {
            const livePlugin = resolveLivePlugin();
            if (!livePlugin || !isPluginActive(/** @type {PluginDescriptor} */ (livePlugin))) {
                throw bridgeError("plugin_disabled", `Plugin ${pluginId} is not active.`);
            }
            const livePermissions = resolvePluginEventPermissions(livePlugin);
            const liveIsCore = livePlugin.origin === "core";
            if (!livePermissions.permissions.has("file:read")) {
                throw bridgeError(
                    "permission_denied",
                    `Plugin ${pluginId} lacks required permission file:read.`
                );
            }
            if (!liveIsCore) {
                if (
                    !livePermissions.permissions.has("os:launch") ||
                    !livePermissions.approvedHost.has("os:launch")
                ) {
                    throw bridgeError(
                        "permission_denied",
                        `Plugin ${pluginId} lacks declared and approved host permission os:launch.`
                    );
                }
                requireExternalLaunchActivation("file.openExternally");
            }
            fileCallbacks.onOpenExternally();
            return true;
        });
    }

    if (surfaceCallbacks !== null && typeof surfaceCallbacks.onReportHeight === "function") {
        table.set("surface.reportHeight", (params) => {
            const heightPx = Number(params.heightPx);
            if (!Number.isFinite(heightPx) || heightPx <= 0) {
                throw bridgeError(
                    "invalid_params",
                    "surface.reportHeight requires a finite positive heightPx."
                );
            }
            surfaceCallbacks.onReportHeight(heightPx);
            return true;
        });
    }
}

function attachWindowShellRpcMethods(
    table,
    windowShellCallbacks,
    isInteractiveAuthorized,
    isModalOpen,
    recordSilentDenial
) {
    if (!windowShellCallbacks) {
        return;
    }
    const setAction = (method, handler) =>
        table.set(method, (params) => (handler(params), true));
    setAction("windowShell.close", () => windowShellCallbacks.close?.());
    table.set("windowShell.exitPresentationMode", async () => {
        if (typeof windowShellCallbacks.exitPresentationMode !== "function") {
            return windowShellCallbacks.getPresentationMode?.() ?? "normal";
        }
        return windowShellCallbacks.exitPresentationMode();
    });
    table.set("windowShell.focus", () => {
        if (isModalOpen() || !isInteractiveAuthorized()) {
            recordSilentDenial?.("windowShell.focus", "not_interactive");
            return false;
        }
        windowShellCallbacks.focus?.();
        return true;
    });
    table.set("windowShell.getMetrics", () => windowShellCallbacks.getMetrics?.() ?? null);
    table.set(
        "windowShell.getPresentationMode",
        () => windowShellCallbacks.getPresentationMode?.() ?? "normal"
    );
    setAction("windowShell.setBeforeCloseGuardActive", (params) => windowShellCallbacks.setBeforeCloseGuardActive?.(Boolean(params.active)));
    setAction("windowShell.setCaptureCloseStateActive", (params) => windowShellCallbacks.setCaptureCloseStateActive?.(Boolean(params.active)));
    setAction("windowShell.setCapturedCloseState", (params) => windowShellCallbacks.setCapturedCloseState?.(params.state ?? null));
    setAction("windowShell.setClipboardTargetConfig", (params) => {
        const accepts = normalizeTransferTypes(params.accepts);
        windowShellCallbacks.setClipboardTargetConfig?.({
            accepts,
            active: Boolean(params.active),
            hasCopy: Boolean(params.hasCopy),
            hasCut: Boolean(params.hasCut),
            hasPaste: Boolean(params.hasPaste),
            hasProbe: Boolean(params.hasProbe),
            priority:
                typeof params.priority === "number" && Number.isFinite(params.priority)
                    ? Math.round(params.priority)
                    : 100,
        });
    });
    setAction("windowShell.setDirty", (params) => windowShellCallbacks.setDirty?.(Boolean(params.dirty)));
    setAction("windowShell.setDropTargetConfig", (params) => {
        const accepts = normalizeTransferTypes(params.accepts);
        windowShellCallbacks.setDropTargetConfig?.({
            accepts,
            active: Boolean(params.active) && accepts.length > 0,
        });
    });
    setAction("windowShell.setHeaderActions", (params) => windowShellCallbacks.setHeaderActions?.(sanitizeHeaderActionDescriptors(params.actions)));
    setAction("windowShell.setHeaderBadge", (params) =>
        windowShellCallbacks.setHeaderBadge?.(
            typeof params.text === "string" ? clampString(params.text, MAX_LABEL_CHARS) : null,
            typeof params.tone === "string" ? params.tone : "info"
        )
    );
    setAction("windowShell.setIcon", (params) => {
        const iconName = sanitizeIconName(params.icon);
        if (iconName !== null) {
            windowShellCallbacks.setIcon?.(iconName);
        }
    });
    table.set("windowShell.setPresentationMode", async (params) => {
        const requestedMode = typeof params.mode === "string" ? params.mode.trim() : "";
        if (
            requestedMode !== "normal" &&
            requestedMode !== "pane-full" &&
            requestedMode !== "app-fullscreen" &&
            requestedMode !== "os-fullscreen"
        ) {
            throw bridgeError(
                "invalid_params",
                "windowShell.setPresentationMode requires normal, pane-full, app-fullscreen, or os-fullscreen."
            );
        }
        if (requestedMode !== "normal" && (isModalOpen() || !isInteractiveAuthorized())) {
            recordSilentDenial?.("windowShell.setPresentationMode", "not_interactive");
            return windowShellCallbacks.getPresentationMode?.() ?? "normal";
        }
        if (typeof windowShellCallbacks.setPresentationMode !== "function") {
            return windowShellCallbacks.getPresentationMode?.() ?? "normal";
        }
        return windowShellCallbacks.setPresentationMode(requestedMode);
    });
    setAction("windowShell.setSubtitle", (params) =>
        windowShellCallbacks.setSubtitle?.(typeof params.subtitle === "string" ? clampString(params.subtitle, MAX_TITLE_CHARS) : null)
    );
    setAction("windowShell.setTitle", (params) => windowShellCallbacks.setTitle?.(clampString(String(params.title ?? ""), MAX_TITLE_CHARS)));
    table.set("windowShell.startTransferDrag", (params) => {
        if (isModalOpen() || !isInteractiveAuthorized()) {
            throw bridgeError(
                "permission_denied",
                "Window requires active focus to start a transfer drag.",
                "not_interactive"
            );
        }
        if (typeof windowShellCallbacks.startTransferDrag !== "function") {
            throw bridgeError("transport_unavailable", "Cross-window transfer drag is unavailable in this environment.");
        }
        const clientX = Number(params.clientX);
        const clientY = Number(params.clientY);
        if (!Number.isFinite(clientX) || !Number.isFinite(clientY) || !isPlainObject(params.spec)) {
            throw bridgeError("invalid_params", "startTransferDrag requires finite coordinates and a drag spec object.");
        }
        const started = windowShellCallbacks.startTransferDrag({
            altKey: Boolean(params.altKey),
            clientX,
            clientY,
            ctrlKey: Boolean(params.ctrlKey),
            shiftKey: Boolean(params.shiftKey),
            spec: params.spec,
        });
        if (!started || !Number.isSafeInteger(started.sessionId)) {
            throw bridgeError("invalid_params", started?.reason || "Transfer drag could not be started.");
        }
        return { sessionId: started.sessionId };
    });
    setAction("windowShell.syncDrawers", (params) => windowShellCallbacks.syncDrawers?.(params));
}

/**
 * @param {string} code
 * @param {string} message
 * @param {string | null} [denialReason]
 * @returns {TransportError}
 */
function bridgeError(code, message, denialReason = null) {
    const error = new TransportError(code, message, PLUGIN_BRIDGE_PROTOCOL);
    if (typeof denialReason === "string" && denialReason.length > 0) {
        /** @type {any} */ (error).denialReason = denialReason;
    }
    return error;
}

function defaultNowMs() {
    return Date.now();
}

function clampOptionalString(rawValue, maxLength) {
    return typeof rawValue === "string" ? clampString(rawValue, maxLength) : undefined;
}

function normalizeExternalSettingsTabId(pluginId, rawTabId) {
    if (typeof rawTabId !== "string") {
        return rawTabId;
    }
    const trimmed = rawTabId.trim();
    if (trimmed.length === 0 || pluginId.length === 0) {
        return trimmed;
    }
    const prefix = `${pluginId}:`;
    return trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
}

function parseExpectedVaultEpoch(rawEpoch) {
    if (rawEpoch === undefined || rawEpoch === null) {
        return null;
    }
    if (typeof rawEpoch === "number" && Number.isSafeInteger(rawEpoch) && rawEpoch >= 0) {
        return rawEpoch;
    }
    throw bridgeError("invalid_params", "expectedVaultEpoch must be null or a non-negative safe integer.");
}

function parseStateVersion(rawVersion) {
    if (rawVersion === undefined) {
        return 1;
    }
    if (
        typeof rawVersion === "number" &&
        Number.isSafeInteger(rawVersion) &&
        rawVersion >= 1 &&
        rawVersion <= MAX_STATE_VERSION
    ) {
        return rawVersion;
    }
    throw bridgeError("invalid_params", "State version must be a safe integer in range [1, 4294967295].");
}

function sanitizeCommandId(rawId) {
    if (typeof rawId !== "string") {
        return null;
    }
    const trimmed = rawId.trim();
    return trimmed.length > 0 && COMMAND_ID_PATTERN.test(trimmed)
        ? clampString(trimmed, COMMAND_FIELD_LIMITS.id)
        : null;
}

/**
 * Validates and clamps an external plugin command or contextual action registration payload.
 * @param {Record<string, any>} params Incoming RPC params.
 * @param {string} pluginId Calling plugin identifier.
 * @param {boolean} isCore Whether the calling plugin is verified Core.
 * @param {Record<string, any> | null | undefined} [livePlugin] Live plugin descriptor for window slot validation.
 * @returns {{ category?: string, contexts?: Array<string>, danger?: boolean, description?: string, icon?: string, id: string, keywords?: Array<string>, menuGroup?: string, menuOrder?: number, routing: "focused_window" | "spawn_or_focus", shortLabel?: string, shortcut?: string, title: string, whenContext?: Record<string, boolean | number | string>, windowTypeId?: string }}
 */
function sanitizeCommandSpec(params, pluginId, isCore, livePlugin = null) {
    const id = sanitizeCommandId(params.id);
    if (id === null) {
        throw bridgeError("invalid_params", "Command id must be a non-empty string matching [a-z0-9:_-]+.");
    }
    const title = sanitizeCommandText(params.title, COMMAND_FIELD_LIMITS.title);
    if (title === null) {
        throw bridgeError("invalid_params", "Command title must be a non-empty string.");
    }
    /** @type {"focused_window" | "spawn_or_focus"} */
    let routing = "focused_window";
    if (params.routing !== undefined && params.routing !== null) {
        if (typeof params.routing !== "string" || !VALID_COMMAND_ROUTINGS.has(params.routing)) {
            throw bridgeError(
                "invalid_params",
                'Command routing must be "focused_window" or "spawn_or_focus".'
            );
        }
        routing = /** @type {"focused_window" | "spawn_or_focus"} */ (params.routing);
    }
    /** @type {{ category?: string, contexts?: Array<string>, danger?: boolean, description?: string, icon?: string, id: string, keywords?: Array<string>, menuGroup?: string, menuOrder?: number, routing: "focused_window" | "spawn_or_focus", shortLabel?: string, shortcut?: string, title: string, whenContext?: Record<string, boolean | number | string>, windowTypeId?: string }} */
    const sanitized = { id, routing, title };
    if (params.windowTypeId !== undefined && params.windowTypeId !== null) {
        const rawWindowTypeId =
            typeof params.windowTypeId === "string" ? params.windowTypeId.trim() : "";
        if (
            rawWindowTypeId.length === 0 ||
            rawWindowTypeId.length > MAX_WINDOW_TYPE_ID_CHARS ||
            COMMAND_CONTROL_CHARS_PATTERN.test(rawWindowTypeId) ||
            !pluginId ||
            !rawWindowTypeId.startsWith(`${pluginId}:`)
        ) {
            throw bridgeError(
                "invalid_params",
                `Command windowTypeId must start with "${pluginId}:" and match a declared window slot.`
            );
        }
        const declaredSlots = Array.isArray(livePlugin?.uiSlots) ? livePlugin.uiSlots : [];
        const matchesDeclaredWindowSlot = declaredSlots.some(
            (slot) =>
                slot?.region === "window" &&
                typeof slot.id === "string" &&
                (slot.id === rawWindowTypeId || `${pluginId}:${slot.id}` === rawWindowTypeId)
        );
        if (!matchesDeclaredWindowSlot) {
            throw bridgeError(
                "invalid_params",
                `Command windowTypeId "${rawWindowTypeId}" is not a declared window slot for ${pluginId}.`
            );
        }
        sanitized.windowTypeId = rawWindowTypeId;
    }
    /** @type {ReadonlyArray<readonly ["category" | "description" | "menuGroup" | "shortLabel" | "shortcut", number]>} */
    const optionalTextFields = [
        ["category", COMMAND_FIELD_LIMITS.category],
        ["description", COMMAND_FIELD_LIMITS.description],
        ["menuGroup", COMMAND_FIELD_LIMITS.menuGroup],
        ["shortLabel", COMMAND_FIELD_LIMITS.shortLabel],
        ["shortcut", COMMAND_FIELD_LIMITS.shortcut],
    ];
    for (const [field, limit] of optionalTextFields) {
        const cleaned = sanitizeCommandText(params[field], limit);
        if (cleaned !== null) {
            sanitized[field] = cleaned;
        }
    }
    if (typeof params.danger === "boolean") {
        sanitized.danger = params.danger;
    }
    if (typeof params.menuOrder === "number" && Number.isFinite(params.menuOrder)) {
        sanitized.menuOrder = Math.round(params.menuOrder);
    }
    const icon = sanitizeIconName(params.icon);
    if (icon !== null) {
        sanitized.icon = icon;
    }
    if (params.contexts !== undefined && params.contexts !== null) {
        if (!Array.isArray(params.contexts)) {
            throw bridgeError("invalid_params", "Action contexts must be an array of strings.");
        }
        /** @type {Array<string>} */
        const contexts = [];
        for (const rawContext of params.contexts) {
            if (contexts.length >= COMMAND_FIELD_LIMITS.contexts) {
                break;
            }
            const contextId = sanitizeCommandText(rawContext, COMMAND_FIELD_LIMITS.context);
            if (
                contextId === null ||
                (!COMMAND_STANDARD_CONTEXTS.has(contextId) &&
                    !COMMAND_CUSTOM_CONTEXT_PATTERN.test(contextId))
            ) {
                throw bridgeError("invalid_params", `Invalid action context identifier "${String(rawContext ?? "")}".`);
            }
            if (
                !isCore &&
                !COMMAND_STANDARD_CONTEXTS.has(contextId) &&
                (!pluginId || !contextId.startsWith(`${pluginId}:`))
            ) {
                throw bridgeError(
                    "invalid_params",
                    `External plugin ${pluginId} may only declare standard contexts or ${pluginId}:* custom contexts.`
                );
            }
            contexts.push(contextId);
        }
        if (contexts.length > 0) {
            sanitized.contexts = contexts;
        }
    }
    if (isPlainObject(params.whenContext)) {
        /** @type {Record<string, boolean | number | string>} */
        const whenContext = {};
        let entryCount = 0;
        for (const key of Object.keys(params.whenContext)) {
            if (entryCount >= COMMAND_FIELD_LIMITS.whenContextEntries) {
                break;
            }
            if (
                key.length === 0 ||
                key.length > COMMAND_FIELD_LIMITS.whenContextKey ||
                FORBIDDEN_WHEN_KEYS.has(key) ||
                !COMMAND_WHEN_KEY_PATTERN.test(key)
            ) {
                continue;
            }
            const value = params.whenContext[key];
            if (typeof value === "boolean") {
                whenContext[key] = value;
                entryCount += 1;
            } else if (typeof value === "number" && Number.isFinite(value)) {
                whenContext[key] = value;
                entryCount += 1;
            } else if (typeof value === "string") {
                const cleaned = sanitizeCommandText(value, COMMAND_FIELD_LIMITS.whenContextValue);
                if (cleaned !== null) {
                    whenContext[key] = cleaned;
                    entryCount += 1;
                }
            }
        }
        if (entryCount > 0) {
            sanitized.whenContext = whenContext;
        }
    }
    if (Array.isArray(params.keywords)) {
        /** @type {Array<string>} */
        const keywords = [];
        for (const rawKeyword of params.keywords) {
            if (keywords.length >= COMMAND_FIELD_LIMITS.keywords) {
                break;
            }
            const keyword = sanitizeCommandText(rawKeyword, COMMAND_FIELD_LIMITS.keyword);
            if (keyword !== null) {
                keywords.push(keyword);
            }
        }
        if (keywords.length > 0) {
            sanitized.keywords = keywords;
        }
    }
    return sanitized;
}

function sanitizeCommandText(rawValue, maxLength) {
    if (typeof rawValue !== "string") {
        return null;
    }
    const cleaned = rawValue.replace(COMMAND_CONTROL_CHARS_PATTERN, " ").trim();
    return cleaned.length > 0 ? clampString(cleaned, maxLength) : null;
}

function sanitizeHeaderActionDescriptors(rawActions) {
    if (!Array.isArray(rawActions)) {
        return [];
    }
    /** @type {WindowHeaderActionDescriptor[]} */
    const sanitized = [];
    const seenIds = new Set();
    for (const item of rawActions) {
        if (sanitized.length >= MAX_HEADER_ACTIONS) {
            break;
        }
        if (!isPlainObject(item) || typeof item.id !== "string") {
            continue;
        }
        const id = clampString(item.id.trim(), MAX_LABEL_CHARS);
        if (id.length === 0 || seenIds.has(id)) {
            continue;
        }
        seenIds.add(id);
        /** @type {WindowHeaderActionDescriptor} */
        const descriptor = { id };
        const iconName = sanitizeIconName(item.icon);
        if (iconName !== null) {
            descriptor.icon = iconName;
        }
        if (typeof item.label === "string" && item.label.trim().length > 0) {
            descriptor.label = clampString(item.label.trim(), MAX_LABEL_CHARS);
        }
        if (typeof item.title === "string" && item.title.trim().length > 0) {
            descriptor.title = clampString(item.title.trim(), MAX_TITLE_CHARS);
        }
        if (typeof item.pressed === "boolean") {
            descriptor.pressed = item.pressed;
        }
        if (descriptor.icon || descriptor.label) {
            sanitized.push(descriptor);
        }
    }
    return sanitized;
}

function sanitizeIconName(rawIcon) {
    if (typeof rawIcon !== "string") {
        return null;
    }
    const trimmed = clampString(rawIcon.trim().toLowerCase(), MAX_ICON_NAME_CHARS);
    return /^[a-z0-9-]+$/.test(trimmed) ? trimmed : null;
}

function translateIframeContextMenuCoords(rawLocalX, rawLocalY, frameRect) {
    const localX = typeof rawLocalX === "number" && Number.isFinite(rawLocalX) ? rawLocalX : 0;
    const localY = typeof rawLocalY === "number" && Number.isFinite(rawLocalY) ? rawLocalY : 0;
    if (
        frameRect &&
        typeof frameRect === "object" &&
        Number.isFinite(frameRect.left) &&
        Number.isFinite(frameRect.top)
    ) {
        const width =
            Number.isFinite(frameRect.width) && frameRect.width > 0 ? frameRect.width : 0;
        const height =
            Number.isFinite(frameRect.height) && frameRect.height > 0 ? frameRect.height : 0;
        const clampedX = width > 0 ? Math.max(0, Math.min(localX, width)) : 0;
        const clampedY = height > 0 ? Math.max(0, Math.min(localY, height)) : 0;
        return {
            clientX: Math.round(frameRect.left + clampedX),
            clientY: Math.round(frameRect.top + clampedY),
        };
    }
    return {
        clientX: Math.round(Math.max(0, Math.min(localX, 16_384))),
        clientY: Math.round(Math.max(0, Math.min(localY, 16_384))),
    };
}

function sanitizeExternalContextMenuContext(rawContext, pluginId) {
    if (!isPlainObject(rawContext)) {
        return null;
    }
    const rawKind = typeof rawContext.kind === "string" ? rawContext.kind.trim() : "";
    const validKind =
        COMMAND_STANDARD_CONTEXTS.has(rawKind) ||
        (COMMAND_CUSTOM_CONTEXT_PATTERN.test(rawKind) && rawKind.startsWith(`${pluginId}:`));
    if (!validKind) {
        return null;
    }
    /** @type {Record<string, boolean | number | string>} */
    const data = Object.create(null);
    if (isPlainObject(rawContext.data)) {
        let count = 0;
        for (const key of Object.keys(rawContext.data)) {
            if (count >= COMMAND_FIELD_LIMITS.whenContextEntries) {
                break;
            }
            if (
                FORBIDDEN_WHEN_KEYS.has(key) ||
                key.length === 0 ||
                key.length > COMMAND_FIELD_LIMITS.whenContextKey ||
                !COMMAND_WHEN_KEY_PATTERN.test(key)
            ) {
                continue;
            }
            const value = rawContext.data[key];
            if (typeof value === "boolean") {
                data[key] = value;
                count += 1;
            } else if (typeof value === "number" && Number.isFinite(value)) {
                data[key] = value;
                count += 1;
            } else if (typeof value === "string") {
                const cleaned = sanitizeCommandText(value, COMMAND_FIELD_LIMITS.whenContextValue);
                if (cleaned !== null) {
                    data[key] = cleaned;
                    count += 1;
                }
            }
        }
    }
    return {
        data,
        kind: rawKind,
        ownerPluginId: pluginId,
    };
}

function sanitizeExternalContextMenuTrigger(rawTrigger) {
    if (!isPlainObject(rawTrigger)) {
        return {
            altKey: false,
            buttons: null,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            source: "contextmenu",
        };
    }
    const source =
        rawTrigger.source === "keyboard" || rawTrigger.source === "pointer"
            ? rawTrigger.source
            : "contextmenu";
    const buttons =
        typeof rawTrigger.buttons === "number" &&
        Number.isFinite(rawTrigger.buttons) &&
        rawTrigger.buttons >= 0
            ? rawTrigger.buttons
            : null;
    return {
        altKey: Boolean(rawTrigger.altKey),
        buttons,
        ctrlKey: Boolean(rawTrigger.ctrlKey),
        metaKey: Boolean(rawTrigger.metaKey),
        shiftKey: Boolean(rawTrigger.shiftKey),
        source,
    };
}

function sanitizeExternalContextMenuItems(rawItems, dispatchSelect, depth, budget) {
    if (!Array.isArray(rawItems) || depth > MAX_EXTERNAL_CONTEXT_MENU_DEPTH) {
        return [];
    }
    /** @type {Array<ContextMenuItem>} */
    const sanitized = [];
    for (const entry of rawItems) {
        if (budget.count >= MAX_EXTERNAL_CONTEXT_MENU_ITEMS) {
            break;
        }
        if (!isPlainObject(entry)) {
            continue;
        }
        if (entry.type === "separator") {
            if (sanitized.length === 0 || sanitized[sanitized.length - 1].type === "separator") {
                continue;
            }
            sanitized.push({ type: "separator" });
            budget.count += 1;
            continue;
        }
        const label = sanitizeCommandText(entry.label, MAX_LABEL_CHARS);
        if (label === null) {
            continue;
        }
        budget.count += 1;
        const children =
            Array.isArray(entry.children) && depth < MAX_EXTERNAL_CONTEXT_MENU_DEPTH
                ? sanitizeExternalContextMenuItems(
                      entry.children,
                      dispatchSelect,
                      depth + 1,
                      budget
                  )
                : null;
        const rawToken = typeof entry.selectToken === "string" ? entry.selectToken.trim() : "";
        const selectToken =
            rawToken.length > 0 &&
            rawToken.length <= MAX_EXTERNAL_CONTEXT_MENU_TOKEN_CHARS &&
            COMMAND_ID_PATTERN.test(rawToken)
                ? rawToken
                : null;
        /** @type {ContextMenuItem} */
        const item = {
            checked: Boolean(entry.checked),
            danger: Boolean(entry.danger),
            disabled: Boolean(entry.disabled),
            label,
        };
        const actionId =
            typeof entry.actionId === "string" &&
            entry.actionId.length > 0 &&
            entry.actionId.length <= COMMAND_FIELD_LIMITS.id &&
            COMMAND_ID_PATTERN.test(entry.actionId)
                ? entry.actionId
                : null;
        if (actionId !== null) {
            item.actionId = actionId;
        }
        const iconName = sanitizeIconName(entry.icon);
        if (iconName !== null) {
            item.icon = iconName;
        }
        const shortLabel = sanitizeCommandText(entry.shortLabel, COMMAND_FIELD_LIMITS.shortLabel);
        if (shortLabel !== null) {
            item.shortLabel = shortLabel;
        }
        const shortcut = sanitizeCommandText(entry.shortcut, COMMAND_FIELD_LIMITS.shortcut);
        if (shortcut !== null) {
            item.shortcut = shortcut;
        }
        if (children !== null && children.length > 0) {
            item.children = children;
        } else if (selectToken !== null) {
            item.onSelect = () => dispatchSelect(selectToken);
        }
        sanitized.push(item);
    }
    return sanitized;
}
