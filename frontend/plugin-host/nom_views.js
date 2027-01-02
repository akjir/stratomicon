// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Deterministic `STRAT-PLUGIN 0.3.0` `.nom` entity and block Web Component resolver and host mounter.
 */

import { STRATOMICON_UI } from "../stratomicon-ui/index.js";
import {
    TransportError,
    appendPackageVersionQuery,
    createPluginLogApi,
    defaultDynamicImport,
    detachAndDisconnectElement,
    ensureCustomElementsRegistered,
    getCachedCorePluginModule,
    isPluginActive,
    setCachedCorePluginModule,
} from "./helpers.js";
import { mountSandboxedPluginIframe } from "./iframe_host.js";
import {
    disposeUnregisteredLazyModule,
    registerLazyPluginModule,
    registerLazyPluginMount,
    serializePluginHostPermissionsKey,
} from "./lazy_runtime.js";
import {
    createScopedPluginSettingsApi,
    createScopedPluginTransport,
} from "./sandbox.js";
import {
    acquirePluginStylesheet,
    purgePluginStylesheets,
} from "./style_registry.js";
import {
    createScopedPluginPreviewsApi,
    createScopedPluginThumbnailsApi,
} from "./thumbnails.js";

const CUSTOM_ELEMENT_TAG_PATTERN = /^[a-z][a-z0-9]*-[a-z0-9-]+$/;
const MAX_CUSTOM_ELEMENT_TAG_CHARS = 128;
const OBSERVABLE_NOM_EVENT_TOPICS = new Set(["index:rebuilt", "vault:opened"]);

export { purgePluginStylesheets };

/**
 * Dynamically imports and mounts a resolved `.nom` entity or block handler Web Component inside `container`.
 * @param {HTMLElement} container Host mount container element.
 * @param {ResolvedNomHandlerMatch} match Resolved handler specification paired with its verified plugin descriptor.
 * @param {NomHandlerViewContext} nomContext Entity or block AST, schema rules, diagnostics, and edit callbacks.
 * @param {MountNomPluginElementOptions & { isModalOpen?: () => boolean, isTraceEnabled?: (() => boolean) | null, logDiagnostic?: ((level: string, tag: string, eventName: string, fields?: Record<string, unknown> | null, message?: string | null) => void) | null, now?: () => number, onBridgeDiagnostic?: PluginBridgeDiagnosticsCollector | null, traceEnabled?: boolean }} hostOptions Host transport, module importer, and staleness guards.
 * @returns {Promise<MountedNomPluginViewHandle | null>}
 */
