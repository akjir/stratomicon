// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * On-demand hidden `<iframe>` render engine for `plugins/core/mermaid/`.
 * Keeps Mermaid completely outside the main App Shell JS realm and ES Module Map so disabling,
 * idling, closing a vault, or trimming memory reclaims 100% of Mermaid's runtime memory.
 */

const HANDSHAKE_INIT_TYPE = "stratomicon:mermaid:init";
const HANDSHAKE_READY_TYPE = "stratomicon:mermaid:ready";
const HANDSHAKE_TIMEOUT_MS = 10_000;
const IDLE_TEARDOWN_DELAY_MS = 15_000;
const MAX_CACHED_SVG_BYTES = 4_194_304;
const MAX_CACHED_SVG_ENTRIES = 32;
const RENDER_TIMEOUT_MS = 10_000;
const SANDBOX_DATA_ATTR = "data-stratomicon-plugin-sandbox";

/**
 * @typedef {{
 *   error: string | null,
 *   ok: boolean,
 *   svg: string | null,
 * }} MermaidRenderResult
 */

/**
 * @typedef {{
 *   documentObject: Document,
 *   globalObject: Record<string, any>,
 *   handshakeCleanup: (() => void) | null,
 *   handshakeTimerId: ReturnType<typeof setTimeout> | null,
 *   iframe: HTMLIFrameElement,
 *   pendingRequests: Map<number, { resolve: (result: MermaidRenderResult) => void, timerId: ReturnType<typeof setTimeout> | null }>,
 *   port: MessagePort | null,
 *   readyPromise: Promise<MessagePort>,
 *   sandboxUrl: string,
 * }} MermaidSandboxSession
 */

/** @type {Map<string, { bytes: number, svg: string }>} */
const SVG_CACHE = new Map();
let cachedSvgTotalBytes = 0;
let activeMountCount = 0;
/** @type {ReturnType<typeof setTimeout> | null} */
let idleTeardownTimerId = null;
/** @type {MermaidSandboxSession | null} */
let sandboxSession = null;
let nextRequestId = 1;
let renderQueueTail = Promise.resolve();
let runtimeGeneration = 0;
/** @type {((request: { source: string, theme: "dark" | "light" }) => Promise<MermaidRenderResult>) | null} */
let testRendererOverride = null;

/**
 * Marks one `<stratomicon-mermaid-block>` element as mounted and cancels any scheduled idle teardown.
 */
export function acquireMermaidMount() {
    activeMountCount += 1;
    clearIdleTeardownTimer();
}

/**
 * Tears down the isolated sandbox iframe, clears the SVG cache, and cancels all timers immediately.
 * Invoked by `disposePluginRuntime()` when the plugin is disabled or unloaded.
 */
export function disposeMermaidRuntime() {
    runtimeGeneration += 1;
    activeMountCount = 0;
    clearIdleTeardownTimer();
    clearSvgCache();
    teardownSandboxSession();
}

/**
 * Returns lightweight runtime diagnostics for automated lifecycle tests.
 * @returns {{ activeMountCount: number, cacheSize: number, hasIdleTimer: boolean, hasSandbox: boolean }}
 */
export function getMermaidRuntimeDiagnosticsForTests() {
    return {
        activeMountCount,
        cacheSize: SVG_CACHE.size,
        hasIdleTimer: idleTeardownTimerId !== null,
        hasSandbox: sandboxSession !== null,
    };
}

/**
 * Marks one `<stratomicon-mermaid-block>` element as unmounted and schedules sandbox teardown
 * once zero diagram blocks remain mounted.
 */
export function releaseMermaidMount() {
    activeMountCount = Math.max(0, activeMountCount - 1);
    scheduleIdleTeardown();
}

/**
 * Renders Mermaid diagram `source` into raw SVG markup inside the isolated hidden `<iframe>` realm.
 * Results are cached by `(theme, source)` up to bounded LRU limits and cleared on trim or dispose.
 * @param {{
 *   documentObject: Document,
 *   globalObject?: Record<string, any> | null,
 *   sandboxUrl: string | null,
 *   signal?: AbortSignal | null,
 *   source: string,
 *   theme?: string,
 * }} request Render parameters.
 * @returns {Promise<MermaidRenderResult>}
 */
