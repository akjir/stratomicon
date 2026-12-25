// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Deterministic `STRAT-PLUGIN 0.3.0` `.nom` entity and block Web Component resolver and host mounter.
 */

import {
    disposeUnregisteredLazyModule,
    registerLazyPluginModule,
    registerLazyPluginMount,
    serializePluginHostPermissionsKey,
} from "./lazy_plugin_runtime.js";
import { mountSandboxedPluginIframe } from "./plugin_iframe_host.js";
import {
    createScopedPluginConfigApi,
    createScopedPluginTransport,
} from "./plugin_sandbox.js";
import {
    acquirePluginStylesheet,
    purgePluginStylesheets,
} from "./plugin_style_registry.js";
import { appendPackageVersionQuery, createPluginLogApi, isPluginActive } from "./shell_dom.js";
import { STRATOMICON_UI } from "./stratomicon-ui/index.js";

const CUSTOM_ELEMENT_TAG_PATTERN = /^[a-z][a-z0-9-]*-[a-z0-9-]+$/;

export { purgePluginStylesheets };

/**
 * Dynamically imports and mounts a resolved `.nom` entity or block handler Web Component inside `container`.
 * @param {HTMLElement} container Host mount container element.
 * @param {ResolvedNomHandlerMatch} match Resolved handler specification paired with its verified plugin descriptor.
 * @param {NomHandlerViewContext} nomContext Entity or block AST, schema rules, diagnostics, and edit callbacks.
 * @param {MountNomPluginElementOptions} hostOptions Host transport, module importer, and staleness guards.
 * @returns {Promise<MountedNomPluginViewHandle | null>}
 */