export async function mountNomPluginElement(container, match, nomContext, hostOptions) {
    const documentObject = container.ownerDocument;
    const tagName = String(match?.handler?.tagName ?? "");
    const entryPath = match?.plugin?.ui?.entry ?? null;
    if (
        tagName.length === 0 ||
        tagName.length > MAX_CUSTOM_ELEMENT_TAG_CHARS ||
        !CUSTOM_ELEMENT_TAG_PATTERN.test(tagName) ||
        typeof entryPath !== "string"
    ) {
        return null;
    }

    const entryUrl = resolveAssetUrl(
        hostOptions.transport,
        match.plugin.id,
        entryPath,
        match.plugin.packageSha256
    );
    const isCore = match.plugin.origin === "core";
    if (entryUrl === null && (isCore || typeof hostOptions.entrySource !== "string")) {
        return null;
    }

    const applySanitizer = (candidateContext) =>
        typeof hostOptions.sanitizeNomContext === "function"
            ? hostOptions.sanitizeNomContext(candidateContext)
            : candidateContext;

    if (!isCore) {
        return mountSandboxedNomPluginElement(container, match, nomContext, hostOptions, {
            applySanitizer,
            documentObject,
            entryPath,
            tagName,
        });
    }
    if (entryUrl === null) {
        return null;
    }

    const globalObject = hostOptions.globalObject ?? globalThis;
    const importModule = hostOptions.importModule ?? defaultDynamicImport;
    const nowFunction = typeof hostOptions.now === "function" ? hostOptions.now : () => Date.now();
    const mountStartMs = nowFunction();
    const mountAbortController = new AbortController();
    let disposed = false;
    /** @type {NomPluginHostElement | null} */
    let mountedElement = null;
    let unregisterMount = () => {};

    const isStale = () => {
        if (disposed) {
            return true;
        }
        if (typeof hostOptions.isCurrentEpoch === "function" && !hostOptions.isCurrentEpoch()) {
            return true;
        }
        if (
            typeof hostOptions.isPluginActive === "function" &&
            !hostOptions.isPluginActive(match.plugin.id)
        ) {
            return true;
        }
        return false;
    };

    if (isStale()) {
        disposed = true;
        return null;
    }

    const stylesUrl =
        typeof match.plugin.ui?.styles === "string" && match.plugin.ui.styles.length > 0
            ? resolveAssetUrl(
                  hostOptions.transport,
                  match.plugin.id,
                  match.plugin.ui.styles,
                  match.plugin.packageSha256
              )
            : null;
    const styleHandle = acquirePluginStylesheet(documentObject, match.plugin.id, stylesUrl);

    const releaseStyle = () => {
        styleHandle.release();
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        unregisterMount();
        unregisterMount = () => {};
        try {
            mountAbortController.abort();
        } catch {
            // Continue element disposal even if an abort listener throws.
        }
        const activeElement = mountedElement;
        mountedElement = null;
        try {
            detachAndDisconnectElement(activeElement, container, globalObject, tagName);
        } finally {
            releaseStyle();
        }
    };

    /** @type {unknown} */
    let loadedModule = getCachedCorePluginModule(importModule, entryUrl);
    if (loadedModule === undefined) {
        try {
            loadedModule = await importModule(entryUrl);
        } catch (error) {
            const scopedLog = createPluginLogApi(hostOptions.transport ?? null, match.plugin.id);
            const errorMessage =
                error instanceof Error ? error.message : String(error ?? "Unknown import error");
            void scopedLog.error(
                "nom_view.import_failed",
                {
                    directive: match.handler.directive,
                    tagName,
                },
                `Failed to import Core .nom handler module: ${errorMessage}`
            );
            disposed = true;
            mountAbortController.abort();
            releaseStyle();
            return null;
        }

        if (isStale()) {
            disposed = true;
            mountAbortController.abort();
            disposeUnregisteredLazyModule(loadedModule, match.plugin.id);
            releaseStyle();
            return null;
        }
        setCachedCorePluginModule(importModule, entryUrl, loadedModule);
    }

    registerLazyPluginModule(match.plugin, loadedModule);
    unregisterMount = registerLazyPluginMount(
        match.plugin.id,
        dispose,
        match.plugin.origin ?? "external",
        {
            hostPermissionsKey: serializePluginHostPermissionsKey(match.plugin),
            packageSha256: match.plugin.packageSha256 ?? null,
        }
    );

    /** @type {NomPluginHostElement} */
    let element;
    /** @type {Omit<NomPluginContext, "nom">} */
    let baseContext;
    try {
        ensureCustomElementsRegistered(loadedModule, globalObject, tagName, STRATOMICON_UI);

        element = /** @type {NomPluginHostElement} */ (documentObject.createElement(tagName));
        element.className = "nom-plugin-mounted-element";
        element.setAttribute("data-plugin-id", match.plugin.id);
        element.setAttribute("data-nom-directive", match.handler.directive);
        container.replaceChildren(element);
        mountedElement = element;

        baseContext = buildBasePluginContext(
            match,
            hostOptions.transport,
            mountAbortController.signal,
            hostOptions.onShellEvent,
            hostOptions.clipboard ?? null,
            globalObject,
            {
                getPluginDescriptor: hostOptions.getPluginDescriptor ?? null,
                getVaultEpoch:
                    typeof hostOptions.getVaultEpoch === "function"
                        ? hostOptions.getVaultEpoch
                        : Number.isFinite(hostOptions.vaultEpoch)
                          ? () => /** @type {number} */ (hostOptions.vaultEpoch)
                          : null,
                isCurrentEpoch:
                    typeof hostOptions.isCurrentEpoch === "function"
                        ? hostOptions.isCurrentEpoch
                        : null,
            }
        );
        applyNomContextToElement(element, baseContext, applySanitizer(nomContext));
        const hasHostDiagnostic = typeof hostOptions.logDiagnostic === "function";
        const isScopedTraceActive =
            (hostOptions.traceEnabled === true ||
                (typeof hostOptions.isTraceEnabled === "function" &&
                    Boolean(hostOptions.isTraceEnabled()))) &&
            typeof baseContext.log?.trace === "function";
        if (hasHostDiagnostic || isScopedTraceActive) {
            const mountMs = Math.max(0, Math.round((nowFunction() - mountStartMs) * 100) / 100);
            const traceFields = {
                directive: match.handler.directive,
                mountMs,
                pluginId: match.plugin.id,
                tagName,
            };
            try {
                if (hasHostDiagnostic) {
                    hostOptions.logDiagnostic?.(
                        "trace",
                        "nom",
                        "nom_view.mounted",
                        traceFields,
                        null
                    );
                } else if (isScopedTraceActive) {
                    void Promise.resolve(
                        baseContext.log.trace("nom_view.mounted", traceFields, null)
                    ).catch(() => {});
                }
            } catch {
                // Isolate trace diagnostic failures from mount completion.
            }
        }
    } catch (error) {
        const scopedLog = createPluginLogApi(hostOptions.transport ?? null, match.plugin.id);
        const errorMessage =
            error instanceof Error ? error.message : String(error ?? "Unknown mount error");
        void scopedLog.error(
            "nom_view.mount_failed",
            {
                directive: match.handler.directive,
                tagName,
            },
            `Failed to mount Core .nom handler element: ${errorMessage}`
        );
        dispose();
        throw error;
    }

    return {
        directive: match.handler.directive,
        dispose,
        element,
        pluginId: match.plugin.id,
        tagName,
        trimMemory() {
            if (disposed || mountedElement === null) {
                return;
            }
            if (typeof mountedElement.trimMemory === "function") {
                try {
                    mountedElement.trimMemory();
                } catch {
                    // Isolate custom element trimMemory failures.
                }
            }
        },
        update(nextNomContext) {
            if (isStale() || mountedElement === null) {
                return;
            }
            const sanitizedNext = applySanitizer(nextNomContext);
            if (typeof mountedElement.updateNomContext === "function") {
                try {
                    mountedElement.updateNomContext(Object.freeze({ ...sanitizedNext }));
                } catch {
                    // Isolate custom element update errors so host re-renders remain stable.
                }
                return;
            }
            try {
                applyNomContextToElement(mountedElement, baseContext, sanitizedNext);
            } catch {
                // Isolate custom element context updates so host re-renders remain stable.
            }
        },
    };
}