export async function renderMermaidDiagram(request) {
    const normalizedTheme = request.theme === "light" ? "light" : "dark";
    const source = typeof request.source === "string" ? request.source : "";
    if (source.trim().length === 0) {
        return { error: "Diagram source is empty.", ok: false, svg: null };
    }
    if (request.signal?.aborted) {
        return { error: "Diagram render aborted.", ok: false, svg: null };
    }

    const cacheKey = `${normalizedTheme}\0${source}`;
    const cached = getCachedSvg(cacheKey);
    if (cached !== null) {
        return { error: null, ok: true, svg: cached };
    }

    const signal = request.signal ?? null;
    if (typeof testRendererOverride === "function") {
        const result = await awaitWithAbort(
            testRendererOverride({ source, theme: normalizedTheme }),
            signal,
            { error: "Diagram render aborted.", ok: false, svg: null }
        );
        if (result.ok && typeof result.svg === "string" && !signal?.aborted) {
            storeCachedSvg(cacheKey, result.svg);
        }
        return result;
    }

    if (typeof request.sandboxUrl !== "string" || request.sandboxUrl.length === 0) {
        return { error: "Mermaid sandbox asset URL could not be resolved.", ok: false, svg: null };
    }

    const capturedGeneration = runtimeGeneration;
    const queuedExecution = renderQueueTail
        .catch(() => {})
        .then(() => {
            if (signal?.aborted || runtimeGeneration !== capturedGeneration) {
                return { error: "Diagram render aborted.", ok: false, svg: null };
            }
            return executeQueuedSandboxRender(
                request.documentObject,
                request.globalObject ?? globalThis,
                request.sandboxUrl,
                source,
                normalizedTheme,
                cacheKey,
                signal,
                capturedGeneration
            );
        });
    renderQueueTail = queuedExecution.then(
        () => {},
        () => {}
    );
    return awaitWithAbort(queuedExecution, signal, {
        error: "Diagram render aborted.",
        ok: false,
        svg: null,
    });
}

/**
 * Installs or clears an in-process renderer override for deterministic Node unit testing.
 * @param {((request: { source: string, theme: "dark" | "light" }) => Promise<MermaidRenderResult>) | null} renderer Test override function or `null`.
 */
export function setMermaidRendererForTests(renderer) {
    testRendererOverride = typeof renderer === "function" ? renderer : null;
}

/**
 * Reclaims the isolated sandbox iframe and SVG cache immediately while preserving active mount count.
 * Invoked by `trimPluginMemory()` on background visibility hide or vault close.
 */
export function trimMermaidMemory() {
    runtimeGeneration += 1;
    clearIdleTeardownTimer();
    clearSvgCache();
    teardownSandboxSession();
}

/**
 * Races `promise` against `signal` abort without leaking event listeners after settlement.
 * @template T
 * @param {Promise<T>} promise Target operation promise.
 * @param {AbortSignal | null | undefined} signal Optional abort signal.
 * @param {T} abortedValue Value resolved immediately when `signal` aborts.
 * @returns {Promise<T>}
 */
function awaitWithAbort(promise, signal, abortedValue) {
    if (!signal || typeof signal.addEventListener !== "function") {
        return promise;
    }
    if (signal.aborted) {
        return Promise.resolve(abortedValue);
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
            if (typeof signal.removeEventListener === "function") {
                signal.removeEventListener("abort", handleAbort);
            }
        };
        const handleAbort = () => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            resolve(abortedValue);
        };
        signal.addEventListener("abort", handleAbort, { once: true });
        promise.then(
            (value) => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                resolve(value);
            },
            (error) => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                reject(error);
            }
        );
    });
}

/**
 * Cancels any pending idle sandbox teardown timer.
 */
function clearIdleTeardownTimer() {
    if (idleTeardownTimerId !== null) {
        clearTimeout(idleTeardownTimerId);
        idleTeardownTimerId = null;
    }
}

