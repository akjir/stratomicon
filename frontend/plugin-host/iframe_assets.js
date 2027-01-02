// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Asset fetch LRU/inflight caching, theme snapshot extraction, handshake nonce generation,
 * session initialization, and `.nom` context serialization for sandboxed external UI plugin iframes.
 */

import { UI_TOKENS, getActiveTheme } from "../stratomicon-ui/theme_helpers.js";
import { fetchPluginAssetText, fetchUiKitStylesText } from "../transport/plugin_assets.js";
import { ByteBoundedLruMap, appendPackageVersionQuery } from "./helpers.js";
import { PLUGIN_BRIDGE_PROTOCOL, SANDBOX_BASE_STYLES } from "./sandbox_crypto.js";
import { loadPluginModuleGraph, normalizeContainedModulePath } from "./sandbox_modules.js";

const ALLOWED_SANDBOX_FRAME_URLS = new Set([
    "http://stratomicon-plugin.localhost/sandbox",
    "https://stratomicon-plugin.localhost/sandbox",
    "stratomicon-plugin://localhost/sandbox",
]);
const ALL_SANDBOX_THEME_VARS = Object.freeze(Object.values(UI_TOKENS));
const HOST_BOUND_FETCH_CACHE = new WeakMap();
const MAX_CACHED_PLUGIN_ASSETS = 256;
const MAX_CACHED_PLUGIN_GRAPHS = 128;
const MAX_CACHED_REWRITTEN_MODULES = 512;
export const MAX_PLUGIN_ASSET_TEXT_CACHE_BYTES = 8 * 1024 * 1024;
export const MAX_PLUGIN_MODULE_GRAPH_CACHE_BYTES = 8 * 1024 * 1024;
export const MAX_PLUGIN_REWRITTEN_MODULE_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_SANDBOX_RUNTIME_CACHE_ENTRIES = 16;
const PLUGIN_ASSET_INFLIGHT_CACHE = new WeakMap();
const PLUGIN_CACHE_BUCKETS_BY_FETCHER = new WeakMap();
const SANDBOX_RUNTIME_ENTRY_PATH = "plugin-host/sandbox_kit_entry.js";
const SANDBOX_RUNTIME_GRAPH_CACHE = new WeakMap();
const SANDBOX_RUNTIME_GRAPH_INFLIGHT = new WeakMap();
const THEME_PAYLOAD_CACHE = new WeakMap();
/** @type {Set<WeakRef<{ graphCache: ByteBoundedLruMap<string, Readonly<{ entryPath: string, modules: ReadonlyArray<import("./sandbox_modules.js").RewrittenPluginModule> }>>, rewriteCache: ByteBoundedLruMap<string, import("./sandbox_modules.js").RewrittenPluginModule>, textCache: ByteBoundedLruMap<string, string> }> | { graphCache: ByteBoundedLruMap<string, Readonly<{ entryPath: string, modules: ReadonlyArray<import("./sandbox_modules.js").RewrittenPluginModule> }>>, rewriteCache: ByteBoundedLruMap<string, import("./sandbox_modules.js").RewrittenPluginModule>, textCache: ByteBoundedLruMap<string, string> }>} */
const TRACKED_PLUGIN_CACHE_BUCKETS = new Set();

/**
 * Reads and caches the active theme polarity, reduced-motion preference, and Tier 2 CSS
 * custom properties for cross-realm sync.
 * @param {Document | null | undefined} documentObject Host document.
 * @param {Record<string, any>} globalObject Host window/global object.
 * @param {string | null} [explicitTheme] Optional explicit theme polarity override.
 * @param {unknown} [eventToken] Optional event identity token for cache busting.
 * @returns {Readonly<{ motion: "no-preference" | "reduce" | "system", theme: "dark" | "light", tokens: Readonly<Record<string, string>> }>}
 */
export function buildThemePayload(
    documentObject,
    globalObject,
    explicitTheme = null,
    eventToken = null
) {
    const resolvedTheme =
        explicitTheme === "light" || explicitTheme === "dark"
            ? explicitTheme
            : getActiveTheme(documentObject);
    const rootElement = documentObject?.documentElement ?? null;
    const rawMotion =
        rootElement?.dataset?.motion ?? rootElement?.getAttribute?.("data-motion") ?? null;
    /** @type {"no-preference" | "reduce" | "system"} */
    const resolvedMotion =
        rawMotion === "reduce" || rawMotion === "no-preference" ? rawMotion : "system";
    const cacheKey = `${resolvedTheme}\0${resolvedMotion}`;
    const getComputedStyleRef =
        typeof globalObject?.getComputedStyle === "function" ? globalObject.getComputedStyle : null;
    if (documentObject && typeof documentObject === "object") {
        const cached = THEME_PAYLOAD_CACHE.get(documentObject);
        const tokenMatches = eventToken === null || cached?.eventToken === eventToken;
        if (
            cached &&
            cached.cacheKey === cacheKey &&
            cached.getComputedStyleRef === getComputedStyleRef &&
            tokenMatches
        ) {
            return cached.payload;
        }
    }

    /** @type {Record<string, string>} */
    const cssVarMap = {};
    const computedStyle =
        rootElement && getComputedStyleRef !== null
            ? getComputedStyleRef.call(globalObject, rootElement)
            : null;
    if (computedStyle && typeof computedStyle.getPropertyValue === "function") {
        for (const cssVar of ALL_SANDBOX_THEME_VARS) {
            const value = String(computedStyle.getPropertyValue(cssVar) ?? "").trim();
            if (value.length > 0) {
                cssVarMap[cssVar] = value;
            }
        }
    }
    const payload = Object.freeze({
        motion: resolvedMotion,
        theme: resolvedTheme,
        tokens: Object.freeze(cssVarMap),
    });
    if (documentObject && typeof documentObject === "object") {
        THEME_PAYLOAD_CACHE.set(documentObject, {
            cacheKey,
            eventToken,
            getComputedStyleRef,
            payload,
        });
    }
    return payload;
}