/**
 * Resolves the highest-precedence active plugin `block_handler` for `(entityDirective, blockDirective)`
 * following `STRAT-PLUGIN-019` (explicit entity > wildcard `*`, highest numeric priority,
 * Core > External, ascending `plugin.id`).
 * @param {Iterable<PluginDescriptor>} plugins Active or loaded plugin descriptors.
 * @param {string} entityDirective Enclosing root `<entity_directive>`.
 * @param {string} blockDirective Target Top-Level `<block_directive>`.
 * @returns {ResolvedNomBlockHandlerMatch | null}
 */
export function resolveBlockHandler(plugins, entityDirective, blockDirective) {
    if (typeof blockDirective !== "string" || blockDirective.length === 0) {
        return null;
    }
    return findBestBlockHandler(plugins, entityDirective, blockDirective, true);
}

/**
 * Resolves the highest-precedence active plugin `entity_handler` for `entityDirective`
 * following `STRAT-PLUGIN-019` (highest numeric priority, Core > External, ascending `plugin.id`).
 * @param {Iterable<PluginDescriptor>} plugins Active or loaded plugin descriptors.
 * @param {string} entityDirective Target root `<entity_directive>`.
 * @returns {ResolvedNomEntityHandlerMatch | null}
 */
export function resolveEntityHandler(plugins, entityDirective) {
    if (typeof entityDirective !== "string" || entityDirective.length === 0) {
        return null;
    }
    return findBestEntityHandler(plugins, entityDirective, true);
}