export async function mountNomPluginElement(container, match, nomContext, hostOptions) {
    const documentObject = container.ownerDocument;
    const tagName = String(match?.handler?.tagName ?? "");
    const entryPath = match?.plugin?.ui?.entry ?? null;
    if (!CUSTOM_ELEMENT_TAG_PATTERN.test(tagName) || typeof entryPath !== "string") {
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

    const globalObject = hostOptions.globalObject ?? globalThis;
    const importModule = hostOptions.importModule ?? defaultDynamicImport;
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
    const mountAbortController = new AbortController();
    let disposed = false;
    /** @type {NomPluginHostElement | null} */
    let mountedElement = null;
    let unregisterMount = () => {};

    const releaseStyle = () => {
        styleHandle.release();
    };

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

    let loadedModule = null;
    try {
        loadedModule = await importModule(entryUrl);
    } catch {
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
        ensureCustomElementsRegistered(loadedModule, globalObject, tagName);

        element = /** @type {NomPluginHostElement} */ (documentObject.createElement(tagName));
        element.className = "nom-plugin-mounted-element";
        element.setAttribute("data-plugin-id", match.plugin.id);
        element.setAttribute("data-nom-directive", match.handler.directive);
        container.replaceChildren(element);
        mountedElement = element;

        baseContext = buildBasePluginContext(match, hostOptions.transport, mountAbortController.signal);
        applyNomContextToElement(element, baseContext, applySanitizer(nomContext));
    } catch (error) {
        dispose();
        throw error;
    }

    return {
        directive: match.handler.directive,
        dispose,
        element,
        pluginId: match.plugin.id,
        tagName,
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
 * @returns {Omit<NomPluginContext, "nom">}
 */
function buildBasePluginContext(match, transport, signal) {
    const scopedTransport = createScopedPluginTransport(transport, match.plugin);
    return {
        config: createScopedPluginConfigApi(scopedTransport, match.plugin),
        handler: freezeHandlerSpec(match.handler),
        log: createPluginLogApi(scopedTransport, match.plugin.id),
        pluginId: match.plugin.id,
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
        signal,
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
 * Performs standard browser ES-module dynamic import.
 * @param {string} moduleUrl Resolved plugin script URL.
 * @returns {Promise<unknown>}
 */
function defaultDynamicImport(moduleUrl) {
    return import(moduleUrl);
}

/**
 * Detaches `activeElement` from `container` and invokes `disconnectedCallback()` only when the
 * browser Custom Elements runtime did not already fire it natively on detach.
 * @param {NomPluginHostElement | null} activeElement Mounted custom element instance.
 * @param {HTMLElement} container Host mount container.
 * @param {StratomiconGlobalObject} globalObject Target window or test global scope.
 * @param {string} tagName Registered custom element tag name.
 */
function detachAndDisconnectElement(activeElement, container, globalObject, tagName) {
    if (activeElement === null) {
        return;
    }
    const wasConnected = Boolean(activeElement.isConnected);
    const isNativeConnectedCustomElement =
        wasConnected &&
        typeof globalObject?.HTMLElement === "function" &&
        activeElement instanceof globalObject.HTMLElement &&
        Boolean(globalObject?.customElements?.get?.(tagName));
    if (activeElement.parentNode === container) {
        container.removeChild(activeElement);
    }
    if (!isNativeConnectedCustomElement && typeof activeElement.disconnectedCallback === "function") {
        try {
            activeElement.disconnectedCallback();
        } catch {
            // Isolate custom element teardown errors so remaining cleanup completes cleanly.
        }
    }
}

/**
 * Invokes an optional `registerNomComponents(globalObject)` hook when the custom element tag is not
 * yet defined in the target `globalObject.customElements` registry.
 * @param {unknown} loadedModule Dynamically imported plugin UI module.
 * @param {StratomiconGlobalObject} globalObject Target window or test global scope.
 * @param {string} tagName Target custom HTML element tag name.
 */
function ensureCustomElementsRegistered(loadedModule, globalObject, tagName) {
    const registry = globalObject?.customElements;
    if (registry && typeof registry.get === "function" && registry.get(tagName)) {
        return;
    }
    const moduleRecord =
        typeof loadedModule === "object" && loadedModule !== null
            ? /** @type {Record<string, unknown>} */ (loadedModule)
            : null;
    if (typeof moduleRecord?.registerNomComponents === "function") {
        moduleRecord.registerNomComponents(globalObject);
    }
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
 * Mounts an external `.nom` entity or block handler strictly inside an isolated `<iframe sandbox="allow-scripts">`
 * without dynamic main-realm `import()` or host-document stylesheet injection.
 * @param {HTMLElement} container Host mount container element.
 * @param {ResolvedNomHandlerMatch} match Resolved external handler match.
 * @param {NomHandlerViewContext} nomContext Initial `.nom` AST and callback context.
 * @param {MountNomPluginElementOptions} hostOptions Host transport and staleness guards.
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
    const nomCallbacks = {
        onCancelInline: () => currentNomContext?.onCancelInline?.(),
        onCommitInline: () => currentNomContext?.onCommitInline?.(),
        onDirtyChange: () => currentNomContext?.onDirtyChange?.(),
        onInputBlock: (updatedBlock) => currentNomContext?.onInputBlock?.(updatedBlock),
        onInputFile: (updatedFile) => currentNomContext?.onInputFile?.(updatedFile),
        onMutateBlock: (updatedBlock) => currentNomContext?.onMutateBlock?.(updatedBlock),
        onMutateFile: (updatedFile) => currentNomContext?.onMutateFile?.(updatedFile),
        onNavigateEntity: (entityId, blockPath) =>
            currentNomContext?.onNavigateEntity?.(entityId, blockPath),
        onRegisterCardChrome: (chrome) => currentNomContext?.onRegisterCardChrome?.(chrome),
        onRegisterCommitMode: (mode) => currentNomContext?.onRegisterCommitMode?.(mode),
        onStartEdit: (focusHint) => currentNomContext?.onStartEdit?.(focusHint),
    };
    const isBlockHandler = "appliesTo" in match.handler;
    let unregisterMount = () => {};
    const handle = mountSandboxedPluginIframe(container, {
        documentObject,
        entryPath,
        entrySource: hostOptions.entrySource,
        fetchAssetText: hostOptions.fetchAssetText,
        globalObject: hostOptions.globalObject ?? globalThis,
        handler: freezeHandlerSpec(match.handler),
        handshakeTimeoutMs: hostOptions.handshakeTimeoutMs,
        isAlive: () => !disposed,
        isCurrentEpoch: hostOptions.isCurrentEpoch,
        isPluginActive: () =>
            typeof hostOptions.isPluginActive !== "function" ||
            Boolean(hostOptions.isPluginActive(match.plugin.id)),
        nomCallbacks,
        nomContext: sanitizedInitial,
        onIframeMounted: hostOptions.onIframeMounted,
        onShellEvent: hostOptions.onShellEvent,
        plugin: match.plugin,
        stylesPath: match.plugin.ui?.styles ?? null,
        stylesSource: hostOptions.stylesSource,
        surface: isBlockHandler ? "nom_block" : "nom_entity",
        tagName,
        title: match.plugin.name || match.plugin.id,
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
        element: /** @type {NomPluginHostElement} */ (/** @type {unknown} */ (handle.element)),
        pluginId: match.plugin.id,
        tagName,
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
            handle.sendNomUpdate(sanitizedNext);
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