/**
 * Creates a package-contained, hash-cached text fetcher for external plugin ES module assets.
 * @param {{
 *   baseHref: string | null,
 *   fetchAsset?: ((rawAssetUrl: string, options?: { baseHref?: string | null, signal?: AbortSignal | null }) => Promise<string>) | null,
 *   plugin: Record<string, any>,
 *   signal: AbortSignal | null,
 *   transport: StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined,
 * }} options Fetcher bindings.
 * @returns {(relativePath: string) => Promise<string>}
 */
export function createPluginModuleFetcher(options) {
    const { baseHref, plugin, signal, transport } = options;
    const fetchAsset = options.fetchAsset ?? fetchPluginAssetText;
    return (relativePath) => {
        const normalizedPath = normalizeContainedModulePath(relativePath);
        const rawUrl =
            typeof transport?.resolvePluginAssetUrl === "function"
                ? transport.resolvePluginAssetUrl(plugin.id, normalizedPath)
                : null;
        const moduleUrl = appendPackageVersionQuery(rawUrl, plugin?.packageSha256);
        if (moduleUrl === null) {
            return Promise.reject(
                new Error(`Plugin module asset URL could not be resolved for ${normalizedPath}.`)
            );
        }
        return fetchCachedPluginAssetText(fetchAsset, plugin, normalizedPath, moduleUrl, {
            baseHref,
            signal,
        });
    };
}

/**
 * Evicts all cached raw asset texts, rewritten ES modules, and transitive module graphs belonging
 * to `pluginId` across every active asset fetcher cache bucket.
 * @param {string} pluginId Plugin identifier to evict.
 * @returns {number} Total evicted cache entries across text, rewrite, and graph caches.
 */
export function evictPluginAssetCaches(pluginId) {
    if (typeof pluginId !== "string" || pluginId.length === 0) {
        return 0;
    }
    const prefix = `${pluginId}\u0000`;
    let removed = 0;
    for (const bucket of collectLivePluginCacheBuckets()) {
        removed += bucket.textCache.deleteByPrefix(prefix);
        removed += bucket.rewriteCache.deleteByPrefix(prefix);
        removed += bucket.graphCache.deleteByPrefix(prefix);
    }
    return removed;
}

/**
 * Returns hash-scoped rewrite and full-graph cache bindings for verified external plugin packages
 * so repeated block mounts and window opens reuse frozen rewritten ES modules and complete module
 * graphs without re-fetching or re-lexing vendor bundles.
 * @param {Record<string, any>} plugin Verified plugin descriptor.
 * @param {Function} fetchAsset Asset fetch implementation key.
 * @returns {{
 *   graphCache: Map<string, Readonly<{ entryPath: string, modules: ReadonlyArray<import("./sandbox_modules.js").RewrittenPluginModule> }>> | null,
 *   rewriteCache: Map<string, import("./sandbox_modules.js").RewrittenPluginModule> | null,
 *   rewriteCacheKeyPrefix: string | null,
 * }}
 */
export function getPluginModuleRewriteCache(plugin, fetchAsset) {
    const packageSha256 =
        typeof plugin?.packageSha256 === "string" && plugin.packageSha256.length > 0
            ? plugin.packageSha256
            : null;
    if (packageSha256 === null || typeof fetchAsset !== "function") {
        return { graphCache: null, rewriteCache: null, rewriteCacheKeyPrefix: null };
    }
    const bucket = getOrCreatePluginCacheBucket(fetchAsset);
    return {
        graphCache: bucket.graphCache,
        rewriteCache: bucket.rewriteCache,
        rewriteCacheKeyPrefix: `${String(plugin?.id ?? "")}\u0000${packageSha256}`,
    };
}

/**
 * Fetches plugin script/CSS and UI-kit assets, generates a CSPRNG handshake nonce, navigates the
 * sandbox iframe to either the Tauri custom-protocol `/sandbox` static loader (two-stage
 * `sandbox:loader-ready` -> `host:bootstrap` -> `sandbox:ready` handshake) or a fallback `blob:`
 * HTML document, and transfers a `MessageChannel` port on authenticated `sandbox:ready`.
 * @param {Record<string, any>} context Bound mount state, DOM nodes, and host callbacks.
 * @returns {Promise<boolean>}
 */