/**
 * Evicts all cached SVG strings and resets the byte counter.
 */
function clearSvgCache() {
    SVG_CACHE.clear();
    cachedSvgTotalBytes = 0;
}

/**
 * Generates a 128-bit lowercase hexadecimal nonce for iframe handshake authentication.
 * @param {Record<string, any>} globalObject Window or test global scope.
 * @returns {string}
 */
function createHandshakeNonce(globalObject) {
    const bytes = new Uint8Array(16);
    const cryptoApi = globalObject?.crypto ?? globalThis?.crypto ?? null;
    if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
        cryptoApi.getRandomValues(bytes);
    } else {
        for (let index = 0; index < bytes.length; index += 1) {
            bytes[index] = Math.floor(Math.random() * 256);
        }
    }
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Creates a hidden, off-viewport sandboxed `<iframe>` sized so `SVGElement.getBBox()` measures cleanly
 * (never `display: none`) and performs the authenticated `MessageChannel` handshake.
 * @param {Document} documentObject Target DOM document.
 * @param {Record<string, any>} globalObject Window or test global scope.
 * @param {string} sandboxUrl Resolved `ui/mermaid-sandbox.html` asset URL.
 * @returns {MermaidSandboxSession}
 */
function createSandboxSession(documentObject, globalObject, sandboxUrl) {
    const ChannelCtor = globalObject?.MessageChannel ?? globalThis?.MessageChannel ?? null;
    if (typeof ChannelCtor !== "function") {
        throw new Error("MessageChannel is unavailable in this environment.");
    }
    const iframe = documentObject.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
    iframe.setAttribute("aria-hidden", "true");
    iframe.setAttribute("tabindex", "-1");
    iframe.setAttribute(SANDBOX_DATA_ATTR, "mermaid");
    iframe.style.position = "fixed";
    iframe.style.left = "-99999px";
    iframe.style.top = "0";
    iframe.style.width = "1200px";
    iframe.style.height = "800px";
    iframe.style.visibility = "hidden";
    iframe.style.pointerEvents = "none";
    iframe.style.border = "0";

    const nonce = createHandshakeNonce(globalObject);
    const pendingRequests = new Map();
    /** @type {MermaidSandboxSession} */
    const session = {
        documentObject,
        globalObject,
        handshakeCleanup: null,
        handshakeTimerId: null,
        iframe,
        pendingRequests,
        port: null,
        readyPromise: Promise.resolve(/** @type {any} */ (null)),
        sandboxUrl,
    };

    session.readyPromise = new Promise((resolve, reject) => {
        const handleReadyMessage = (event) => {
            const baseHref = typeof globalObject?.location?.href === "string" ? globalObject.location.href : null;
            if (
                event?.source !== iframe.contentWindow ||
                event?.data?.type !== HANDSHAKE_READY_TYPE ||
                event?.data?.nonce !== nonce ||
                !isAllowedSandboxOrigin(sandboxUrl, event?.origin, baseHref)
            ) {
                return;
            }
            cleanupHandshake();
            const channel = new ChannelCtor();
            const hostPort = channel.port1;
            session.port = hostPort;
            hostPort.onmessage = (portEvent) => {
                handleSandboxResponse(session, portEvent?.data);
            };
            if (typeof hostPort.start === "function") {
                hostPort.start();
            }
            const targetOrigin = resolvePostMessageTargetOrigin(sandboxUrl, event?.origin, baseHref);
            iframe.contentWindow.postMessage(
                { nonce, type: HANDSHAKE_INIT_TYPE },
                targetOrigin,
                [channel.port2]
            );
            resolve(hostPort);
        };

        const cleanupHandshake = () => {
            if (session.handshakeTimerId !== null) {
                clearTimeout(session.handshakeTimerId);
                session.handshakeTimerId = null;
            }
            globalObject.removeEventListener?.("message", handleReadyMessage);
            session.handshakeCleanup = null;
        };

        session.handshakeCleanup = () => {
            cleanupHandshake();
            reject(new Error("Mermaid sandbox handshake aborted."));
        };

        globalObject.addEventListener?.("message", handleReadyMessage);
        session.handshakeTimerId = setTimeout(() => {
            cleanupHandshake();
            if (sandboxSession === session) {
                teardownSandboxSession();
            }
            reject(new Error("Mermaid sandbox timed out while initializing."));
        }, HANDSHAKE_TIMEOUT_MS);
    });

    const mountTarget = documentObject.body ?? documentObject.documentElement;
    mountTarget?.appendChild(iframe);
    iframe.src = `${sandboxUrl}#nonce=${nonce}`;
    return session;
}