/**
 * Resolves the highest-precedence inactive plugin `block_handler` for `(entityDirective, blockDirective)`
 * following `STRAT-PLUGIN-019` precedence so fallback UI can name the disabled owning plugin.
 * @param {Iterable<PluginDescriptor>} plugins Discovered plugin descriptors (active and inactive).
 * @param {string} entityDirective Enclosing root `<entity_directive>`.
 * @param {string} blockDirective Target Top-Level `<block_directive>`.
 * @returns {ResolvedNomBlockHandlerMatch | null}
 */
export function resolveInactiveBlockHandler(plugins, entityDirective, blockDirective) {
    if (typeof blockDirective !== "string" || blockDirective.length === 0) {
        return null;
    }
    return findBestBlockHandler(plugins, entityDirective, blockDirective, false);
}

/**
 * Resolves the highest-precedence inactive plugin `entity_handler` for `entityDirective`
 * following `STRAT-PLUGIN-019` precedence so fallback UI can name the disabled owning plugin.
 * @param {Iterable<PluginDescriptor>} plugins Discovered plugin descriptors (active and inactive).
 * @param {string} entityDirective Target root `<entity_directive>`.
 * @returns {ResolvedNomEntityHandlerMatch | null}
 */
export function resolveInactiveEntityHandler(plugins, entityDirective) {
    if (typeof entityDirective !== "string" || entityDirective.length === 0) {
        return null;
    }
    return findBestEntityHandler(plugins, entityDirective, false);
}

/**
 * Delivers a frozen plugin + `.nom` context object to a mounted Web Component element.
 * @param {NomPluginHostElement} element Mounted custom element instance.
 * @param {Omit<NomPluginContext, "nom">} baseContext Frozen plugin capability base context.
 * @param {NomHandlerViewContext} nomContext Current `.nom` AST, schema, and callback context.
 */
function applyNomContextToElement(element, baseContext, nomContext) {
    const fullContext = Object.freeze({
        ...baseContext,
        nom: Object.freeze({ ...nomContext }),
    });
    if (typeof element.setPluginContext === "function") {
        element.setPluginContext(fullContext);
    } else {
        element.pluginContext = fullContext;
    }
}

/**
 * Builds the plugin-scoped capability context pinned strictly to the handler's own verified descriptor.
 * @param {ResolvedNomHandlerMatch} match Resolved handler and verified plugin descriptor.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} transport Host transport adapter.
 * @param {AbortSignal} signal Per-mount abort signal aborted before element teardown.
 * @param {MountNomPluginElementOptions["onShellEvent"]} [onShellEvent] Optional Shell event bus subscriber.
 * @param {Readonly<Partial<ShellClipboardApi>> | null} [clipboard] Optional plugin-scoped clipboard API.
 * @param {StratomiconGlobalObject} [globalObject] Optional runtime global scope for thumbnail observers/fetch.
 * @param {{ getPluginDescriptor?: (() => PluginDescriptor | null | undefined) | null, getVaultEpoch?: (() => number) | null, isCurrentEpoch?: (() => boolean) | null }} [epochOptions] Optional live descriptor resolver and vault-epoch guards for config watches.
 * @returns {Omit<NomPluginContext, "nom">}
 */