export async function initializeSandboxSession(context) {
    const {
        attachHostObservers,
        bindPortHandlers,
        clearHandshakeTimer,
        container,
        documentObject,
        fetchAbortController,
        finalizeTeardown,
        frameDocument,
        getLatestNomContext,
        globalObject,
        handshakeTimeoutMs,
        hostCleanups,
        iframe,
        isDisposedOrUnmounting,
        options,
        plugin,
        renderLocalPluginError,
        revokeFrameBlob,
        scopedSystemFs,
        sessionModuleBudget = null,
        sessionModuleFetcher = null,
        setFrameBlobUrl,
        setHandshakeTimer,
        setLastSentTheme,
        slotId,
        surface,
        windowId,
        workspaceId,
    } = context;

    if (isDisposedOrUnmounting()) {
        return false;
    }

    const ChannelCtor = globalObject?.MessageChannel ?? globalThis?.MessageChannel ?? null;
    if (typeof ChannelCtor !== "function") {
        renderLocalPluginError("MessageChannel is unavailable in this environment.");
        return false;
    }

    const baseHref =
        typeof globalObject?.location?.href === "string" ? globalObject.location.href : null;
    const fetchAsset = options.fetchAssetText ?? fetchPluginAssetText;
    const entryPath = options.entryPath ?? plugin?.ui?.entry ?? null;
    const stylesPath =
        options.stylesPath !== undefined ? options.stylesPath : (plugin?.ui?.styles ?? null);

    const hasExplicitEntrySource = typeof options.entrySource === "string";
    let entrySource = hasExplicitEntrySource ? options.entrySource : null;
    /** @type {ReadonlyArray<import("./sandbox_modules.js").RewrittenPluginModule> | null} */
    let entryModules = null;
    /** @type {string | null} */
    let resolvedEntryPath = null;
    let stylesSource = typeof options.stylesSource === "string" ? options.stylesSource : null;
    let uiKitStylesSource =
        typeof options.uiKitStylesSource === "string" ? options.uiKitStylesSource : null;

    const moduleFetcher =
        typeof sessionModuleFetcher === "function"
            ? sessionModuleFetcher
            : createPluginModuleFetcher({
                  baseHref,
                  fetchAsset,
                  plugin,
                  signal: fetchAbortController.signal,
                  transport: options.transport ?? null,
              });

    const { graphCache, rewriteCache, rewriteCacheKeyPrefix } = getPluginModuleRewriteCache(
        plugin,
        fetchAsset
    );

    /** @type {Promise<{ entryPath: string | null, error: unknown, modules: ReadonlyArray<import("./sandbox_modules.js").RewrittenPluginModule> | null, text: string | null }>} */
    let entryFetchPromise;
    if (hasExplicitEntrySource) {
        let effectiveEntryPath = "ui/entry.js";
        if (typeof entryPath === "string" && entryPath.length > 0) {
            try {
                effectiveEntryPath = normalizeContainedModulePath(entryPath);
            } catch {
                effectiveEntryPath = "ui/entry.js";
            }
        }
        entryFetchPromise = loadPluginModuleGraph({
            entryPath: effectiveEntryPath,
            entrySource,
            fetchModuleText: moduleFetcher,
            sessionBudget: sessionModuleBudget,
            signal: fetchAbortController.signal,
        })
            .then((graph) => ({
                entryPath: graph.entryPath,
                error: null,
                modules: graph.modules,
                text: graph.modules.at(-1)?.source ?? entrySource,
            }))
            .catch((error) => ({ entryPath: null, error, modules: null, text: null }));
    } else {
        /** @type {string | null} */
        let normalizedEntryPath = null;
        if (typeof entryPath === "string") {
            try {
                normalizedEntryPath = normalizeContainedModulePath(entryPath);
            } catch (error) {
                renderLocalPluginError(
                    error instanceof Error
                        ? error.message
                        : "Plugin UI entry asset path is invalid."
                );
                return false;
            }
        }
        const rawEntryUrl =
            normalizedEntryPath !== null &&
            typeof options.transport?.resolvePluginAssetUrl === "function"
                ? options.transport.resolvePluginAssetUrl(plugin.id, normalizedEntryPath)
                : null;
        const entryUrl = appendPackageVersionQuery(rawEntryUrl, plugin?.packageSha256);
        if (entryUrl === null || normalizedEntryPath === null) {
            renderLocalPluginError("Plugin UI entry asset URL could not be resolved.");
            return false;
        }
        entryFetchPromise = loadPluginModuleGraph({
            entryPath: normalizedEntryPath,
            fetchModuleText: moduleFetcher,
            graphCache,
            rewriteCache,
            rewriteCacheKeyPrefix,
            sessionBudget: sessionModuleBudget,
            signal: fetchAbortController.signal,
        })
            .then((graph) => ({
                entryPath: graph.entryPath,
                error: null,
                modules: graph.modules,
                text: null,
            }))
            .catch((error) => ({ entryPath: null, error, modules: null, text: null }));
    }

    /** @type {Promise<string | null>} */
    let stylesFetchPromise = Promise.resolve(stylesSource);
    if (
        stylesSource === null &&
        typeof stylesPath === "string" &&
        stylesPath.length > 0 &&
        typeof options.transport?.resolvePluginAssetUrl === "function"
    ) {
        const rawStylesUrl = options.transport.resolvePluginAssetUrl(plugin.id, stylesPath);
        const stylesUrl = appendPackageVersionQuery(rawStylesUrl, plugin?.packageSha256);
        if (stylesUrl !== null) {
            stylesFetchPromise = fetchCachedPluginAssetText(
                fetchAsset,
                plugin,
                stylesPath,
                stylesUrl,
                {
                    baseHref,
                    signal: fetchAbortController.signal,
                }
            ).catch(() => null);
        }
    }

    const isBackgroundSurface = surface === "background";
    const hostFetch = resolveHostFetchImpl(globalObject);
    /** @type {Promise<string | null>} */
    const uiKitFetchPromise = isBackgroundSurface
        ? Promise.resolve(null)
        : uiKitStylesSource === null && baseHref && hostFetch !== null
          ? fetchUiKitStylesText({
                baseHref,
                fetchImpl: hostFetch,
                signal: fetchAbortController.signal,
            }).catch(() => null)
          : Promise.resolve(uiKitStylesSource);

    /** @type {Promise<{ entryPath: string, modules: Array<import("./sandbox_modules.js").RewrittenPluginModule> } | null>} */
    const sandboxRuntimeFetchPromise =
        options.sandboxRuntimeModules !== undefined
            ? Promise.resolve(options.sandboxRuntimeModules)
            : baseHref && hostFetch !== null
              ? fetchSandboxRuntimeModuleGraph({
                    baseHref,
                    fetchImpl: hostFetch,
                    signal: fetchAbortController.signal,
                }).catch(() => null)
              : Promise.resolve(null);

    const [entryResult, resolvedStyles, resolvedUiKitStyles, resolvedSandboxRuntime] =
        await Promise.all([
            entryFetchPromise,
            stylesFetchPromise,
            uiKitFetchPromise,
            sandboxRuntimeFetchPromise,
        ]);

    if (entryResult.error !== null) {
        if (!isDisposedOrUnmounting()) {
            renderLocalPluginError(
                entryResult.error instanceof Error
                    ? entryResult.error.message
                    : "Could not load external plugin script."
            );
        }
        return false;
    }

    entrySource = entryResult.text;
    entryModules = entryResult.modules;
    resolvedEntryPath = entryResult.entryPath;
    stylesSource = resolvedStyles;
    uiKitStylesSource = resolvedUiKitStyles;
    let sandboxRuntimeEntryPath = resolvedSandboxRuntime?.entryPath ?? null;
    let sandboxRuntimeModules = resolvedSandboxRuntime?.modules ?? null;

    if (isDisposedOrUnmounting()) {
        return false;
    }

    let nonce;
    try {
        nonce = createHandshakeNonce(globalObject);
    } catch (error) {
        renderLocalPluginError(
            error instanceof Error
                ? error.message
                : "Cryptographic RNG (crypto.getRandomValues) is unavailable."
        );
        return false;
    }
    const systemFsMethods =
        scopedSystemFs && typeof scopedSystemFs === "object"
            ? Object.keys(scopedSystemFs).filter(
                  (name) =>
                      typeof /** @type {Record<string, unknown>} */ (scopedSystemFs)[name] ===
                      "function"
              )
            : ["getCapabilities"];
    const buildInitPayload = () => {
        const themeSnapshot = buildThemePayload(documentObject, globalObject);
        const resolvedVaultEpoch =
            typeof options.getVaultEpoch === "function"
                ? options.getVaultEpoch()
                : options.vaultEpoch;
        const canReadClipboard =
            Array.isArray(plugin?.permissions) &&
            plugin.permissions.includes("clipboard:read") &&
            (plugin.origin === "core" ||
                (Array.isArray(plugin.approvedHostPermissions) &&
                    plugin.approvedHostPermissions.includes("clipboard:read")));
        const canWriteClipboard =
            Array.isArray(plugin?.permissions) &&
            plugin.permissions.includes("clipboard:write") &&
            (plugin.origin === "core" ||
                (Array.isArray(plugin.approvedHostPermissions) &&
                    plugin.approvedHostPermissions.includes("clipboard:write")));
        const initialClipboardInfo =
            canReadClipboard && typeof options.shellApi?.clipboard?.getInfo === "function"
                ? options.shellApi.clipboard.getInfo()
                : null;
        const initialClipboardCutState =
            (canReadClipboard || canWriteClipboard) &&
            typeof options.shellApi?.clipboard?.getCutState === "function"
                ? options.shellApi.clipboard.getCutState()
                : null;
        const initialOverlayState = {
            contextMenuOpen: Boolean(options.shellApi?.isContextMenuOpen?.()),
            modalOpen: Boolean(
                (typeof options.isModalOpen === "function" && options.isModalOpen()) ||
                    options.shellApi?.isModalOpen?.()
            ),
        };
        return {
            entryModules,
            entryPath: resolvedEntryPath,
            entrySource,
            fileContext: options.fileContext ?? null,
            handler: options.handler ?? null,
            hasShellApi: options.shellApi !== null && options.shellApi !== undefined,
            hoverFocusEnabled:
                typeof options.getHoverFocusEnabled === "function"
                    ? Boolean(options.getHoverFocusEnabled())
                    : options.initialHoverFocusEnabled === true,
            initialClipboardCutState,
            initialClipboardInfo,
            initialDrawerState: options.initialDrawerState ?? null,
            initialOverlayState,
            launchParams: options.launchParams ?? null,
            nomContext: getLatestNomContext(),
            nonce,
            plugin: serializePluginDescriptorSnapshot(plugin),
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            restoredState: options.restoredState ?? null,
            restoreWorkspaceState: options.restoreWorkspaceState !== false,
            sandboxRuntimeEntryPath,
            sandboxRuntimeModules,
            size: {
                height: Number.isFinite(container.clientHeight) ? container.clientHeight : 0,
                width: Number.isFinite(container.clientWidth) ? container.clientWidth : 0,
            },
            slotId,
            stateSaveDebounceMs:
                typeof options.stateSaveDebounceMs === "number" &&
                Number.isFinite(options.stateSaveDebounceMs) &&
                options.stateSaveDebounceMs >= 0
                    ? options.stateSaveDebounceMs
                    : null,
            stylesSource,
            surface,
            systemFsMethods,
            tagName: options.tagName ?? null,
            themeSnapshot,
            type: "host:init",
            uiKitStylesSource,
            vaultEpoch: Number.isFinite(resolvedVaultEpoch) ? resolvedVaultEpoch : 0,
            windowFocused:
                typeof options.getWindowFocused === "function"
                    ? Boolean(options.getWindowFocused())
                    : options.initialWindowFocused === true,
            windowId,
            workspaceId,
        };
    };

    const sandboxFrameUrl = resolveValidSandboxFrameUrl(options.transport);
    const handshakePromise = new Promise((resolve) => {
        let bootstrapSent = false;
        let completed = false;
        /** @type {(() => void) | null} */
        let handshakeCleanup = null;
        const finish = (ok) => {
            if (completed) {
                return;
            }
            completed = true;
            clearHandshakeTimer();
            globalObject.removeEventListener?.("message", handleReadyMessage);
            if (handshakeCleanup !== null) {
                const cleanupIndex = hostCleanups.indexOf(handshakeCleanup);
                if (cleanupIndex >= 0) {
                    hostCleanups.splice(cleanupIndex, 1);
                }
                handshakeCleanup = null;
            }
            entryModules = null;
            entrySource = null;
            sandboxRuntimeEntryPath = null;
            sandboxRuntimeModules = null;
            stylesSource = null;
            uiKitStylesSource = null;
            resolve(ok);
        };

        const handleReadyMessage = (event) => {
            const frameWindow = iframe.contentWindow ?? null;
            if (
                isDisposedOrUnmounting() ||
                frameWindow === null ||
                event?.source !== frameWindow ||
                event?.origin !== "null" ||
                event?.data?.protocol !== PLUGIN_BRIDGE_PROTOCOL ||
                event?.data?.nonce !== nonce
            ) {
                return;
            }
            if (event?.data?.type === "sandbox:loader-ready") {
                if (sandboxFrameUrl === null || bootstrapSent) {
                    return;
                }
                bootstrapSent = true;
                try {
                    frameWindow.postMessage(
                        {
                            baseStyles: SANDBOX_BASE_STYLES,
                            bootstrapSource: frameDocument.scriptSource,
                            nonce,
                            protocol: PLUGIN_BRIDGE_PROTOCOL,
                            type: "host:bootstrap",
                        },
                        "*"
                    );
                } catch {
                    renderLocalPluginError("Failed to initialize external plugin sandbox loader.");
                    finish(false);
                }
                return;
            }
            if (event?.data?.type !== "sandbox:ready") {
                return;
            }
            const channel = new ChannelCtor();
            bindPortHandlers(channel.port1);
            attachHostObservers();
            revokeFrameBlob();
            try {
                const initMessage = buildInitPayload();
                setLastSentTheme(initMessage.themeSnapshot.theme);
                frameWindow.postMessage(initMessage, "*", [channel.port2]);
                finish(true);
            } catch {
                try {
                    channel.port2?.close?.();
                } catch {
                    // Ignore already-closed port errors.
                }
                renderLocalPluginError("Failed to initialize external plugin sandbox channel.");
                finish(false);
            }
        };

        globalObject.addEventListener?.("message", handleReadyMessage);
        handshakeCleanup = () => {
            globalObject.removeEventListener?.("message", handleReadyMessage);
            finish(false);
        };
        hostCleanups.push(handshakeCleanup);

        const timerId = setTimeout(() => {
            if (completed || isDisposedOrUnmounting()) {
                return;
            }
            renderLocalPluginError(`External plugin ${plugin.id} timed out while initializing.`);
            finish(false);
        }, handshakeTimeoutMs);
        const timerHandle = /** @type {{ unref?: () => void }} */ (
            /** @type {unknown} */ (timerId)
        );
        if (typeof timerHandle?.unref === "function") {
            timerHandle.unref();
        }
        setHandshakeTimer(timerId);
    });

    if (sandboxFrameUrl !== null) {
        iframe.src = `${sandboxFrameUrl}#nonce=${nonce}`;
    } else if (typeof URL?.createObjectURL === "function" && typeof Blob === "function") {
        const blobUrl = URL.createObjectURL(
            new Blob([frameDocument.html], { type: "text/html;charset=utf-8" })
        );
        setFrameBlobUrl(blobUrl);
        iframe.src = `${blobUrl}#nonce=${nonce}`;
    } else {
        iframe.setAttribute("data-sandbox-nonce", nonce);
    }

    if (typeof options.onIframeMounted === "function") {
        options.onIframeMounted({
            frameDocument,
            iframe,
            initPayload: buildInitPayload(),
            nonce,
        });
    }

    const ok = await handshakePromise;
    if (!ok && isDisposedOrUnmounting()) {
        finalizeTeardown();
    }
    return ok;
}