/**
 * Ensures an active sandbox iframe session matching `(documentObject, sandboxUrl)` exists.
 * Schedules idle teardown immediately when `activeMountCount === 0` after initialization completes
 * so the hidden iframe can never leak if the last block unmounted while initializing.
 * @param {Document} documentObject Target DOM document.
 * @param {Record<string, any>} globalObject Window or test global scope.
 * @param {string} sandboxUrl Resolved sandbox HTML asset URL.
 * @returns {MermaidSandboxSession}
 */
function ensureSandboxSession(documentObject, globalObject, sandboxUrl) {
    if (
        sandboxSession !== null &&
        sandboxSession.documentObject === documentObject &&
        sandboxSession.sandboxUrl === sandboxUrl &&
        sandboxSession.iframe.parentNode !== null
    ) {
        if (activeMountCount === 0) {
            scheduleIdleTeardown();
        }
        return sandboxSession;
    }
    teardownSandboxSession();
    const session = createSandboxSession(documentObject, globalObject, sandboxUrl);
    sandboxSession = session;
    void session.readyPromise.then(
        () => {
            if (sandboxSession === session && activeMountCount === 0) {
                scheduleIdleTeardown();
            }
        },
        () => {}
    );
    return session;
}

/**
 * Executes a single serialized render against the sandbox session with timeout and abort guards.
 * @param {Document} documentObject Target DOM document.
 * @param {Record<string, any>} globalObject Window or test global scope.
 * @param {string} sandboxUrl Resolved sandbox HTML asset URL.
 * @param {string} source Mermaid source text.
 * @param {"dark" | "light"} theme Normalized color theme.
 * @param {string} cacheKey Cache key (`${theme}\0${source}`).
 * @param {AbortSignal | null} signal Optional per-mount abort signal.
 * @param {number} expectedGeneration Captured runtime generation token.
 * @returns {Promise<MermaidRenderResult>}
 */
async function executeQueuedSandboxRender(
    documentObject,
    globalObject,
    sandboxUrl,
    source,
    theme,
    cacheKey,
    signal,
    expectedGeneration
) {
    if (signal?.aborted || runtimeGeneration !== expectedGeneration) {
        return { error: "Diagram render aborted.", ok: false, svg: null };
    }
    const cached = getCachedSvg(cacheKey);
    if (cached !== null) {
        return { error: null, ok: true, svg: cached };
    }

    let session;
    let port;
    try {
        session = ensureSandboxSession(documentObject, globalObject, sandboxUrl);
        port = await awaitWithAbort(session.readyPromise, signal, null);
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Failed to initialize Mermaid sandbox.",
            ok: false,
            svg: null,
        };
    }

    if (
        port === null ||
        signal?.aborted ||
        runtimeGeneration !== expectedGeneration ||
        sandboxSession !== session ||
        session.port !== port
    ) {
        return { error: "Diagram render aborted.", ok: false, svg: null };
    }

    const result = await sendRenderRequest(session, port, source, theme, signal);
    if (
        result.ok &&
        typeof result.svg === "string" &&
        !signal?.aborted &&
        runtimeGeneration === expectedGeneration
    ) {
        storeCachedSvg(cacheKey, result.svg);
    }
    return result;
}

/**
 * Looks up a cached SVG string and refreshes its LRU recency order.
 * @param {string} cacheKey Cache key.
 * @returns {string | null}
 */
