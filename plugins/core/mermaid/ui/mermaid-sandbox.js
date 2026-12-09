// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Isolated `<iframe>` render worker for `plugins/core/mermaid/`.
 * Lazily imports `../vendor/mermaid.esm.min.mjs` strictly inside the iframe JS realm and serves
 * serialized `mermaid.render()` calls over an authenticated `MessageChannel` `MessagePort`.
 * Destroying this iframe releases 100% of Mermaid's heap and ES Module Map.
 */

const FORBIDDEN_DOMPURIFY_TAGS = [
    "audio",
    "base",
    "button",
    "embed",
    "form",
    "iframe",
    "image",
    "img",
    "input",
    "link",
    "meta",
    "object",
    "script",
    "select",
    "source",
    "textarea",
    "video",
];
const HANDSHAKE_INIT_TYPE = "stratomicon:mermaid:init";
const HANDSHAKE_READY_TYPE = "stratomicon:mermaid:ready";
const NONCE_HASH_PREFIX = "#nonce=";
const NONCE_PATTERN = /^[0-9a-f]{16,64}$/;

/** @type {any} */
let cachedMermaidApi = null;
/** @type {MessagePort | null} */
let activePort = null;
let renderSequence = 0;
let renderQueueTail = Promise.resolve();
let disposed = false;

bootstrapSandbox();

/**
 * Performs the authenticated nonce handshake with the parent App Shell frame and attaches the
 * dedicated `MessagePort` handler once established.
 */
function bootstrapSandbox() {
    const expectedNonce = extractAndClearNonce();
    if (expectedNonce === null || !window.parent || window.parent === window) {
        return;
    }

    const handleInitMessage = (event) => {
        if (
            disposed ||
            activePort !== null ||
            event.source !== window.parent ||
            event.data?.type !== HANDSHAKE_INIT_TYPE ||
            event.data?.nonce !== expectedNonce
        ) {
            return;
        }
        const transferredPort = Array.isArray(event.ports) ? event.ports[0] ?? null : null;
        if (transferredPort === null) {
            return;
        }
        window.removeEventListener("message", handleInitMessage);
        activePort = transferredPort;
        activePort.onmessage = (portEvent) => {
            handlePortMessage(portEvent.data);
        };
        if (typeof activePort.start === "function") {
            activePort.start();
        }
    };

    window.addEventListener("message", handleInitMessage);
    window.parent.postMessage({ nonce: expectedNonce, type: HANDSHAKE_READY_TYPE }, "*");
}

/**
 * Reads the per-iframe cryptographic nonce from `window.location.hash` and scrubs the URL hash.
 * @returns {string | null}
 */
function extractAndClearNonce() {
    const rawHash = String(window.location.hash ?? "");
    if (!rawHash.startsWith(NONCE_HASH_PREFIX)) {
        return null;
    }
    const candidate = rawHash.slice(NONCE_HASH_PREFIX.length);
    if (!NONCE_PATTERN.test(candidate)) {
        return null;
    }
    try {
        window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    } catch {
        // Ignore history restrictions inside opaque or custom-scheme origins.
    }
    return candidate;
}

/**
 * Formats a thrown Mermaid parse or render exception into a concise plain-text message.
 * @param {unknown} error Caught rejection or error value.
 * @returns {string}
 */
function formatMermaidError(error) {
    if (error instanceof Error && error.message.trim().length > 0) {
        return error.message.trim();
    }
    if (typeof error === "string" && error.trim().length > 0) {
        return error.trim();
    }
    if (
        typeof error === "object" &&
        error !== null &&
        typeof (/** @type {{ str?: unknown }} */ (error).str) === "string"
    ) {
        return /** @type {{ str: string }} */ (error).str.trim();
    }
    return "Failed to render Mermaid diagram.";
}

/**
 * Dispatches one incoming message received on the private `MessagePort`.
 * @param {any} payload Port message payload.
 */
function handlePortMessage(payload) {
    if (disposed || !payload || typeof payload !== "object") {
        return;
    }
    if (payload.type === "dispose") {
        disposeSandbox();
        return;
    }
    if (payload.type !== "render") {
        return;
    }
    const requestId = Number(payload.requestId);
    const source = typeof payload.source === "string" ? payload.source : "";
    const theme = payload.theme === "light" ? "light" : "dark";
    renderQueueTail = renderQueueTail
        .catch(() => {})
        .then(() => executeSerializedRender(requestId, source, theme));
}

/**
 * Lazily imports the vendored Mermaid ESM runtime strictly inside this sandbox realm.
 * @returns {Promise<any>}
 */
async function loadMermaidApi() {
    if (cachedMermaidApi !== null) {
        return cachedMermaidApi;
    }
    const vendorModuleUrl = new URL("../vendor/mermaid.esm.min.mjs", import.meta.url).href;
    const moduleNamespace = await import(vendorModuleUrl);
    cachedMermaidApi = moduleNamespace.default ?? moduleNamespace;
    return cachedMermaidApi;
}

/**
 * Executes a single Mermaid render inside a temporary container and clears `document.body` afterward.
 * @param {number} requestId Correlation ID.
 * @param {string} source Verbatim Mermaid source text.
 * @param {"dark" | "light"} theme Requested color theme.
 * @returns {Promise<void>}
 */
async function executeSerializedRender(requestId, source, theme) {
    if (disposed || activePort === null) {
        return;
    }
    const scratchHost = document.createElement("div");
    document.body.replaceChildren(scratchHost);
    try {
        const mermaidApi = await loadMermaidApi();
        if (disposed || activePort === null) {
            return;
        }
        mermaidApi.initialize({
            dompurifyConfig: {
                FORBID_TAGS: FORBIDDEN_DOMPURIFY_TAGS,
            },
            flowchart: { htmlLabels: true, useMaxWidth: true },
            securityLevel: "strict",
            startOnLoad: false,
            suppressErrorRendering: true,
            theme: theme === "light" ? "default" : "dark",
        });
        renderSequence += 1;
        const diagramId = `stratomicon-mmd-${renderSequence}`;
        const rendered = await mermaidApi.render(diagramId, source, scratchHost);
        if (disposed || activePort === null) {
            return;
        }
        activePort.postMessage({
            ok: true,
            requestId,
            svg: typeof rendered?.svg === "string" ? rendered.svg : "",
        });
    } catch (error) {
        if (!disposed && activePort !== null) {
            activePort.postMessage({
                error: formatMermaidError(error),
                ok: false,
                requestId,
            });
        }
    } finally {
        document.body.replaceChildren();
    }
}

/**
 * Releases references to the port, Mermaid module binding, and scratch DOM inside the iframe.
 */
function disposeSandbox() {
    disposed = true;
    cachedMermaidApi = null;
    if (activePort !== null) {
        try {
            activePort.close();
        } catch {
            // Ignore double-close errors during iframe teardown.
        }
        activePort = null;
    }
    document.body?.replaceChildren();
}