/**
 * Serializes the safe data-only subset of a `.nom` entity/block view context for cross-realm
 * delivery over `MessageChannel`. For `nom_block` surfaces, omits `file` and redacts `detail` to
 * minimal enclosing entity metadata so block handlers without `file:read` cannot inspect sibling
 * blocks or full raw `.nom` source.
 * @param {NomHandlerViewContext | null | undefined} nomContext Live `.nom` handler context.
 * @param {string | null} [surface] Target sandbox surface (`"nom_block"`, `"nom_entity"`, etc.).
 * @returns {Record<string, unknown>}
 */
export function serializeNomContextSnapshot(nomContext, surface = null) {
    if (!nomContext || typeof nomContext !== "object") {
        return {};
    }
    const isBlockSurface = surface === "nom_block";
    /** @type {unknown} */
    let safeDetail = nomContext.detail ?? null;
    if (isBlockSurface && safeDetail && typeof safeDetail === "object") {
        const detailRecord = /** @type {Record<string, unknown>} */ (safeDetail);
        safeDetail = {
            entityDirective:
                typeof detailRecord.entityDirective === "string"
                    ? detailRecord.entityDirective
                    : null,
            entityId: typeof detailRecord.entityId === "string" ? detailRecord.entityId : null,
            revision: typeof detailRecord.revision === "string" ? detailRecord.revision : null,
            title: typeof detailRecord.title === "string" ? detailRecord.title : null,
        };
    }
    /** @type {Record<string, unknown>} */
    const snapshot = {
        activeSchema: nomContext.activeSchema ?? null,
        block: nomContext.block ?? null,
        blockIndex: Number.isInteger(nomContext.blockIndex) ? nomContext.blockIndex : null,
        blockRule: nomContext.blockRule ?? null,
        detail: safeDetail,
        diagnostics: Array.isArray(nomContext.diagnostics) ? nomContext.diagnostics : [],
        editingTarget: nomContext.editingTarget ?? null,
        embedded: Boolean(nomContext.embedded),
        entityRule: nomContext.entityRule ?? null,
        focusHint: nomContext.focusHint ?? null,
        headingNumberLabel:
            typeof nomContext.headingNumberLabel === "string"
                ? nomContext.headingNumberLabel
                : null,
        isEditing: Boolean(nomContext.isEditing),
        readOnly: Boolean(nomContext.readOnly),
        theme: typeof nomContext.theme === "string" ? nomContext.theme : null,
        vaultEpoch: Number.isFinite(nomContext.vaultEpoch) ? nomContext.vaultEpoch : null,
    };
    if (!isBlockSurface) {
        snapshot.file = nomContext.file ?? null;
    }
    return snapshot;
}