function getCachedSvg(cacheKey) {
    const entry = SVG_CACHE.get(cacheKey);
    if (!entry) {
        return null;
    }
    SVG_CACHE.delete(cacheKey);
    SVG_CACHE.set(cacheKey, entry);
    return entry.svg;
}

/**
 * Resolves the pending render promise matching `payload.requestId`.
 * @param {MermaidSandboxSession} session Owning sandbox session.
 * @param {any} payload Port response payload.
 */
function handleSandboxResponse(session, payload) {
    if (!payload || typeof payload !== "object") {
        return;
    }
    const requestId = Number(payload.requestId);
    const pending = session.pendingRequests.get(requestId);
    if (!pending) {
        return;
    }
    session.pendingRequests.delete(requestId);
    if (pending.timerId !== null) {
        clearTimeout(pending.timerId);
    }
    if (payload.ok && typeof payload.svg === "string") {
        pending.resolve({ error: null, ok: true, svg: payload.svg });
        return;
    }
    pending.resolve({
        error: typeof payload.error === "string" ? payload.error : "Mermaid failed to render diagram.",
        ok: false,
        svg: null,
    });
}

/**
 * Verifies that `eventOrigin` matches the expected origin of `sandboxUrl` (supporting relative URLs
 * resolved against `baseHref`). Custom-scheme `stratomicon-plugin://` frames on WebKitGTK may report
 * `"null"` or the scheme origin while still being authenticated by `event.source` and the 128-bit nonce.
 * @param {string} sandboxUrl Resolved sandbox HTML URL.
 * @param {unknown} eventOrigin Received `MessageEvent.origin`.
 * @param {string | null} [baseHref] Optional host document location URL for resolving relative paths.
 * @returns {boolean}
 */
function isAllowedSandboxOrigin(sandboxUrl, eventOrigin, baseHref = null) {
    if (typeof eventOrigin !== "string") {
        return false;
    }
    if (sandboxUrl.startsWith("stratomicon-plugin://")) {
        return eventOrigin === "null" || eventOrigin.startsWith("stratomicon-plugin://");
    }
    try {
        const parsed = baseHref ? new URL(sandboxUrl, baseHref) : new URL(sandboxUrl);
        return parsed.origin === eventOrigin;
    } catch {
        return false;
    }
}

/**
 * Computes the safe `targetOrigin` passed to `iframe.contentWindow.postMessage` during init.
 * @param {string} sandboxUrl Resolved sandbox HTML URL.
 * @param {string} eventOrigin Verified `MessageEvent.origin` from ready message.
 * @param {string | null} [baseHref] Optional host document location URL for resolving relative paths.
 * @returns {string}
 */
function resolvePostMessageTargetOrigin(sandboxUrl, eventOrigin, baseHref = null) {
    if (eventOrigin && eventOrigin !== "null") {
        return eventOrigin;
    }
    if (sandboxUrl.startsWith("stratomicon-plugin://")) {
        return "*";
    }
    try {
        const parsed = baseHref ? new URL(sandboxUrl, baseHref) : new URL(sandboxUrl);
        return parsed.origin;
    } catch {
        return "*";
    }
}

/**
 * Schedules idle sandbox teardown after `IDLE_TEARDOWN_DELAY_MS` when zero mounts remain active.
 */
function scheduleIdleTeardown() {
    if (activeMountCount !== 0 || sandboxSession === null || idleTeardownTimerId !== null) {
        return;
    }
    idleTeardownTimerId = setTimeout(() => {
        idleTeardownTimerId = null;
        if (activeMountCount === 0) {
            teardownSandboxSession();
        }
    }, IDLE_TEARDOWN_DELAY_MS);
}

/**
 * Posts one render message across `port` and waits for its correlated response, abort, or timeout.
 * @param {MermaidSandboxSession} session Active sandbox session.
 * @param {MessagePort} port Connected host `MessagePort`.
 * @param {string} source Mermaid diagram source.
 * @param {"dark" | "light"} theme Normalized theme name.
 * @param {AbortSignal | null} [signal] Optional per-mount abort signal.
 * @returns {Promise<MermaidRenderResult>}
 */