function buildBasePluginContext(
    match,
    transport,
    signal,
    onShellEvent = undefined,
    clipboard = null,
    globalObject = globalThis,
    epochOptions = {}
) {
    const getPluginDescriptor =
        typeof epochOptions?.getPluginDescriptor === "function"
            ? epochOptions.getPluginDescriptor
            : null;
    const scopedTransport = createScopedPluginTransport(
        transport,
        match.plugin,
        getPluginDescriptor
    );
    return {
        clipboard,
        handler: freezeHandlerSpec(match.handler),
        log: createPluginLogApi(scopedTransport, match.plugin.id),
        onEvent(topic, handler) {
            if (
                signal.aborted ||
                typeof onShellEvent !== "function" ||
                typeof handler !== "function" ||
                !isObservableNomEventTopic(topic)
            ) {
                return () => {};
            }
            const unsubscribe = onShellEvent(topic, handler);
            if (typeof unsubscribe !== "function") {
                return () => {};
            }
            let active = true;
            const cleanup = () => {
                if (!active) {
                    return;
                }
                active = false;
                signal.removeEventListener("abort", cleanup);
                unsubscribe();
            };
            signal.addEventListener("abort", cleanup, { once: true });
            return cleanup;
        },
        pluginId: match.plugin.id,
        previews: createScopedPluginPreviewsApi(transport, match.plugin, getPluginDescriptor),
        resolveAssetUrl(assetPath) {
            if (typeof assetPath !== "string" || assetPath.length === 0) {
                return null;
            }
            return resolveAssetUrl(
                scopedTransport,
                match.plugin.id,
                assetPath,
                match.plugin.packageSha256
            );
        },
        settings: createScopedPluginSettingsApi(scopedTransport, match.plugin, {
            getVaultEpoch: epochOptions?.getVaultEpoch ?? null,
            isCurrentEpoch: epochOptions?.isCurrentEpoch ?? null,
            onShellEvent: typeof onShellEvent === "function" ? onShellEvent : null,
            signal,
        }),
        signal,
        thumbnails: createScopedPluginThumbnailsApi(transport, match.plugin, {
            getPluginDescriptor,
            globalObject,
            signal,
        }),
        transport: scopedTransport,
        ui: STRATOMICON_UI,
    };
}

/**
 * Compares two `block_handler` candidates using strict `STRAT-PLUGIN-019` tie-breaking order.
 * @param {{ explicit: boolean, handler: BlockHandlerSpec, plugin: PluginDescriptor }} left Left candidate.
 * @param {{ explicit: boolean, handler: BlockHandlerSpec, plugin: PluginDescriptor }} right Right candidate.
 * @returns {number}
 */
function compareBlockCandidates(left, right) {
    const specificityDiff = (left.explicit ? 0 : 1) - (right.explicit ? 0 : 1);
    if (specificityDiff !== 0) {
        return specificityDiff;
    }
    return compareEntityCandidates(left, right);
}

/**
 * Compares two strings strictly by Unicode code point order (matching Rust `str::cmp`).
 * @param {string} left Left string.
 * @param {string} right Right string.
 * @returns {number}
 */