/**
 * Clears cached external plugin raw asset texts, rewritten ES modules, and transitive module
 * graphs across every active asset fetcher cache bucket to reclaim host memory during idle trims.
 * @returns {number} Total cleared cache entries across text, rewrite, and graph caches.
 */
export function trimPluginAssetCaches() {
    let cleared = 0;
    for (const bucket of collectLivePluginCacheBuckets()) {
        cleared += bucket.textCache.trimToBytes(0);
        cleared += bucket.rewriteCache.trimToBytes(0);
        cleared += bucket.graphCache.trimToBytes(0);
    }
    return cleared;
}

function collectLivePluginCacheBuckets() {
    const liveBuckets = [];
    for (const entry of [...TRACKED_PLUGIN_CACHE_BUCKETS]) {
        if (typeof WeakRef === "function" && entry instanceof WeakRef) {
            const deref = entry.deref();
            if (deref === undefined) {
                TRACKED_PLUGIN_CACHE_BUCKETS.delete(entry);
            } else {
                liveBuckets.push(deref);
            }
        } else {
            liveBuckets.push(entry);
        }
    }
    return liveBuckets;
}

function getOrCreatePluginCacheBucket(fetchAsset) {
    let bucket = PLUGIN_CACHE_BUCKETS_BY_FETCHER.get(fetchAsset);
    if (bucket !== undefined) {
        return bucket;
    }
    bucket = {
        graphCache: new ByteBoundedLruMap({
            maxBytes: MAX_PLUGIN_MODULE_GRAPH_CACHE_BYTES,
            maxEntries: MAX_CACHED_PLUGIN_GRAPHS,
            measureBytes: measureModuleGraphBytes,
        }),
        rewriteCache: new ByteBoundedLruMap({
            maxBytes: MAX_PLUGIN_REWRITTEN_MODULE_CACHE_BYTES,
            maxEntries: MAX_CACHED_REWRITTEN_MODULES,
            measureBytes: measureRewrittenModuleBytes,
        }),
        textCache: new ByteBoundedLruMap({
            maxBytes: MAX_PLUGIN_ASSET_TEXT_CACHE_BYTES,
            maxEntries: MAX_CACHED_PLUGIN_ASSETS,
            measureBytes: (assetText) => (typeof assetText === "string" ? assetText.length : 0),
        }),
    };
    PLUGIN_CACHE_BUCKETS_BY_FETCHER.set(fetchAsset, bucket);
    TRACKED_PLUGIN_CACHE_BUCKETS.add(typeof WeakRef === "function" ? new WeakRef(bucket) : bucket);
    return bucket;
}