function sendRenderRequest(session, port, source, theme, signal = null) {
    if (signal?.aborted) {
        return Promise.resolve({ error: "Diagram render aborted.", ok: false, svg: null });
    }
    const requestId = nextRequestId;
    nextRequestId += 1;
    return new Promise((resolve) => {
        let settled = false;
        const finish = (result) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timerId);
            session.pendingRequests.delete(requestId);
            if (signal && typeof signal.removeEventListener === "function") {
                signal.removeEventListener("abort", handleAbort);
            }
            resolve(result);
        };
        const handleAbort = () => {
            finish({ error: "Diagram render aborted.", ok: false, svg: null });
        };
        const timerId = setTimeout(() => {
            finish({ error: "Mermaid diagram rendering timed out.", ok: false, svg: null });
            if (sandboxSession === session) {
                teardownSandboxSession();
            }
        }, RENDER_TIMEOUT_MS);

        session.pendingRequests.set(requestId, { resolve: finish, timerId });
        if (signal && typeof signal.addEventListener === "function") {
            signal.addEventListener("abort", handleAbort, { once: true });
        }
        try {
            port.postMessage({ requestId, source, theme, type: "render" });
        } catch {
            finish({ error: "Mermaid sandbox channel closed unexpectedly.", ok: false, svg: null });
            if (sandboxSession === session) {
                teardownSandboxSession();
            }
        }
    });
}

/**
 * Inserts one SVG string into the bounded LRU cache, evicting oldest entries when limits are exceeded.
 * @param {string} cacheKey Cache key.
 * @param {string} svg Rendered SVG markup.
 */
function storeCachedSvg(cacheKey, svg) {
    const bytes = svg.length * 2;
    if (bytes > MAX_CACHED_SVG_BYTES) {
        return;
    }
    const existing = SVG_CACHE.get(cacheKey);
    if (existing) {
        cachedSvgTotalBytes -= existing.bytes;
        SVG_CACHE.delete(cacheKey);
    }
    while (
        SVG_CACHE.size >= MAX_CACHED_SVG_ENTRIES ||
        (cachedSvgTotalBytes + bytes > MAX_CACHED_SVG_BYTES && SVG_CACHE.size > 0)
    ) {
        const oldestKey = SVG_CACHE.keys().next().value;
        if (oldestKey === undefined) {
            break;
        }
        const evicted = SVG_CACHE.get(oldestKey);
        if (evicted) {
            cachedSvgTotalBytes -= evicted.bytes;
        }
        SVG_CACHE.delete(oldestKey);
    }
    SVG_CACHE.set(cacheKey, { bytes, svg });
    cachedSvgTotalBytes += bytes;
}

/**
 * Destroys the active sandbox `<iframe>`, closes its `MessagePort`, rejects pending renders cleanly,
 * navigates `iframe.src = "about:blank"`, and detaches the `<iframe>` from the DOM.
 */
function teardownSandboxSession() {
    const active = sandboxSession;
    if (active === null) {
        return;
    }
    sandboxSession = null;

    if (typeof active.handshakeCleanup === "function") {
        active.handshakeCleanup();
    }
    if (active.handshakeTimerId !== null) {
        clearTimeout(active.handshakeTimerId);
        active.handshakeTimerId = null;
    }
    for (const pending of [...active.pendingRequests.values()]) {
        if (pending.timerId !== null) {
            clearTimeout(pending.timerId);
        }
        pending.resolve({ error: "Mermaid sandbox disposed.", ok: false, svg: null });
    }
    active.pendingRequests.clear();

    if (active.port !== null) {
        try {
            active.port.postMessage({ type: "dispose" });
        } catch {
            // Ignore closed port errors during disposal.
        }
        try {
            active.port.close();
        } catch {
            // Ignore double-close errors during disposal.
        }
        active.port = null;
    }

    try {
        active.iframe.src = "about:blank";
    } catch {
        // Ignore navigation errors on detached mock elements.
    }
    if (active.iframe.parentNode && typeof active.iframe.parentNode.removeChild === "function") {
        active.iframe.parentNode.removeChild(active.iframe);
    }
}