function compareCodePoint(left, right) {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

/**
 * Compares two `entity_handler` candidates using strict `STRAT-PLUGIN-019` tie-breaking order
 * (highest numeric priority, Core > External, ascending `plugin.id`).
 * @param {{ handler: EntityHandlerSpec | BlockHandlerSpec, plugin: PluginDescriptor }} left Left candidate.
 * @param {{ handler: EntityHandlerSpec | BlockHandlerSpec, plugin: PluginDescriptor }} right Right candidate.
 * @returns {number}
 */
function compareEntityCandidates(left, right) {
    const leftPriority = Number.isFinite(left.handler.priority) ? left.handler.priority : 100;
    const rightPriority = Number.isFinite(right.handler.priority) ? right.handler.priority : 100;
    if (leftPriority !== rightPriority) {
        return rightPriority - leftPriority;
    }
    const originDiff = originRank(left.plugin.origin) - originRank(right.plugin.origin);
    if (originDiff !== 0) {
        return originDiff;
    }
    return compareCodePoint(left.plugin.id, right.plugin.id);
}

/**
 * Single-pass `O(P * H)` `STRAT-PLUGIN-019` resolver for active or inactive `block_handler`s.
 * @param {Iterable<PluginDescriptor>} plugins Candidate plugin descriptors.
 * @param {string} entityDirective Enclosing root `<entity_directive>`.
 * @param {string} blockDirective Target Top-Level `<block_directive>`.
 * @param {boolean} activeOnly True to match active mountable plugins, false for inactive plugins.
 * @returns {ResolvedNomBlockHandlerMatch | null}
 */
function findBestBlockHandler(plugins, entityDirective, blockDirective, activeOnly) {
    /** @type {{ explicit: boolean, handler: BlockHandlerSpec, plugin: PluginDescriptor } | null} */
    let best = null;
    for (const plugin of plugins) {
        const eligible = activeOnly
            ? hasMountableUiEntry(plugin)
            : Boolean(plugin && !isPluginActive(plugin));
        if (!eligible || !Array.isArray(plugin.blockHandlers)) {
            continue;
        }
        for (const handler of plugin.blockHandlers) {
            if (!handler || handler.directive !== blockDirective) {
                continue;
            }
            const targets = Array.isArray(handler.appliesTo) ? handler.appliesTo : [];
            const hasExplicit = targets.includes(entityDirective);
            if (!hasExplicit && !targets.includes("*")) {
                continue;
            }
            const candidate = { explicit: hasExplicit, handler, plugin };
            if (best === null || compareBlockCandidates(candidate, best) < 0) {
                best = candidate;
            }
        }
    }
    if (best === null) {
        return null;
    }
    return {
        handler: best.handler,
        matchedWildcard: !best.explicit,
        plugin: best.plugin,
    };
}

/**
 * Single-pass `O(P * H)` `STRAT-PLUGIN-019` resolver for active or inactive `entity_handler`s.
 * @param {Iterable<PluginDescriptor>} plugins Candidate plugin descriptors.
 * @param {string} entityDirective Target root `<entity_directive>`.
 * @param {boolean} activeOnly True to match active mountable plugins, false for inactive plugins.
 * @returns {ResolvedNomEntityHandlerMatch | null}
 */
function findBestEntityHandler(plugins, entityDirective, activeOnly) {
    /** @type {{ handler: EntityHandlerSpec, plugin: PluginDescriptor } | null} */
    let best = null;
    for (const plugin of plugins) {
        const eligible = activeOnly
            ? hasMountableUiEntry(plugin)
            : Boolean(plugin && !isPluginActive(plugin));
        if (!eligible || !Array.isArray(plugin.entityHandlers)) {
            continue;
        }
        for (const handler of plugin.entityHandlers) {
            if (!handler || handler.directive !== entityDirective) {
                continue;
            }
            const candidate = { handler, plugin };
            if (best === null || compareEntityCandidates(candidate, best) < 0) {
                best = candidate;
            }
        }
    }
    if (best === null) {
        return null;
    }
    return {
        handler: best.handler,
        plugin: best.plugin,
    };
}

/**
 * Clones and freezes a `.nom` handler specification including nested `appliesTo` lists.
 * @param {EntityHandlerSpec | BlockHandlerSpec} handler Source handler specification.
 * @returns {Readonly<EntityHandlerSpec | BlockHandlerSpec>}
 */
function freezeHandlerSpec(handler) {
    if ("appliesTo" in handler) {
        return Object.freeze({
            ...handler,
            appliesTo: Object.freeze(Array.isArray(handler.appliesTo) ? [...handler.appliesTo] : []),
        });
    }
    return Object.freeze({ ...handler });
}

/**
 * Returns true when `plugin` is active and declares a mountable UI module entrypoint.
 * @param {PluginDescriptor | null | undefined} plugin Candidate plugin descriptor.
 * @returns {boolean}
 */
function hasMountableUiEntry(plugin) {
    return Boolean(
        isPluginActive(plugin) &&
            typeof plugin?.ui?.entry === "string" &&
            plugin.ui.entry.length > 0
    );
}

/**
 * Returns true when `topic` is a safe read-only Core or index observation topic for `.nom` handlers.
 * @param {unknown} topic Candidate event bus topic name.
 * @returns {boolean}
 */
function isObservableNomEventTopic(topic) {
    return (
        typeof topic === "string" &&
        (topic.startsWith("core:") || OBSERVABLE_NOM_EVENT_TOPICS.has(topic))
    );
}

/**
 * Mounts an external `.nom` entity or block handler strictly inside an isolated `<iframe sandbox="allow-scripts">`
 * without dynamic main-realm `import()` or host-document stylesheet injection.
 * @param {HTMLElement} container Host mount container element.
 * @param {ResolvedNomHandlerMatch} match Resolved external handler match.
 * @param {NomHandlerViewContext} nomContext Initial `.nom` AST and callback context.
 * @param {MountNomPluginElementOptions & { isModalOpen?: () => boolean, isTraceEnabled?: (() => boolean) | null, logDiagnostic?: ((level: string, tag: string, eventName: string, fields?: Record<string, unknown> | null, message?: string | null) => void) | null, now?: () => number, onBridgeDiagnostic?: PluginBridgeDiagnosticsCollector | null, traceEnabled?: boolean }} hostOptions Host transport and staleness guards.
 * @param {{ applySanitizer: (ctx: NomHandlerViewContext) => NomHandlerViewContext, documentObject: Document, entryPath: string, tagName: string }} resolved Pre-validated parameters.
 * @returns {MountedNomPluginViewHandle | null}
 */
function mountSandboxedNomPluginElement(container, match, nomContext, hostOptions, resolved) {
    const { applySanitizer, documentObject, entryPath, tagName } = resolved;
    let disposed = false;
    const isStale = () => {
        if (disposed) {
            return true;
        }
        if (typeof hostOptions.isCurrentEpoch === "function" && !hostOptions.isCurrentEpoch()) {
            return true;
        }
        if (
            typeof hostOptions.isPluginActive === "function" &&
            !hostOptions.isPluginActive(match.plugin.id)
        ) {
            return true;
        }
        return false;
    };
    if (isStale()) {
        return null;
    }

    const sanitizedInitial = applySanitizer(nomContext);
    let currentNomContext = sanitizedInitial;
    const isReadOnlyContext = () => Boolean(currentNomContext?.readOnly);
    const nomCallbacks = {
        onCancelInline: () => (isReadOnlyContext() ? false : currentNomContext?.onCancelInline?.()),
        onCommitInline: () => (isReadOnlyContext() ? false : currentNomContext?.onCommitInline?.()),
        onDirtyChange: () => (isReadOnlyContext() ? false : currentNomContext?.onDirtyChange?.()),
        onInputBlock: (updatedBlock) =>
            isReadOnlyContext() ? false : currentNomContext?.onInputBlock?.(updatedBlock),
        onInputFile: (updatedFile) =>
            isReadOnlyContext() ? false : currentNomContext?.onInputFile?.(updatedFile),
        onMutateBlock: (updatedBlock) => {
            if (isReadOnlyContext()) {
                throw new TransportError(
                    "permission_denied",
                    "Read-only .nom context does not permit block mutations.",
                    "plugin-bridge/1"
                );
            }
            return currentNomContext?.onMutateBlock?.(updatedBlock);
        },
        onMutateFile: (updatedFile) => {
            if (isReadOnlyContext()) {
                throw new TransportError(
                    "permission_denied",
                    "Read-only .nom context does not permit file mutations.",
                    "plugin-bridge/1"
                );
            }
            return currentNomContext?.onMutateFile?.(updatedFile);
        },
        onNavigateEntity: (entityId, blockPath) =>
            currentNomContext?.onNavigateEntity?.(entityId, blockPath),
        onOpenExternalLink: (kind, target, openOptions) =>
            currentNomContext?.onOpenExternalLink?.(kind, target, openOptions),
        onRegisterCardChrome: (chrome) => currentNomContext?.onRegisterCardChrome?.(chrome),
        onRegisterCommitMode: (mode) => currentNomContext?.onRegisterCommitMode?.(mode),
        onStartEdit: (focusHint) =>
            isReadOnlyContext() ? false : currentNomContext?.onStartEdit?.(focusHint),
    };
    const isBlockHandler = "appliesTo" in match.handler;
    let unregisterMount = () => {};
    const handle = mountSandboxedPluginIframe(container, {
        documentObject,
        entryPath,
        entrySource: hostOptions.entrySource,
        fetchAssetText: hostOptions.fetchAssetText,
        getPluginDescriptor: hostOptions.getPluginDescriptor ?? null,
        globalObject: hostOptions.globalObject ?? globalThis,
        handler: freezeHandlerSpec(match.handler),
        handshakeTimeoutMs: hostOptions.handshakeTimeoutMs,
        isAlive: () => !disposed,
        isCurrentEpoch: hostOptions.isCurrentEpoch,
        isModalOpen: hostOptions.isModalOpen,
        isPluginActive: () =>
            typeof hostOptions.isPluginActive !== "function" ||
            Boolean(hostOptions.isPluginActive(match.plugin.id)),
        isTraceEnabled: hostOptions.isTraceEnabled ?? null,
        logDiagnostic: hostOptions.logDiagnostic ?? null,
        nomCallbacks,
        nomContext: sanitizedInitial,
        now: hostOptions.now,
        onBridgeDiagnostic: hostOptions.onBridgeDiagnostic ?? null,
        onFocusFromSandbox: hostOptions.onFocusFromSandbox,
        onIframeMounted: hostOptions.onIframeMounted,
        onSandboxShortcut: hostOptions.onSandboxShortcut,
        onShellEvent: hostOptions.onShellEvent,
        plugin: match.plugin,
        stylesPath: match.plugin.ui?.styles ?? null,
        stylesSource: hostOptions.stylesSource,
        surface: isBlockHandler ? "nom_block" : "nom_entity",
        tagName,
        title: match.plugin.name || match.plugin.id,
        traceEnabled: hostOptions.traceEnabled === true,
        transport: hostOptions.transport ?? null,
        unmountTimeoutMs: hostOptions.unmountTimeoutMs,
        vaultEpoch: hostOptions.vaultEpoch ?? sanitizedInitial?.vaultEpoch ?? 0,
    });

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        unregisterMount();
        unregisterMount = () => {};
        handle.dispose({ immediate: true });
    };
    unregisterMount = registerLazyPluginMount(
        match.plugin.id,
        dispose,
        match.plugin.origin ?? "external",
        {
            hostPermissionsKey: serializePluginHostPermissionsKey(match.plugin),
            packageSha256: match.plugin.packageSha256 ?? null,
        }
    );

    return {
        directive: match.handler.directive,
        dispose,
        get element() {
            return /** @type {NomPluginHostElement} */ (/** @type {unknown} */ (handle.element));
        },
        pluginId: match.plugin.id,
        tagName,
        trimMemory() {
            if (disposed) {
                return;
            }
            handle.sendEvent("memory:trim", { reason: "host" });
        },
        update(nextNomContext) {
            if (isStale()) {
                return;
            }
            const sanitizedNext = applySanitizer(nextNomContext);
            const mergedContext = /** @type {Record<string, any>} */ ({
                ...(currentNomContext ?? {}),
            });
            for (const [key, value] of Object.entries(sanitizedNext ?? {})) {
                if (value !== undefined) {
                    mergedContext[key] = value;
                }
            }
            currentNomContext = /** @type {NomHandlerViewContext} */ (mergedContext);
            handle.sendNomUpdate(currentNomContext);
        },
    };
}

/**
 * Returns deterministic sort rank (`core` = `0`, `external` = `1`).
 * @param {string | undefined} origin Verified plugin provenance.
 * @returns {number}
 */
function originRank(origin) {
    return origin === "core" ? 0 : 1;
}

/**
 * Resolves a plugin-contained asset URL via `transport.resolvePluginAssetUrl` with optional hash scoping.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} transport Transport adapter.
 * @param {string} pluginId Verified plugin ID.
 * @param {string} assetPath Contained relative asset path.
 * @param {string | null | undefined} [packageSha256] Optional package SHA-256 hex digest.
 * @returns {string | null}
 */
function resolveAssetUrl(transport, pluginId, assetPath, packageSha256 = null) {
    if (typeof transport?.resolvePluginAssetUrl !== "function") {
        return null;
    }
    return appendPackageVersionQuery(
        transport.resolvePluginAssetUrl(pluginId, assetPath),
        packageSha256
    );
}