function measureModuleGraphBytes(graph) {
    if (!graph || !Array.isArray(graph.modules)) {
        return 0;
    }
    let total = 0;
    for (const mod of graph.modules) {
        total += measureRewrittenModuleBytes(mod);
    }
    return total;
}

function measureRewrittenModuleBytes(mod) {
    if (!mod || typeof mod !== "object") {
        return 0;
    }
    const sourceLength = typeof mod.source === "string" ? mod.source.length : 0;
    const depsOverhead = Array.isArray(mod.staticDeps) ? mod.staticDeps.length * 32 : 0;
    const spansOverhead = Array.isArray(mod.staticReplacements)
        ? mod.staticReplacements.length * 32
        : 0;
    return sourceLength + depsOverhead + spansOverhead;
}

function awaitSharedInflightAsset(inflightEntry, callerSignal, onAllWaitersAborted) {
    if (callerSignal?.aborted) {
        return Promise.reject(new Error("Plugin asset fetch aborted."));
    }
    inflightEntry.activeWaiters += 1;
    return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
            if (callerSignal && typeof callerSignal.removeEventListener === "function") {
                callerSignal.removeEventListener("abort", onAbort);
            }
        };
        const onAbort = () => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            inflightEntry.activeWaiters = Math.max(0, inflightEntry.activeWaiters - 1);
            if (inflightEntry.activeWaiters === 0) {
                onAllWaitersAborted();
                inflightEntry.controller.abort();
            }
            reject(new Error("Plugin asset fetch aborted."));
        };
        if (callerSignal && typeof callerSignal.addEventListener === "function") {
            callerSignal.addEventListener("abort", onAbort, { once: true });
        }
        inflightEntry.promise.then(
            (value) => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                inflightEntry.activeWaiters = Math.max(0, inflightEntry.activeWaiters - 1);
                resolve(value);
            },
            (error) => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                inflightEntry.activeWaiters = Math.max(0, inflightEntry.activeWaiters - 1);
                reject(error);
            }
        );
    });
}

function createHandshakeNonce(globalObject) {
    const bytes = new Uint8Array(16);
    const hasExplicitCrypto =
        globalObject !== null &&
        globalObject !== undefined &&
        typeof globalObject === "object" &&
        "crypto" in globalObject;
    const cryptoApi = hasExplicitCrypto ? globalObject.crypto : (globalThis?.crypto ?? null);
    if (!cryptoApi || typeof cryptoApi.getRandomValues !== "function") {
        throw new Error("Cryptographic RNG (crypto.getRandomValues) is unavailable.");
    }
    cryptoApi.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fetchCachedPluginAssetText(fetchAsset, plugin, assetPath, assetUrl, fetchOptions) {
    if (fetchOptions?.signal?.aborted) {
        return Promise.reject(new Error("Plugin asset fetch aborted."));
    }
    const packageSha256 =
        typeof plugin?.packageSha256 === "string" && plugin.packageSha256.length > 0
            ? plugin.packageSha256
            : null;
    if (packageSha256 === null || typeof assetPath !== "string" || assetPath.length === 0) {
        return fetchAsset(assetUrl, fetchOptions);
    }
    const cacheForFetcher = getOrCreatePluginCacheBucket(fetchAsset).textCache;
    const cacheKey = `${String(plugin?.id ?? "")}\u0000${packageSha256}\u0000${assetPath}`;
    if (cacheForFetcher.has(cacheKey)) {
        return Promise.resolve(cacheForFetcher.get(cacheKey));
    }
    let inflightForFetcher = PLUGIN_ASSET_INFLIGHT_CACHE.get(fetchAsset);
    if (!inflightForFetcher) {
        inflightForFetcher = new Map();
        PLUGIN_ASSET_INFLIGHT_CACHE.set(fetchAsset, inflightForFetcher);
    }
    let inflightEntry = inflightForFetcher.get(cacheKey);
    if (!inflightEntry) {
        const sharedController = new AbortController();
        const sharedOptions =
            fetchOptions && typeof fetchOptions === "object"
                ? { ...fetchOptions, signal: sharedController.signal }
                : { signal: sharedController.signal };
        const sharedPromise = Promise.resolve()
            .then(() => fetchAsset(assetUrl, sharedOptions))
            .then((assetText) => {
                if (inflightForFetcher.get(cacheKey) === inflightEntry) {
                    inflightForFetcher.delete(cacheKey);
                }
                if (typeof assetText === "string") {
                    cacheForFetcher.set(cacheKey, assetText);
                }
                return assetText;
            })
            .catch((error) => {
                if (inflightForFetcher.get(cacheKey) === inflightEntry) {
                    inflightForFetcher.delete(cacheKey);
                }
                throw error;
            });
        sharedPromise.catch(() => {});
        inflightEntry = {
            activeWaiters: 0,
            controller: sharedController,
            promise: sharedPromise,
        };
        inflightForFetcher.set(cacheKey, inflightEntry);
    }
    return awaitSharedInflightAsset(inflightEntry, fetchOptions?.signal ?? null, () => {
        if (inflightForFetcher.get(cacheKey) === inflightEntry) {
            inflightForFetcher.delete(cacheKey);
        }
    });
}

/**
 * Fetches, rewrites, and caches the canonical single-source `SANDBOX_KIT` ES module graph
 * (`plugin-host/sandbox_kit_entry.js` -> `stratomicon-ui/*` + `shared/{context_menu_budget,plugin_runtime_helpers}.js`)
 * once per `(baseHref, fetchImpl)` with waiter-refcounted abort isolation.
 * @param {{ baseHref?: string | null, fetchImpl?: typeof fetch | null, signal?: AbortSignal | null }} [options] Fetch options.
 * @returns {Promise<{ entryPath: string, modules: Array<import("./sandbox_modules.js").RewrittenPluginModule> } | null>}
 */
export function fetchSandboxRuntimeModuleGraph(options = {}) {
    const baseHref = options.baseHref ?? null;
    const fetchImpl = typeof options.fetchImpl === "function" ? options.fetchImpl : null;
    if (!baseHref || typeof baseHref !== "string" || fetchImpl === null) {
        return Promise.resolve(null);
    }
    if (options.signal?.aborted) {
        return Promise.resolve(null);
    }
    let cacheForFetcher = SANDBOX_RUNTIME_GRAPH_CACHE.get(fetchImpl);
    if (!cacheForFetcher) {
        cacheForFetcher = new Map();
        SANDBOX_RUNTIME_GRAPH_CACHE.set(fetchImpl, cacheForFetcher);
    }
    if (cacheForFetcher.has(baseHref)) {
        const cachedGraph = cacheForFetcher.get(baseHref);
        cacheForFetcher.delete(baseHref);
        cacheForFetcher.set(baseHref, cachedGraph);
        return Promise.resolve(cachedGraph);
    }
    let inflightForFetcher = SANDBOX_RUNTIME_GRAPH_INFLIGHT.get(fetchImpl);
    if (!inflightForFetcher) {
        inflightForFetcher = new Map();
        SANDBOX_RUNTIME_GRAPH_INFLIGHT.set(fetchImpl, inflightForFetcher);
    }
    let inflightEntry = inflightForFetcher.get(baseHref);
    if (!inflightEntry) {
        const sharedController = new AbortController();
        const sharedPromise = loadPluginModuleGraph({
            entryPath: SANDBOX_RUNTIME_ENTRY_PATH,
            fetchModuleText: (relativePath) =>
                fetchPluginAssetText(relativePath, {
                    baseHref,
                    fetchImpl,
                    maxBytes: 524_288,
                    signal: sharedController.signal,
                    timeoutMs: 4_000,
                }),
            signal: sharedController.signal,
        }).then(
            (graph) => {
                if (inflightForFetcher.get(baseHref) === inflightEntry) {
                    inflightForFetcher.delete(baseHref);
                }
                const frozenGraph = Object.freeze({
                    entryPath: graph.entryPath,
                    modules: Object.freeze(graph.modules),
                });
                if (cacheForFetcher.size >= MAX_SANDBOX_RUNTIME_CACHE_ENTRIES) {
                    const oldestKey = cacheForFetcher.keys().next().value;
                    if (oldestKey !== undefined) {
                        cacheForFetcher.delete(oldestKey);
                    }
                }
                cacheForFetcher.set(baseHref, frozenGraph);
                return frozenGraph;
            },
            () => {
                if (inflightForFetcher.get(baseHref) === inflightEntry) {
                    inflightForFetcher.delete(baseHref);
                }
                return null;
            }
        );
        inflightEntry = {
            activeWaiters: 0,
            controller: sharedController,
            promise: sharedPromise,
        };
        inflightForFetcher.set(baseHref, inflightEntry);
    }
    return awaitSharedInflightAsset(inflightEntry, options.signal ?? null, () => {
        if (inflightForFetcher.get(baseHref) === inflightEntry) {
            inflightForFetcher.delete(baseHref);
        }
    });
}

function resolveHostFetchImpl(globalObject) {
    if (
        !globalObject ||
        typeof globalObject !== "object" ||
        typeof globalObject.fetch !== "function"
    ) {
        return null;
    }
    const rawFetch = globalObject.fetch;
    const cached = HOST_BOUND_FETCH_CACHE.get(globalObject);
    if (cached && cached.rawFetch === rawFetch) {
        return cached.boundFetch;
    }
    const boundFetch = rawFetch.bind(globalObject);
    HOST_BOUND_FETCH_CACHE.set(globalObject, { boundFetch, rawFetch });
    return boundFetch;
}

function resolveValidSandboxFrameUrl(transport) {
    if (typeof transport?.resolveSandboxFrameUrl !== "function") {
        return null;
    }
    const rawUrl = transport.resolveSandboxFrameUrl();
    if (typeof rawUrl !== "string") {
        return null;
    }
    const trimmed = rawUrl.trim();
    if (trimmed.length === 0 || trimmed.includes("#")) {
        return null;
    }
    try {
        const parsedUrl = new URL(trimmed);
        if (
            parsedUrl.username.length > 0 ||
            parsedUrl.password.length > 0 ||
            parsedUrl.search.length > 0 ||
            parsedUrl.hash.length > 0 ||
            !ALLOWED_SANDBOX_FRAME_URLS.has(parsedUrl.href)
        ) {
            return null;
        }
        return parsedUrl.href;
    } catch {
        return null;
    }
}

function serializePluginDescriptorSnapshot(plugin) {
    return {
        approvedHostPermissions: Array.isArray(plugin?.approvedHostPermissions)
            ? [...plugin.approvedHostPermissions]
            : [],
        id: String(plugin?.id ?? ""),
        name: String(plugin?.name ?? plugin?.id ?? ""),
        origin: String(plugin?.origin ?? "external"),
        permissions: Array.isArray(plugin?.permissions) ? [...plugin.permissions] : [],
        uiSlots: Array.isArray(plugin?.uiSlots) ? plugin.uiSlots.map((slot) => ({ ...slot })) : [],
        version: String(plugin?.version ?? "0.0.0"),
    };
}
