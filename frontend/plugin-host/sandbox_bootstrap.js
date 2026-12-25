// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Self-contained bootstrap runtime and strict-CSP HTML document generator for isolated external
 * JavaScript UI plugin `<iframe>` instances (`sandbox="allow-scripts"`, opaque origin `"null"`,
 * communicating exclusively over `MessageChannel` using `plugin-bridge/1`).
 */

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** @type {"plugin-bridge/1"} */
export const PLUGIN_BRIDGE_PROTOCOL = "plugin-bridge/1";
const SANDBOX_BASE_STYLES = [
    ":root {",
    "    color-scheme: dark;",
    "    --bg: #0f1318;",
    "    --surface: #161b22;",
    "    --surface-alt: #1c232d;",
    "    --surface-hover: #232c39;",
    "    --border: #2a3442;",
    "    --border-subtle: rgba(152, 164, 181, 0.14);",
    "    --text: #e8edf4;",
    "    --text-muted: #93a1b5;",
    "    --accent: #5e9ff8;",
    "    --accent-soft: rgba(94, 159, 248, 0.15);",
    "    --on-accent: #0f1318;",
    "    --success: #46be8a;",
    "    --success-soft: rgba(70, 190, 138, 0.14);",
    "    --danger: #f27474;",
    "    --danger-soft: rgba(242, 116, 116, 0.15);",
    "    --on-danger: #0f1318;",
    "    --warn: #e3aa4f;",
    "    --warn-soft: rgba(227, 170, 79, 0.15);",
    "    --template: #ae89fa;",
    "    --template-soft: rgba(174, 137, 250, 0.15);",
    "    --shadow-popover: 0 10px 28px rgba(0, 0, 0, 0.42);",
    "    --select-chevron: url(\"data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='16'%20height='16'%20viewBox='0%200%2016%2016'%20fill='none'%20stroke='%2393a1b5'%20stroke-width='1.8'%20stroke-linecap='round'%20stroke-linejoin='round'%3E%3Cpolyline%20points='4%206%208%2010%2012%206'/%3E%3C/svg%3E\");",
    "    --workspace-bg: var(--bg);",
    "    --chrome-bg: var(--surface);",
    "    --radius: 8px;",
    "    --radius-sm: 6px;",
    "    --font-sans: system-ui, -apple-system, \"Segoe UI\", Roboto, sans-serif;",
    "    --font-mono: ui-monospace, \"JetBrains Mono\", \"Cascadia Code\", monospace;",
    "}",
    "html[data-theme=\"light\"] {",
    "    color-scheme: light;",
    "    --bg: #f1f4f8;",
    "    --surface: #ffffff;",
    "    --surface-alt: #f7f9fc;",
    "    --surface-hover: #eef2f8;",
    "    --border: #d5dde8;",
    "    --border-subtle: rgba(24, 32, 44, 0.08);",
    "    --text: #161e2a;",
    "    --text-muted: #5a677a;",
    "    --accent: #2260c4;",
    "    --accent-soft: rgba(34, 96, 196, 0.11);",
    "    --on-accent: #ffffff;",
    "    --success: #157347;",
    "    --success-soft: rgba(21, 115, 71, 0.11);",
    "    --danger: #c63939;",
    "    --danger-soft: rgba(198, 57, 57, 0.11);",
    "    --on-danger: #ffffff;",
    "    --warn: #8f5808;",
    "    --warn-soft: rgba(143, 88, 8, 0.12);",
    "    --template: #6942bf;",
    "    --template-soft: rgba(105, 66, 191, 0.11);",
    "    --shadow-popover: 0 10px 26px rgba(15, 23, 42, 0.14);",
    "    --select-chevron: url(\"data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='16'%20height='16'%20viewBox='0%200%2016%2016'%20fill='none'%20stroke='%235a677a'%20stroke-width='1.8'%20stroke-linecap='round'%20stroke-linejoin='round'%3E%3Cpolyline%20points='4%206%208%2010%2012%206'/%3E%3C/svg%3E\");",
    "    --workspace-bg: var(--surface);",
    "    --chrome-bg: var(--bg);",
    "}",
    "*, *::before, *::after { box-sizing: border-box; }",
    "[hidden] { display: none !important; }",
    "html, body {",
    "    margin: 0;",
    "    padding: 0;",
    "    width: 100%;",
    "    height: 100%;",
    "    background: transparent;",
    "    color: var(--text);",
    "    font-family: var(--font-sans);",
    "    font-size: 13px;",
    "    line-height: 1.5;",
    "}",
    "#plugin-root { width: 100%; height: 100%; display: flex; flex-direction: column; min-height: 0; }",
    ".muted-note { color: var(--text-muted); margin: 0; font-size: 12px; }",
    ".tile-sandbox-window-body { position: relative; flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: row; overflow: hidden; }",
    ".tile-sandbox-center { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }",
    ".tile-sandbox-surface { flex: 1; min-width: 0; min-height: 0; overflow: auto; }",
    ".tile-sandbox-drawer { display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--chrome-bg); overflow: hidden; }",
    ".tile-sandbox-drawer-left { width: var(--tile-sandbox-left-width, 224px); flex-shrink: 0; border-right: 1px solid var(--border); }",
    ".tile-sandbox-drawer-right { width: var(--tile-sandbox-right-width, 232px); flex-shrink: 0; border-left: 1px solid var(--border); }",
    ".tile-sandbox-drawer-bottom { height: var(--tile-sandbox-bottom-height, 156px); flex-shrink: 0; border-top: 1px solid var(--border); }",
    ".tile-sandbox-drawer-resize { flex-shrink: 0; background: transparent; transition: background-color 120ms ease; }",
    ".tile-sandbox-drawer-resize-left, .tile-sandbox-drawer-resize-right { width: 5px; cursor: col-resize; }",
    ".tile-sandbox-drawer-resize-bottom { height: 5px; cursor: row-resize; }",
    ".tile-sandbox-drawer-resize:hover { background: var(--accent-soft); }",
    ".tile-sandbox-window-body[data-drawer-mode=\"overlay\"] .tile-sandbox-drawer-left { position: absolute; top: 0; bottom: 0; left: 0; z-index: 10; width: min(var(--tile-sandbox-left-width, 224px), 84%); box-shadow: var(--shadow-popover); }",
    ".tile-sandbox-window-body[data-drawer-mode=\"overlay\"] .tile-sandbox-drawer-right { position: absolute; top: 0; bottom: 0; right: 0; z-index: 10; width: min(var(--tile-sandbox-right-width, 232px), 84%); box-shadow: var(--shadow-popover); }",
    ".tile-sandbox-window-body[data-drawer-mode=\"overlay\"] .tile-sandbox-drawer-resize-left, .tile-sandbox-window-body[data-drawer-mode=\"overlay\"] .tile-sandbox-drawer-resize-right { display: none; }",
    ".tile-sandbox-scrim { position: absolute; inset: 0; z-index: 9; background: rgba(0, 0, 0, 0.34); }",
    ".tile-sandbox-drawer-tabs { display: flex; gap: 2px; padding: 5px 6px; border-bottom: 1px solid var(--border-subtle); background: var(--surface); flex-shrink: 0; overflow-x: auto; }",
    ".tile-sandbox-drawer-tab { display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border: 1px solid transparent; border-radius: 4px; background: transparent; color: var(--text-muted); font: inherit; font-size: 11.5px; cursor: pointer; }",
    ".tile-sandbox-drawer-tab[aria-selected=\"true\"] { background: var(--accent-soft); color: var(--accent); }",
    ".tile-sandbox-drawer-tab-icon { display: inline-block; width: 6px; height: 6px; border-radius: 999px; background: currentColor; opacity: 0.7; flex-shrink: 0; }",
    ".tile-sandbox-drawer-body { flex: 1; min-height: 0; overflow: auto; padding: 8px; }",
    ".tile-sandbox-drawer-pane { height: 100%; display: flex; flex-direction: column; min-height: 0; }",
    ".btn {",
    "    display: inline-flex; align-items: center; justify-content: center; gap: 6px;",
    "    border: 1px solid var(--border); border-radius: var(--radius-sm);",
    "    background: var(--surface-alt); color: var(--text); font: inherit; font-size: 12px;",
    "    padding: 5px 10px; cursor: pointer;",
    "}",
    ".btn:hover:not(:disabled) { background: var(--surface-hover); border-color: var(--accent); }",
    ".btn-primary { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }",
    ".btn-subtle { background: transparent; border-color: var(--border); color: var(--text); }",
    ".btn-xs { padding: 3px 8px; font-size: 11.5px; }",
].join("\n");
const SHA256_INITIAL_HASH = Object.freeze([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const SHA256_ROUND_CONSTANTS = Object.freeze([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const UTF8_ENCODER = new TextEncoder();

/** @type {Readonly<{ csp: string, html: string, scriptSha256Base64: string, scriptSource: string }> | null} */
let cachedSandboxFrameDocument = null;

/**
 * Returns the static, host-owned inline bootstrap script executed inside every external plugin
 * sandbox `<iframe>`. Never interpolates untrusted or plugin-controlled content.
 * @returns {string}
 */
export function buildSandboxBootstrapScriptSource() {
    return `(${runSandboxBootstrap.toString()})(window, document);`;
}

/**
 * Builds the strict Content-Security-Policy string for external plugin sandbox `<iframe>` documents.
 * @param {string} scriptSha256Base64 Base64-encoded SHA-256 digest of the inline bootstrap script.
 * @returns {string}
 */
export function buildSandboxFrameCsp(scriptSha256Base64) {
    return [
        "default-src 'none'",
        `script-src 'self' 'sha256-${scriptSha256Base64}' blob:`,
        "style-src 'unsafe-inline' blob:",
        "img-src data: blob:",
        "font-src data:",
        "media-src 'none'",
        "connect-src 'none'",
        "object-src 'none'",
        "frame-src 'none'",
        "child-src 'none'",
        "worker-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
    ].join("; ");
}

/**
 * Returns the cached immutable sandbox `<iframe>` HTML document paired with its exact CSP and
 * bootstrap script SHA-256 digest.
 * @returns {Readonly<{ csp: string, html: string, scriptSha256Base64: string, scriptSource: string }>}
 */
export function buildSandboxFrameDocument() {
    if (cachedSandboxFrameDocument !== null) {
        return cachedSandboxFrameDocument;
    }
    const scriptSource = buildSandboxBootstrapScriptSource();
    const scriptSha256Base64 = computeSha256Base64(scriptSource);
    const csp = buildSandboxFrameCsp(scriptSha256Base64);
    const html = [
        "<!doctype html>",
        '<html lang="en" data-theme="dark">',
        "<head>",
        '<meta charset="utf-8">',
        `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
        "<title>Stratomicon Plugin Sandbox</title>",
        `<style>${SANDBOX_BASE_STYLES}</style>`,
        "</head>",
        `<body><div id="plugin-root"></div><script>${scriptSource}</script></body>`,
        "</html>",
    ].join("\n");
    cachedSandboxFrameDocument = Object.freeze({
        csp,
        html,
        scriptSha256Base64,
        scriptSource,
    });
    return cachedSandboxFrameDocument;
}

/**
 * Computes a deterministic FIPS 180-4 SHA-256 digest encoded in standard Base64 for CSP hashing.
 * @param {string} inputText UTF-8 input text.
 * @returns {string}
 */
export function computeSha256Base64(inputText) {
    const inputBytes = UTF8_ENCODER.encode(String(inputText ?? ""));
    const padded = padSha256Message(inputBytes);
    const words = new Uint32Array(64);
    const hash = new Uint32Array(SHA256_INITIAL_HASH);

    for (let chunkOffset = 0; chunkOffset < padded.length; chunkOffset += 64) {
        for (let index = 0; index < 16; index += 1) {
            const offset = chunkOffset + index * 4;
            words[index] =
                ((padded[offset] << 24) |
                    (padded[offset + 1] << 16) |
                    (padded[offset + 2] << 8) |
                    padded[offset + 3]) >>>
                0;
        }
        for (let index = 16; index < 64; index += 1) {
            const prev15 = words[index - 15];
            const prev2 = words[index - 2];
            const sigma0 = (rotateRight(prev15, 7) ^ rotateRight(prev15, 18) ^ (prev15 >>> 3)) >>> 0;
            const sigma1 = (rotateRight(prev2, 17) ^ rotateRight(prev2, 19) ^ (prev2 >>> 10)) >>> 0;
            words[index] = (words[index - 16] + sigma0 + words[index - 7] + sigma1) >>> 0;
        }

        let regA = hash[0];
        let regB = hash[1];
        let regC = hash[2];
        let regD = hash[3];
        let regE = hash[4];
        let regF = hash[5];
        let regG = hash[6];
        let regH = hash[7];

        for (let round = 0; round < 64; round += 1) {
            const sum1 = (rotateRight(regE, 6) ^ rotateRight(regE, 11) ^ rotateRight(regE, 25)) >>> 0;
            const choice = ((regE & regF) ^ (~regE & regG)) >>> 0;
            const temp1 = (regH + sum1 + choice + SHA256_ROUND_CONSTANTS[round] + words[round]) >>> 0;
            const sum0 = (rotateRight(regA, 2) ^ rotateRight(regA, 13) ^ rotateRight(regA, 22)) >>> 0;
            const majority = ((regA & regB) ^ (regA & regC) ^ (regB & regC)) >>> 0;
            const temp2 = (sum0 + majority) >>> 0;

            regH = regG;
            regG = regF;
            regF = regE;
            regE = (regD + temp1) >>> 0;
            regD = regC;
            regC = regB;
            regB = regA;
            regA = (temp1 + temp2) >>> 0;
        }

        hash[0] = (hash[0] + regA) >>> 0;
        hash[1] = (hash[1] + regB) >>> 0;
        hash[2] = (hash[2] + regC) >>> 0;
        hash[3] = (hash[3] + regD) >>> 0;
        hash[4] = (hash[4] + regE) >>> 0;
        hash[5] = (hash[5] + regF) >>> 0;
        hash[6] = (hash[6] + regG) >>> 0;
        hash[7] = (hash[7] + regH) >>> 0;
    }

    const digestBytes = new Uint8Array(32);
    for (let index = 0; index < 8; index += 1) {
        digestBytes[index * 4] = (hash[index] >>> 24) & 0xff;
        digestBytes[index * 4 + 1] = (hash[index] >>> 16) & 0xff;
        digestBytes[index * 4 + 2] = (hash[index] >>> 8) & 0xff;
        digestBytes[index * 4 + 3] = hash[index] & 0xff;
    }
    return encodeBytesToBase64(digestBytes);
}

/**
 * Self-contained sandbox bootstrap executed inside an external plugin's `<iframe sandbox="allow-scripts">`.
 * Must capture zero outer module references so `runSandboxBootstrap.toString()` runs standalone
 * inside the iframe and directly inside Node.js tests.
 * @param {any} windowObject Sandbox iframe window object.
 * @param {any} documentObject Sandbox iframe document object.
 * @param {{ loadModule?: (entrySource: string, initPayload: Record<string, any>) => Promise<any> }} [testOptions] Optional test module loader hook.
 */
export function runSandboxBootstrap(windowObject, documentObject, testOptions) {
    const PROTOCOL = "plugin-bridge/1";
    const NONCE_PREFIX = "#nonce=";
    const NONCE_REGEX = /^[0-9a-f]{32,64}$/;
    const RPC_CLIENT_TIMEOUT_MS = 16_000;
    const STATE_SAVE_DEBOUNCE_MS = 150;
    const FOCUS_DEDUP_WINDOW_MS = 50;
    const MAX_ERROR_CHARS = 512;
    const MAX_PENDING_RPC_REQUESTS = 128;
    const INTERACTIVE_MODAL_RPC_METHODS = new Set(["shell.showConfirm", "shell.showPrompt"]);
    const SANDBOX_UI_TOKENS = Object.freeze({
        accent: "--accent",
        accentSoft: "--accent-soft",
        bg: "--bg",
        border: "--border",
        borderSubtle: "--border-subtle",
        chromeBg: "--chrome-bg",
        danger: "--danger",
        dangerSoft: "--danger-soft",
        fontMono: "--font-mono",
        fontSans: "--font-sans",
        onAccent: "--on-accent",
        onDanger: "--on-danger",
        radius: "--radius",
        radiusSm: "--radius-sm",
        selectChevron: "--select-chevron",
        shadowPopover: "--shadow-popover",
        success: "--success",
        successSoft: "--success-soft",
        surface: "--surface",
        surfaceAlt: "--surface-alt",
        surfaceHover: "--surface-hover",
        template: "--template",
        templateSoft: "--template-soft",
        text: "--text",
        textMuted: "--text-muted",
        warn: "--warn",
        warnSoft: "--warn-soft",
        workspaceBg: "--workspace-bg",
    });
    /** @type {Set<string>} */
    const ALLOWED_TOKEN_VARS = new Set(Object.values(SANDBOX_UI_TOKENS));
    const UI_Z_INDEX = Object.freeze({
        extensionOverlay: 1200,
        hostModal: 1220,
        local: 1,
        priorityTop: 1300,
        workspace: 20,
    });

    const extractNonce = () => {
        const rawHash = String(windowObject?.location?.hash ?? "");
        if (!rawHash.startsWith(NONCE_PREFIX)) {
            return null;
        }
        const candidate = rawHash.slice(NONCE_PREFIX.length);
        if (!NONCE_REGEX.test(candidate)) {
            return null;
        }
        try {
            windowObject.history?.replaceState?.(
                null,
                "",
                `${windowObject.location.pathname ?? ""}${windowObject.location.search ?? ""}`
            );
        } catch {
            // Opaque origins disallow history.replaceState in strict browsers.
        }
        return candidate;
    };

    const sanitizeErrorMessage = (rawError) => {
        const rawText =
            rawError instanceof Error && typeof rawError.message === "string"
                ? rawError.message
                : typeof rawError === "string"
                  ? rawError
                  : "External plugin encountered an error.";
        const trimmed = rawText.replace(/[\r\n\t]+/g, " ").trim();
        return trimmed.length > MAX_ERROR_CHARS
            ? trimmed.slice(0, MAX_ERROR_CHARS)
            : trimmed.length > 0
              ? trimmed
              : "External plugin encountered an error.";
    };

    const expectedNonce = extractNonce();
    if (expectedNonce === null || !windowObject?.parent || windowObject.parent === windowObject) {
        return;
    }

    let disposed = false;
    let activePort = null;
    let nextRequestId = 1;
    let activeTheme = "dark";
    let activeVaultEpoch = 0;
    let activeRestoreWorkspaceState = true;
    let activeCssVars = Object.freeze({});
    let activeTokens = Object.freeze({});
    let activeSurface = "background";
    let activeSlotId = null;
    let activeWindowId = null;
    let activeWorkspaceId = 1;
    let activeWidthPx = 640;
    let activeHeightPx = 480;
    let mountedElement = null;
    let activeNomBaseContext = null;
    let activeWindowController = null;
    let stateSaveTimerId = null;
    let stateDirty = false;
    let lastFocusNotifyMs = -Infinity;
    let lastFocusNotifyType = "";
    const lifecycleController = new AbortController();
    const pendingRequests = new Map();
    const eventListeners = new Map();
    const slotActivateHandlers = [];
    const slotActionHandlers = [];
    const windowOpenEntityHandlers = [];
    const windowOpenVaultFileHandlers = [];
    const mountedCleanups = [];
    const stateProviders = [];
    const activeLocalOverlayServices = new Set();

    const emitLocalEvent = (topic, payload) => {
        const listeners = eventListeners.get(topic);
        if (!listeners || listeners.size === 0) {
            return;
        }
        for (const handler of [...listeners]) {
            try {
                handler(payload);
            } catch (error) {
                reportPluginError(error, false);
            }
        }
    };

    const reportPluginError = (rawError, fatal) => {
        if (disposed || activePort === null) {
            return;
        }
        const isFatal = Boolean(fatal);
        try {
            activePort.postMessage({
                fatal: isFatal,
                message: sanitizeErrorMessage(rawError),
                protocol: PROTOCOL,
                type: "plugin:error",
            });
        } catch {
            // Ignore closed port errors while reporting failures.
        }
        if (isFatal) {
            performUnmount({ flushState: false, sendUnmounted: false });
        }
    };

    const notifyHostFocus = () => {
        if (disposed || activePort === null) {
            return;
        }
        try {
            activePort.postMessage({
                protocol: PROTOCOL,
                type: "sandbox:focus",
                windowId: activeWindowId,
            });
        } catch {
            // Ignore closed port errors.
        }
    };

    const applyThemeSnapshot = (snapshot) => {
        if (!snapshot || typeof snapshot !== "object") {
            return;
        }
        activeTheme = snapshot.theme === "light" ? "light" : "dark";
        const rootElement = documentObject?.documentElement;
        if (rootElement?.dataset) {
            rootElement.dataset.theme = activeTheme;
        }
        if (typeof rootElement?.setAttribute === "function") {
            rootElement.setAttribute("data-theme", activeTheme);
        }
        if (rootElement?.style) {
            rootElement.style.colorScheme = activeTheme;
        }
        const nextCssVars = {};
        const tokenMap =
            snapshot.tokens && typeof snapshot.tokens === "object" ? snapshot.tokens : {};
        for (const [cssVar, cssValue] of Object.entries(tokenMap)) {
            if (typeof cssVar === "string" && cssVar.startsWith("--") && typeof cssValue === "string") {
                nextCssVars[cssVar] = cssValue;
                if (typeof rootElement?.style?.setProperty === "function") {
                    rootElement.style.setProperty(cssVar, cssValue);
                }
            }
        }
        const nextTokens = {};
        for (const [tokenKey, cssVar] of Object.entries(SANDBOX_UI_TOKENS)) {
            nextTokens[tokenKey] = Object.hasOwn(nextCssVars, cssVar) ? nextCssVars[cssVar] : "";
        }
        activeCssVars = Object.freeze(nextCssVars);
        activeTokens = Object.freeze(nextTokens);
    };

    const sendRpcRequest = (method, params) => {
        if (disposed || activePort === null) {
            return Promise.reject(
                Object.assign(new Error("Plugin sandbox is disposed."), { code: "plugin_unloaded" })
            );
        }
        if (pendingRequests.size >= MAX_PENDING_RPC_REQUESTS) {
            return Promise.reject(
                Object.assign(new Error("Plugin exceeded maximum pending RPC requests."), {
                    code: "too_many_requests",
                })
            );
        }
        const requestId = nextRequestId;
        nextRequestId += 1;
        return new Promise((resolve, reject) => {
            let timerId = null;
            if (!INTERACTIVE_MODAL_RPC_METHODS.has(method)) {
                timerId = setTimeout(() => {
                    pendingRequests.delete(requestId);
                    reject(
                        Object.assign(new Error(`RPC request ${method} timed out.`), {
                            code: "rpc_timeout",
                        })
                    );
                }, RPC_CLIENT_TIMEOUT_MS);
                const timerHandle = /** @type {any} */ (timerId);
                if (typeof timerHandle?.unref === "function") {
                    timerHandle.unref();
                }
            }
            pendingRequests.set(requestId, { reject, resolve, timerId });
            try {
                activePort.postMessage({
                    id: requestId,
                    method,
                    params: params ?? {},
                    protocol: PROTOCOL,
                    type: "rpc:request",
                });
            } catch {
                if (timerId !== null) {
                    clearTimeout(timerId);
                }
                pendingRequests.delete(requestId);
                reject(
                    Object.assign(new Error("Plugin bridge channel is closed."), {
                        code: "plugin_unloaded",
                    })
                );
            }
        });
    };

    const flushDirtyStateProviders = () => {
        if (stateSaveTimerId !== null) {
            clearTimeout(stateSaveTimerId);
            stateSaveTimerId = null;
        }
        stateDirty = false;
        if (
            disposed ||
            !activeRestoreWorkspaceState ||
            activePort === null ||
            stateProviders.length === 0
        ) {
            return;
        }
        const epochAtCapture = activeVaultEpoch;
        for (const provider of [...stateProviders]) {
            try {
                const data = provider.capture();
                if (data !== undefined) {
                    void sendRpcRequest("state.save", {
                        data,
                        expectedVaultEpoch: epochAtCapture,
                        version:
                            Number.isSafeInteger(provider.version) && provider.version >= 1
                                ? provider.version
                                : 1,
                    }).catch(() => {});
                }
            } catch {
                // Isolate capture failures.
            }
        }
    };

    const buildSafeUiKit = (defaultShell) => {
        const ALLOWED_INPUT_TYPES = new Set(["email", "number", "search", "text", "url"]);
        const BLOCKED_ATTR_NAMES = new Set([
            "action",
            "class",
            "data",
            "formaction",
            "href",
            "is",
            "ping",
            "poster",
            "src",
            "srcdoc",
            "srcset",
            "style",
            "xlink:href",
            "xml:base",
            "xmlns",
        ]);
        const BLOCKED_TAG_NAMES = new Set([
            "applet",
            "base",
            "embed",
            "iframe",
            "link",
            "math",
            "meta",
            "noscript",
            "object",
            "script",
            "style",
            "svg",
            "template",
        ]);
        const CONTENT_EDITABLE_SELECTOR =
            '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
        const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
        const EDITABLE_TAG_NAMES = new Set(["INPUT", "SELECT", "TEXTAREA"]);
        const ICON_SIZE_CLASSES = Object.freeze({
            md: "",
            sm: "skit-icon-sm",
            xs: "skit-icon-xs",
        });
        const KEY_DISPLAY_LABELS = Object.freeze({
            ArrowDown: "↓",
            ArrowLeft: "←",
            ArrowRight: "→",
            ArrowUp: "↑",
            Backspace: "Backspace",
            Delete: "Delete",
            Enter: "↵",
            Escape: "Escape",
            PageDown: "Page Down",
            PageUp: "Page Up",
            Space: "Space",
            Tab: "Tab",
            arrowdown: "↓",
            arrowleft: "←",
            arrowright: "→",
            arrowup: "↑",
            backspace: "Backspace",
            delete: "Delete",
            enter: "↵",
            escape: "Escape",
            pagedown: "Page Down",
            pageup: "Page Up",
            plus: "+",
            space: "Space",
            tab: "Tab",
        });
        const MAX_SVG_ATTR_LENGTH = 128;
        const PLUGIN_CLASS_PART_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
        const PLUGIN_PREFIX_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
        const POPOVER_ESTIMATED_HEIGHT_PX = 210;
        const POPOVER_ESTIMATED_WIDTH_PX = 220;
        const POPOVER_GAP_PX = 6;
        const POPOVER_MARGIN_PX = 8;
        const SAFE_SVG_FILL_PATTERN =
            /^(?:none|currentcolor|transparent|#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|[a-z]{2,32}|var\(--[a-z0-9_-]{1,64}\)|(?:rgb|rgba|hsl|hsla)\([0-9a-z.,%/\s+-]{1,64}\))$/i;
        const SAFE_SVG_SHAPE_TAGS = new Set([
            "circle",
            "ellipse",
            "g",
            "line",
            "path",
            "polygon",
            "polyline",
            "rect",
        ]);
        const SAFE_SVG_STROKE_WIDTH_PATTERN = /^\d+(?:\.\d+)?(?:px|em|rem|%)?$/i;
        const SVG_DISALLOWED_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
        const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
        const SVG_URL_FUNCTION_PATTERN = /url\s*\(/i;
        const SVG_VIEWBOX_PATTERN =
            /^-?\d+(?:\.\d+)?(?:\s+|,\s*)-?\d+(?:\.\d+)?(?:\s+|,\s*)\d+(?:\.\d+)?(?:\s+|,\s*)\d+(?:\.\d+)?$/;
        const VALID_ATTR_NAME_PATTERN = /^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/;
        const BADGE_TONES = Object.freeze({
            accent: "skit-badge-accent",
            danger: "skit-badge-danger",
            neutral: "",
            success: "skit-badge-success",
            template: "skit-badge-template",
            warn: "skit-badge-warn",
        });
        const BANNER_TONES = Object.freeze({
            danger: "skit-banner-danger",
            info: "skit-banner-info",
            success: "skit-banner-success",
            warn: "skit-banner-warn",
        });
        const BUTTON_VARIANTS = Object.freeze({
            danger: "skit-btn-danger",
            "danger-solid": "skit-btn-danger-solid",
            default: "",
            ghost: "skit-btn-ghost",
            "ghost-danger": "skit-btn-ghost skit-btn-ghost-danger",
            primary: "skit-btn-primary",
            solid: "skit-btn-solid",
        });
        const CARD_PADDINGS = Object.freeze({
            md: "",
            none: "skit-card-flush",
            sm: "skit-card-compact",
        });
        const SURFACE_PLANES = Object.freeze({
            chrome: "skit-surface-chrome",
            contained: "skit-surface-contained",
            surface: "skit-surface-base",
            workspace: "skit-surface-workspace",
        });

        const clampNumber = (value, minimum, maximum) => {
            const safeMin = Number.isFinite(minimum) ? minimum : 0;
            const safeMax = Number.isFinite(maximum) ? Math.max(safeMin, maximum) : safeMin;
            if (!Number.isFinite(value)) {
                return safeMin;
            }
            return Math.max(safeMin, Math.min(safeMax, value));
        };

        const composeClasses = (...inputs) => {
            const unique = new Set();
            const addTokens = (raw) => {
                const trimmed = raw.trim();
                if (trimmed.length === 0) {
                    return;
                }
                for (const token of trimmed.split(/\s+/)) {
                    if (token.length > 0) {
                        unique.add(token);
                    }
                }
            };
            for (const entry of inputs) {
                if (typeof entry === "string") {
                    addTokens(entry);
                } else if (Array.isArray(entry)) {
                    for (const item of entry) {
                        if (typeof item === "string") {
                            addTokens(item);
                        }
                    }
                }
            }
            return Array.from(unique).join(" ");
        };

        const lookupClass = (table, key, fallback) =>
            typeof key === "string" && Object.hasOwn(table, key) ? table[key] : fallback;

        const isBlockedAttr = (trimmedName) => {
            if (trimmedName.length === 0 || !VALID_ATTR_NAME_PATTERN.test(trimmedName)) {
                return true;
            }
            const lower = trimmedName.toLowerCase();
            return (
                lower.startsWith("on") ||
                BLOCKED_ATTR_NAMES.has(lower) ||
                lower === "__proto__" ||
                lower === "constructor" ||
                lower === "prototype"
            );
        };

        const filterStringAttrs = (attrs, requiredAttrs = null) => {
            let reservedNames = null;
            if (requiredAttrs && typeof requiredAttrs === "object") {
                reservedNames = new Set();
                for (const key of Object.keys(requiredAttrs)) {
                    reservedNames.add(key.trim().toLowerCase());
                }
            }
            const filtered = Object.create(null);
            if (!attrs || typeof attrs !== "object") {
                return filtered;
            }
            for (const key of Object.keys(attrs)) {
                if (!Object.hasOwn(attrs, key)) {
                    continue;
                }
                const value = attrs[key];
                if (typeof value !== "string") {
                    continue;
                }
                const normalized = key.trim().toLowerCase();
                if (
                    normalized === "__proto__" ||
                    normalized === "constructor" ||
                    normalized === "prototype"
                ) {
                    continue;
                }
                if (reservedNames !== null && reservedNames.has(normalized)) {
                    continue;
                }
                filtered[key] = value;
            }
            return filtered;
        };

        const applySafeAttrs = (element, attrs, attrOptions = {}) => {
            if (!attrs || typeof attrs !== "object") {
                return;
            }
            const blockTypeAttr = attrOptions.blockTypeAttr === true;
            const rejectSvgUrlValues = attrOptions.rejectSvgUrlValues === true;
            for (const key of Object.keys(attrs)) {
                if (!Object.hasOwn(attrs, key)) {
                    continue;
                }
                const value = attrs[key];
                if (typeof value !== "string") {
                    continue;
                }
                const trimmed = key.trim();
                if (isBlockedAttr(trimmed)) {
                    continue;
                }
                if (blockTypeAttr && trimmed.toLowerCase() === "type") {
                    continue;
                }
                if (
                    rejectSvgUrlValues &&
                    (SVG_URL_FUNCTION_PATTERN.test(value) ||
                        SVG_DISALLOWED_CONTROL_PATTERN.test(value))
                ) {
                    continue;
                }
                element.setAttribute(trimmed, value);
            }
        };

        const attachListener = (target, eventType, handler, signal) => {
            if (
                signal &&
                typeof signal === "object" &&
                typeof signal.aborted === "boolean" &&
                typeof signal.addEventListener === "function"
            ) {
                target.addEventListener(eventType, handler, { signal });
                return;
            }
            target.addEventListener(eventType, handler);
        };

        const collectChildNodes = (doc, input, output, depth, seen) => {
            if (input === null || input === undefined || input === false || depth > 16) {
                return;
            }
            if (typeof input === "string" || typeof input === "number") {
                output.push(doc.createTextNode(String(input)));
                return;
            }
            if (typeof input !== "object") {
                return;
            }
            if ("nodeType" in input) {
                output.push(input);
                return;
            }
            if (depth >= 16 || seen.has(input)) {
                return;
            }
            const iteratorFn = input[Symbol.iterator];
            if (typeof iteratorFn !== "function") {
                return;
            }
            seen.add(input);
            try {
                for (const item of input) {
                    collectChildNodes(doc, item, output, depth + 1, seen);
                }
            } finally {
                seen.delete(input);
            }
        };

        const appendSafeChildren = (doc, parent, children) => {
            const nodes = [];
            collectChildNodes(doc, children, nodes, 0, new Set());
            if (nodes.length === 0) {
                return;
            }
            if (nodes.length === 1) {
                parent.appendChild(nodes[0]);
                return;
            }
            const fragment = doc.createDocumentFragment();
            for (const node of nodes) {
                fragment.appendChild(node);
            }
            parent.appendChild(fragment);
        };

        const replaceChildrenSafe = (doc, parent, children) => {
            const nodes = [];
            collectChildNodes(doc, children, nodes, 0, new Set());
            parent.replaceChildren(...nodes);
        };

        const createSafeElement = (doc, tagName, opts = {}) => {
            const normalizedTagName =
                typeof tagName === "string" ? tagName.trim().toLowerCase() : "";
            if (normalizedTagName.length === 0 || BLOCKED_TAG_NAMES.has(normalizedTagName)) {
                throw new RangeError(`Disallowed HTML element tag: ${String(tagName)}`);
            }
            const safe = opts ?? {};
            const element = doc.createElement(normalizedTagName);
            const cls = composeClasses(safe.className);
            if (cls.length > 0) {
                element.className = cls;
            }
            const hasExplicitType = typeof safe.type === "string" && safe.type.length > 0;
            if (hasExplicitType) {
                element.type = safe.type;
            }
            if (typeof safe.textContent === "string") {
                element.textContent = safe.textContent;
            }
            if (typeof safe.value === "string") {
                element.value = safe.value;
            }
            if (typeof safe.placeholder === "string") {
                element.placeholder = safe.placeholder;
            }
            if (typeof safe.title === "string") {
                element.title = safe.title;
            }
            if (safe.hidden === true) {
                element.hidden = true;
            }
            if (safe.disabled === true) {
                element.disabled = true;
            }
            applySafeAttrs(element, safe.attrs, { blockTypeAttr: hasExplicitType });
            if (safe.children !== undefined && safe.children !== null) {
                appendSafeChildren(doc, element, safe.children);
            }
            return element;
        };

        const createKbdBadge = (docOrLabel, maybeLabel) => {
            const hasDoc =
                docOrLabel &&
                typeof docOrLabel === "object" &&
                typeof docOrLabel.createElement === "function";
            const doc = hasDoc ? docOrLabel : documentObject;
            const keyLabel = hasDoc ? maybeLabel : docOrLabel;
            return createSafeElement(doc, "kbd", {
                className: "skit-kbd",
                textContent: String(keyLabel ?? ""),
            });
        };

        const isSafeSvgFill = (raw) =>
            typeof raw === "string" &&
            raw.length <= MAX_SVG_ATTR_LENGTH &&
            !CONTROL_CHAR_PATTERN.test(raw) &&
            SAFE_SVG_FILL_PATTERN.test(raw.trim());

        const isSafeSvgStrokeWidth = (raw) =>
            typeof raw === "string" &&
            raw.length <= MAX_SVG_ATTR_LENGTH &&
            !CONTROL_CHAR_PATTERN.test(raw) &&
            SAFE_SVG_STROKE_WIDTH_PATTERN.test(raw.trim());

        const isValidSvgViewBox = (raw) =>
            typeof raw === "string" &&
            raw.length <= MAX_SVG_ATTR_LENGTH &&
            !CONTROL_CHAR_PATTERN.test(raw) &&
            SVG_VIEWBOX_PATTERN.test(raw.trim());

        const createSvgIcon = (doc, shapes, svgOpts = {}) => {
            const safeOptions = svgOpts ?? {};
            const createSvgNode =
                typeof doc.createElementNS === "function"
                    ? (tag) => doc.createElementNS(SVG_NAMESPACE, tag)
                    : (tag) => doc.createElement(tag);
            const svg = createSvgNode("svg");
            const sizeClass = lookupClass(ICON_SIZE_CLASSES, safeOptions.size, "");
            svg.setAttribute("class", composeClasses("skit-icon", sizeClass, safeOptions.className));
            svg.setAttribute(
                "viewBox",
                isValidSvgViewBox(safeOptions.viewBox) ? safeOptions.viewBox.trim() : "0 0 24 24"
            );
            svg.setAttribute("aria-hidden", "true");
            if (isSafeSvgFill(safeOptions.fill)) {
                svg.setAttribute("fill", safeOptions.fill.trim());
            }
            if (isSafeSvgStrokeWidth(safeOptions.strokeWidth)) {
                svg.setAttribute("stroke-width", safeOptions.strokeWidth.trim());
            }
            const safeShapes = Array.isArray(shapes) ? shapes : [];
            for (const descriptor of safeShapes) {
                if (!Array.isArray(descriptor)) {
                    continue;
                }
                const [shapeTag, attributes] = descriptor;
                if (typeof shapeTag !== "string" || !SAFE_SVG_SHAPE_TAGS.has(shapeTag)) {
                    continue;
                }
                const node = createSvgNode(shapeTag);
                applySafeAttrs(node, attributes, { rejectSvgUrlValues: true });
                svg.appendChild(node);
            }
            return svg;
        };

        const isEditableTarget = (target) => {
            if (!target || typeof target !== "object") {
                return false;
            }
            if (target.isContentEditable === true || target.parentElement?.isContentEditable === true) {
                return true;
            }
            const closestEditable =
                typeof target.closest === "function"
                    ? target.closest(CONTENT_EDITABLE_SELECTOR)
                    : typeof target.parentElement?.closest === "function"
                      ? target.parentElement.closest(CONTENT_EDITABLE_SELECTOR)
                      : null;
            if (closestEditable !== null && closestEditable !== undefined) {
                return true;
            }
            const tagName = typeof target.tagName === "string" ? target.tagName.toUpperCase() : "";
            return EDITABLE_TAG_NAMES.has(tagName);
        };

        const readBoundingRect = (element) => {
            if (!element || typeof element.getBoundingClientRect !== "function") {
                return null;
            }
            const rect = element.getBoundingClientRect();
            if (
                !rect ||
                !Number.isFinite(rect.left) ||
                !Number.isFinite(rect.top) ||
                !Number.isFinite(rect.right) ||
                !Number.isFinite(rect.bottom)
            ) {
                return null;
            }
            return {
                bottom: rect.bottom,
                height: Number.isFinite(rect.height) ? rect.height : rect.bottom - rect.top,
                left: rect.left,
                right: rect.right,
                top: rect.top,
                width: Number.isFinite(rect.width) ? rect.width : rect.right - rect.left,
            };
        };

        const resolveDocAndOptions = (firstArg, secondArg) => {
            if (
                firstArg &&
                typeof firstArg === "object" &&
                typeof firstArg.createElement === "function"
            ) {
                return { doc: firstArg, opts: secondArg ?? {} };
            }
            return { doc: documentObject, opts: firstArg ?? {} };
        };

        const el = (tagName, attrs = {}, children = []) => {
            const normalizedTagName =
                typeof tagName === "string" ? tagName.trim().toLowerCase() : "";
            if (normalizedTagName.length === 0 || BLOCKED_TAG_NAMES.has(normalizedTagName)) {
                throw new RangeError(`Disallowed HTML element tag: ${String(tagName)}`);
            }
            const node = documentObject.createElement(normalizedTagName);
            if (attrs && typeof attrs === "object") {
                for (const key of Object.keys(attrs)) {
                    if (!Object.hasOwn(attrs, key)) {
                        continue;
                    }
                    const value = attrs[key];
                    if (value === undefined || value === null || value === false) {
                        continue;
                    }
                    if (key === "className") {
                        node.className = composeClasses(String(value));
                    } else if (key === "text") {
                        node.textContent = String(value);
                    } else if (key.startsWith("on") && typeof value === "function") {
                        node.addEventListener(key.slice(2).toLowerCase(), value);
                    } else {
                        const trimmed = key.trim();
                        if (!isBlockedAttr(trimmed)) {
                            node.setAttribute(trimmed, value === true ? "" : String(value));
                        }
                    }
                }
            }
            appendSafeChildren(documentObject, node, children);
            return node;
        };

        const clearChildren = (target) => {
            if (target && typeof target.replaceChildren === "function") {
                target.replaceChildren();
            }
        };

        const dom = Object.freeze({
            SVG_NAMESPACE,
            appendChildren: appendSafeChildren,
            clampNumber,
            clearChildren,
            composeClasses,
            createElement: (docOrTag, tagOrOpts, maybeOpts) => {
                if (typeof docOrTag === "string") {
                    return el(docOrTag, tagOrOpts, maybeOpts);
                }
                return createSafeElement(docOrTag, tagOrOpts, maybeOpts);
            },
            createKbdBadge,
            createSvgIcon,
            el,
            isEditableTarget,
            readBoundingRect,
            replaceChildrenSafe,
            text: (value) => documentObject.createTextNode(String(value ?? "")),
        });

        const components = Object.freeze({
            createBadge(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const toneClass = lookupClass(BADGE_TONES, opts.tone, "");
                const shapeClass = opts.mono ? "skit-chip" : "skit-badge";
                return createSafeElement(doc, "span", {
                    attrs: filterStringAttrs(opts.attrs),
                    className: composeClasses(
                        shapeClass,
                        toneClass,
                        opts.tabular ? "skit-tabular" : "",
                        opts.className
                    ),
                    textContent: String(opts.label ?? opts.text ?? ""),
                    title: opts.title,
                });
            },
            createBanner(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const toneClass = lookupClass(BANNER_TONES, opts.tone, "skit-banner-info");
                const requiredAttrs = {
                    role: opts.tone === "danger" ? "alert" : "status",
                };
                const root = createSafeElement(doc, "div", {
                    attrs: {
                        ...filterStringAttrs(opts.attrs, requiredAttrs),
                        ...requiredAttrs,
                    },
                    className: composeClasses("skit-banner", toneClass, opts.className),
                });
                const content = createSafeElement(doc, "div", { className: "skit-banner-content" });
                if (typeof opts.title === "string" && opts.title.length > 0) {
                    content.appendChild(
                        createSafeElement(doc, "div", {
                            className: "skit-banner-title",
                            textContent: opts.title,
                        })
                    );
                }
                if (typeof opts.message === "string" && opts.message.length > 0) {
                    content.appendChild(
                        createSafeElement(doc, "div", {
                            className: "skit-banner-message",
                            textContent: opts.message,
                        })
                    );
                }
                if (opts.children !== undefined && opts.children !== null) {
                    appendSafeChildren(doc, content, opts.children);
                }
                root.appendChild(content);
                if (opts.actions !== undefined && opts.actions !== null) {
                    const actions = createSafeElement(doc, "div", {
                        className: "skit-banner-actions",
                    });
                    appendSafeChildren(doc, actions, opts.actions);
                    root.appendChild(actions);
                }
                return root;
            },
            createButton(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const variantClass = lookupClass(BUTTON_VARIANTS, opts.variant, "");
                const sizeClass = opts.size === "xs" ? "skit-btn-xs" : "";
                const extraAttrs = {};
                if (typeof opts.pressed === "boolean") {
                    extraAttrs["aria-pressed"] = String(opts.pressed);
                }
                if (typeof opts.ariaLabel === "string" && opts.ariaLabel.length > 0) {
                    extraAttrs["aria-label"] = opts.ariaLabel;
                }
                const button = createSafeElement(doc, "button", {
                    attrs: { ...filterStringAttrs(opts.attrs, extraAttrs), ...extraAttrs },
                    className: composeClasses("skit-btn", variantClass, sizeClass, opts.className),
                    disabled: Boolean(opts.disabled),
                    title: opts.title,
                    type: "button",
                });
                if (opts.icon && typeof opts.icon === "object" && "nodeType" in opts.icon) {
                    button.appendChild(opts.icon);
                }
                const labelText =
                    typeof opts.label === "string"
                        ? opts.label
                        : typeof opts.text === "string"
                          ? opts.text
                          : "";
                if (labelText.length > 0) {
                    button.appendChild(
                        createSafeElement(doc, "span", { textContent: labelText })
                    );
                }
                if (typeof opts.onClick === "function") {
                    attachListener(button, "click", opts.onClick, opts.signal);
                }
                return button;
            },
            createCard(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const paddingClass = lookupClass(CARD_PADDINGS, opts.padding, "");
                const stateAttrs = {};
                if (typeof opts.selected === "boolean") {
                    stateAttrs["data-selected"] = String(opts.selected);
                }
                const root = createSafeElement(doc, "div", {
                    attrs: { ...filterStringAttrs(opts.attrs, stateAttrs), ...stateAttrs },
                    className: composeClasses(
                        "skit-card",
                        paddingClass,
                        opts.interactive ? "skit-card-interactive" : "",
                        opts.className
                    ),
                });
                if (opts.header !== undefined && opts.header !== null) {
                    const header = createSafeElement(doc, "div", { className: "skit-card-header" });
                    appendSafeChildren(doc, header, opts.header);
                    root.appendChild(header);
                }
                if (opts.children !== undefined && opts.children !== null) {
                    appendSafeChildren(doc, root, opts.children);
                }
                if (opts.footer !== undefined && opts.footer !== null) {
                    const footer = createSafeElement(doc, "div", { className: "skit-card-footer" });
                    appendSafeChildren(doc, footer, opts.footer);
                    root.appendChild(footer);
                }
                return root;
            },
            createEmptyState(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const root = createSafeElement(doc, "div", {
                    attrs: filterStringAttrs(opts.attrs),
                    className: composeClasses("skit-empty-state", opts.className),
                });
                if (opts.icon && typeof opts.icon === "object" && "nodeType" in opts.icon) {
                    const iconWrap = createSafeElement(doc, "div", { className: "skit-empty-icon" });
                    iconWrap.appendChild(opts.icon);
                    root.appendChild(iconWrap);
                }
                if (typeof opts.title === "string" && opts.title.length > 0) {
                    root.appendChild(
                        createSafeElement(doc, "h3", {
                            className: "skit-empty-title",
                            textContent: opts.title,
                        })
                    );
                }
                if (typeof opts.description === "string" && opts.description.length > 0) {
                    root.appendChild(
                        createSafeElement(doc, "p", {
                            className: "skit-empty-description",
                            textContent: opts.description,
                        })
                    );
                }
                if (opts.actions !== undefined && opts.actions !== null) {
                    const actions = createSafeElement(doc, "div", {
                        className: "skit-empty-actions",
                    });
                    appendSafeChildren(doc, actions, opts.actions);
                    root.appendChild(actions);
                }
                return root;
            },
            createField(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const root = createSafeElement(doc, "div", {
                    attrs: filterStringAttrs(opts.attrs),
                    className: composeClasses("skit-field", opts.className),
                });
                const labelNode = createSafeElement(doc, "label", {
                    className: "skit-field-label",
                    textContent: String(opts.label ?? ""),
                });
                const controlElement =
                    opts.control && typeof opts.control === "object" && "nodeType" in opts.control
                        ? opts.control
                        : null;
                const existingControlId =
                    controlElement && typeof controlElement.id === "string"
                        ? controlElement.id.trim()
                        : "";
                const controlId =
                    existingControlId.length > 0
                        ? existingControlId
                        : typeof opts.id === "string"
                          ? opts.id.trim()
                          : "";
                if (controlId.length > 0) {
                    labelNode.setAttribute("for", controlId);
                    if (!("htmlFor" in labelNode) || labelNode.htmlFor !== controlId) {
                        labelNode.htmlFor = controlId;
                    }
                    if (controlElement !== null && existingControlId.length === 0) {
                        controlElement.setAttribute("id", controlId);
                    }
                }
                root.appendChild(labelNode);
                if (controlElement !== null) {
                    root.appendChild(controlElement);
                }
                if (typeof opts.hint === "string" && opts.hint.length > 0) {
                    root.appendChild(
                        createSafeElement(doc, "div", {
                            className: "skit-field-hint",
                            textContent: opts.hint,
                        })
                    );
                }
                const errorNode = createSafeElement(doc, "div", {
                    attrs: { role: "alert" },
                    className: "skit-field-error",
                    hidden: true,
                });
                root.appendChild(errorNode);
                const setError = (message) => {
                    const hasError = typeof message === "string" && message.length > 0;
                    errorNode.textContent = hasError ? message : "";
                    errorNode.hidden = !hasError;
                    if (controlElement?.classList) {
                        controlElement.classList.toggle("skit-input-invalid", hasError);
                    }
                };
                if (typeof opts.error === "string" && opts.error.length > 0) {
                    setError(opts.error);
                }
                return { errorNode, labelNode, root, setError };
            },
            createFramedCard(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const embedded = Boolean(opts.embeddedInBlockCard);
                const root = createSafeElement(doc, "div", {
                    attrs: filterStringAttrs(opts.attrs),
                    className: composeClasses(
                        embedded ? "skit-framed-embedded" : "skit-framed",
                        opts.className
                    ),
                });
                const inner = createSafeElement(doc, "div", { className: "skit-framed-inner" });
                const headerNode = createSafeElement(doc, "div", {
                    className: "skit-framed-header",
                });
                const chipNode = createSafeElement(doc, "span", {
                    className: "skit-framed-chip",
                    hidden: typeof opts.chip !== "string" || opts.chip.length === 0,
                    textContent: typeof opts.chip === "string" ? opts.chip : "",
                });
                const actionsNode = createSafeElement(doc, "div", {
                    className: "skit-framed-actions",
                });
                if (opts.actions !== undefined && opts.actions !== null) {
                    appendSafeChildren(doc, actionsNode, opts.actions);
                }
                headerNode.append(chipNode, actionsNode);
                const bodyNode = createSafeElement(doc, "div", { className: "skit-framed-body" });
                if (opts.body !== undefined && opts.body !== null) {
                    appendSafeChildren(doc, bodyNode, opts.body);
                }
                const footerNode = createSafeElement(doc, "div", {
                    className: "skit-framed-footer",
                    hidden: opts.footer === undefined || opts.footer === null,
                });
                if (opts.footer !== undefined && opts.footer !== null) {
                    appendSafeChildren(doc, footerNode, opts.footer);
                }
                inner.append(headerNode, bodyNode, footerNode);
                root.appendChild(inner);
                return {
                    actionsNode,
                    bodyNode,
                    chipNode,
                    footerNode,
                    headerNode,
                    root,
                    setChip(label) {
                        const text = typeof label === "string" ? label : "";
                        chipNode.textContent = text;
                        chipNode.hidden = text.length === 0;
                    },
                    setFooter(content) {
                        const empty =
                            content === null ||
                            content === undefined ||
                            content === false ||
                            (typeof content === "string" && content.length === 0);
                        replaceChildrenSafe(doc, footerNode, empty ? null : content);
                        footerNode.hidden = empty;
                    },
                };
            },
            createIconButton(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const attrs = { "aria-label": String(opts.ariaLabel ?? "") };
                if (typeof opts.pressed === "boolean") {
                    attrs["aria-pressed"] = String(opts.pressed);
                }
                const button = createSafeElement(doc, "button", {
                    attrs: { ...filterStringAttrs(opts.attrs, attrs), ...attrs },
                    className: composeClasses(
                        "skit-icon-btn",
                        opts.size === "sm" ? "skit-icon-btn-sm" : "",
                        opts.activeTab ? "skit-icon-btn-tab" : "",
                        opts.className
                    ),
                    disabled: Boolean(opts.disabled),
                    title: opts.title ?? opts.ariaLabel,
                    type: "button",
                });
                if (opts.icon && typeof opts.icon === "object" && "nodeType" in opts.icon) {
                    button.appendChild(opts.icon);
                }
                if (typeof opts.onClick === "function") {
                    attachListener(button, "click", opts.onClick, opts.signal);
                }
                return button;
            },
            createInput(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const resolvedType =
                    typeof opts.type === "string" && ALLOWED_INPUT_TYPES.has(opts.type)
                        ? opts.type
                        : "text";
                const attrs = {};
                if (typeof opts.ariaLabel === "string" && opts.ariaLabel.length > 0) {
                    attrs["aria-label"] = opts.ariaLabel;
                }
                const input = createSafeElement(doc, "input", {
                    attrs: { ...filterStringAttrs(opts.attrs, attrs), ...attrs },
                    className: composeClasses(
                        "skit-input",
                        opts.mono ? "skit-mono" : "",
                        opts.invalid ? "skit-input-invalid" : "",
                        opts.className
                    ),
                    disabled: Boolean(opts.disabled),
                    placeholder: opts.placeholder,
                    title: opts.title,
                    type: resolvedType,
                    value: opts.value !== undefined ? String(opts.value) : "",
                });
                if (opts.readOnly === true) {
                    input.readOnly = true;
                }
                if (typeof opts.onInput === "function") {
                    attachListener(input, "input", (ev) => opts.onInput(input.value, ev), opts.signal);
                }
                if (typeof opts.onChange === "function") {
                    attachListener(
                        input,
                        "change",
                        (ev) => opts.onChange(input.value, ev),
                        opts.signal
                    );
                }
                return input;
            },
            createListRow(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const attrs = {
                    "aria-selected": String(Boolean(opts.selected)),
                    "data-cursor": String(Boolean(opts.cursor)),
                    "data-selected": String(Boolean(opts.selected)),
                    role: "option",
                };
                if (opts.disabled) {
                    attrs["aria-disabled"] = "true";
                }
                const row = createSafeElement(doc, "div", {
                    attrs: { ...filterStringAttrs(opts.attrs, attrs), ...attrs },
                    className: composeClasses(
                        "skit-list-row",
                        opts.disabled ? "skit-list-row-disabled" : "",
                        opts.className
                    ),
                    title: opts.titleTooltip,
                });
                if (opts.leading !== undefined && opts.leading !== null) {
                    const leading = createSafeElement(doc, "span", {
                        className: "skit-list-row-leading",
                    });
                    appendSafeChildren(doc, leading, opts.leading);
                    row.appendChild(leading);
                }
                const main = createSafeElement(doc, "div", { className: "skit-list-row-main" });
                main.appendChild(
                    createSafeElement(doc, "span", {
                        className: "skit-list-row-title",
                        textContent: String(opts.title ?? ""),
                    })
                );
                if (typeof opts.subtitle === "string" && opts.subtitle.length > 0) {
                    main.appendChild(
                        createSafeElement(doc, "span", {
                            className: "skit-list-row-subtitle",
                            textContent: opts.subtitle,
                        })
                    );
                }
                row.appendChild(main);
                if (opts.trailing !== undefined && opts.trailing !== null) {
                    const trailing = createSafeElement(doc, "span", {
                        className: "skit-list-row-trailing",
                    });
                    appendSafeChildren(doc, trailing, opts.trailing);
                    row.appendChild(trailing);
                }
                if (typeof opts.onClick === "function" && !opts.disabled) {
                    attachListener(row, "click", opts.onClick, opts.signal);
                }
                return row;
            },
            createSection(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const root = createSafeElement(doc, "section", {
                    attrs: filterStringAttrs(opts.attrs),
                    className: composeClasses("skit-section", opts.className),
                });
                const headerNode = createSafeElement(doc, "div", {
                    className: "skit-section-header",
                });
                const headingGroup = createSafeElement(doc, "div", {
                    className: "skit-section-heading",
                });
                if (typeof opts.title === "string" && opts.title.length > 0) {
                    headingGroup.appendChild(
                        createSafeElement(doc, "h3", {
                            className: "skit-section-title",
                            textContent: opts.title,
                        })
                    );
                }
                if (typeof opts.description === "string" && opts.description.length > 0) {
                    headingGroup.appendChild(
                        createSafeElement(doc, "p", {
                            className: "skit-section-description",
                            textContent: opts.description,
                        })
                    );
                }
                headerNode.appendChild(headingGroup);
                if (opts.actions !== undefined && opts.actions !== null) {
                    const actions = createSafeElement(doc, "div", {
                        className: "skit-section-actions",
                    });
                    appendSafeChildren(doc, actions, opts.actions);
                    headerNode.appendChild(actions);
                }
                root.appendChild(headerNode);
                const bodyNode = createSafeElement(doc, "div", { className: "skit-section-body" });
                if (opts.children !== undefined && opts.children !== null) {
                    appendSafeChildren(doc, bodyNode, opts.children);
                }
                root.appendChild(bodyNode);
                return { bodyNode, headerNode, root };
            },
            createSelect(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const attrs = {};
                if (typeof opts.ariaLabel === "string" && opts.ariaLabel.length > 0) {
                    attrs["aria-label"] = opts.ariaLabel;
                }
                const select = createSafeElement(doc, "select", {
                    attrs: { ...filterStringAttrs(opts.attrs, attrs), ...attrs },
                    className: composeClasses(
                        "skit-select",
                        opts.invalid ? "skit-input-invalid" : "",
                        opts.className
                    ),
                    disabled: Boolean(opts.disabled),
                    title: opts.title,
                });
                const fragment = doc.createDocumentFragment();
                const choices = Array.isArray(opts.options) ? opts.options : [];
                for (const choice of choices) {
                    if (!choice || typeof choice !== "object") {
                        continue;
                    }
                    fragment.appendChild(
                        createSafeElement(doc, "option", {
                            disabled: Boolean(choice.disabled),
                            textContent: String(choice.label ?? choice.value ?? ""),
                            value: String(choice.value ?? ""),
                        })
                    );
                }
                select.appendChild(fragment);
                if (typeof opts.value === "string") {
                    select.value = opts.value;
                }
                if (typeof opts.onChange === "function") {
                    attachListener(
                        select,
                        "change",
                        (ev) => opts.onChange(select.value, ev),
                        opts.signal
                    );
                }
                return select;
            },
            createSurface(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const planeClass = lookupClass(
                    SURFACE_PLANES,
                    opts.plane,
                    "skit-surface-workspace"
                );
                return createSafeElement(doc, "div", {
                    attrs: filterStringAttrs(opts.attrs),
                    children: opts.children,
                    className: composeClasses("skit-surface", planeClass, opts.className),
                });
            },
            createTextarea(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const attrs = {};
                if (typeof opts.ariaLabel === "string" && opts.ariaLabel.length > 0) {
                    attrs["aria-label"] = opts.ariaLabel;
                }
                if (Number.isSafeInteger(opts.rows) && opts.rows > 0) {
                    attrs.rows = String(opts.rows);
                }
                const textarea = createSafeElement(doc, "textarea", {
                    attrs: { ...filterStringAttrs(opts.attrs, attrs), ...attrs },
                    className: composeClasses(
                        "skit-textarea",
                        opts.mono ? "skit-mono" : "",
                        opts.ltrCode ? "skit-code-ltr" : "",
                        opts.invalid ? "skit-input-invalid" : "",
                        opts.className
                    ),
                    disabled: Boolean(opts.disabled),
                    placeholder: opts.placeholder,
                    title: opts.title,
                    value: opts.value !== undefined ? String(opts.value) : "",
                });
                if (opts.readOnly === true) {
                    textarea.readOnly = true;
                }
                if (typeof opts.onInput === "function") {
                    attachListener(
                        textarea,
                        "input",
                        (ev) => opts.onInput(textarea.value, ev),
                        opts.signal
                    );
                }
                return textarea;
            },
            createToggle(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                let checked = Boolean(opts.checked);
                const root = createSafeElement(doc, "div", {
                    attrs: filterStringAttrs(opts.attrs),
                    className: composeClasses("skit-toggle-row", opts.className),
                });
                if (
                    (typeof opts.label === "string" && opts.label.length > 0) ||
                    (typeof opts.description === "string" && opts.description.length > 0)
                ) {
                    const info = createSafeElement(doc, "div", { className: "skit-toggle-info" });
                    if (typeof opts.label === "string" && opts.label.length > 0) {
                        info.appendChild(
                            createSafeElement(doc, "span", {
                                className: "skit-toggle-label",
                                textContent: opts.label,
                            })
                        );
                    }
                    if (typeof opts.description === "string" && opts.description.length > 0) {
                        info.appendChild(
                            createSafeElement(doc, "span", {
                                className: "skit-toggle-description",
                                textContent: opts.description,
                            })
                        );
                    }
                    root.appendChild(info);
                }
                const button = createSafeElement(doc, "button", {
                    attrs: {
                        "aria-checked": String(checked),
                        "aria-label": String(opts.ariaLabel ?? opts.label ?? "Toggle"),
                        role: "switch",
                    },
                    className: "skit-toggle",
                    type: "button",
                });
                button.appendChild(
                    createSafeElement(doc, "span", { className: "skit-toggle-thumb" })
                );
                const setChecked = (nextChecked) => {
                    checked = Boolean(nextChecked);
                    button.setAttribute("aria-checked", String(checked));
                };
                const setDisabled = (nextDisabled) => {
                    const isDisabled = Boolean(nextDisabled);
                    button.disabled = isDisabled;
                    if (isDisabled) {
                        button.setAttribute("aria-disabled", "true");
                    } else {
                        button.removeAttribute("aria-disabled");
                    }
                };
                setDisabled(Boolean(opts.disabled));
                attachListener(
                    button,
                    "click",
                    (ev) => {
                        if (button.disabled) {
                            return;
                        }
                        setChecked(!checked);
                        if (typeof opts.onChange === "function") {
                            opts.onChange(checked, ev);
                        }
                    },
                    opts.signal
                );
                root.appendChild(button);
                return {
                    button,
                    isChecked: () => checked,
                    root,
                    setChecked,
                    setDisabled,
                };
            },
            createToolbar(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const requiredAttrs = { role: "toolbar" };
                const root = createSafeElement(doc, "div", {
                    attrs: { ...filterStringAttrs(opts.attrs, requiredAttrs), ...requiredAttrs },
                    className: composeClasses("skit-toolbar", opts.className),
                });
                if (opts.left !== undefined && opts.left !== null) {
                    const leftGroup = createSafeElement(doc, "div", {
                        className: "skit-toolbar-group skit-toolbar-left",
                    });
                    appendSafeChildren(doc, leftGroup, opts.left);
                    root.appendChild(leftGroup);
                }
                if (opts.center !== undefined && opts.center !== null) {
                    const centerGroup = createSafeElement(doc, "div", {
                        className: "skit-toolbar-group skit-toolbar-center",
                    });
                    appendSafeChildren(doc, centerGroup, opts.center);
                    root.appendChild(centerGroup);
                }
                if (opts.right !== undefined && opts.right !== null) {
                    const rightGroup = createSafeElement(doc, "div", {
                        className: "skit-toolbar-group skit-toolbar-right",
                    });
                    appendSafeChildren(doc, rightGroup, opts.right);
                    root.appendChild(rightGroup);
                }
                return root;
            },
        });
        const resolveAllowedTokenVar = (tokenKeyOrVar) => {
            if (typeof tokenKeyOrVar !== "string" || tokenKeyOrVar.length === 0) {
                return null;
            }
            if (Object.hasOwn(SANDBOX_UI_TOKENS, tokenKeyOrVar)) {
                return SANDBOX_UI_TOKENS[tokenKeyOrVar];
            }
            if (ALLOWED_TOKEN_VARS.has(tokenKeyOrVar)) {
                return tokenKeyOrVar;
            }
            return null;
        };

        const createStyleScope = (rawPrefix) => {
            const prefix = typeof rawPrefix === "string" ? rawPrefix.trim().toLowerCase() : "";
            if (!PLUGIN_PREFIX_PATTERN.test(prefix)) {
                throw new RangeError(
                    "Style scope prefix must match [a-z][a-z0-9-]{0,31} (lowercase ASCII letters, digits, hyphens)."
                );
            }
            const formatClass = (rawPart) => {
                const part = typeof rawPart === "string" ? rawPart.trim().toLowerCase() : "";
                return PLUGIN_CLASS_PART_PATTERN.test(part) ? `${prefix}-${part}` : "";
            };
            const className = (...parts) => {
                const resolved = [];
                for (const rawPart of parts) {
                    const token = formatClass(rawPart);
                    if (token.length > 0 && !resolved.includes(token)) {
                        resolved.push(token);
                    }
                }
                return resolved.join(" ");
            };
            return Object.freeze({
                className,
                extend(element, ...parts) {
                    if (!element || !element.classList) {
                        return element;
                    }
                    for (const rawPart of parts) {
                        const token = formatClass(rawPart);
                        if (token.length > 0) {
                            element.classList.add(token);
                        }
                    }
                    return element;
                },
                prefix,
                varName(rawSuffix) {
                    const suffix =
                        typeof rawSuffix === "string" ? rawSuffix.trim().toLowerCase() : "";
                    if (!PLUGIN_CLASS_PART_PATTERN.test(suffix)) {
                        throw new RangeError(
                            "CSS custom property suffix must match [a-z0-9][a-z0-9_-]{0,63}."
                        );
                    }
                    return `--${prefix}-${suffix}`;
                },
            });
        };

        const theme = Object.freeze({
            UI_TOKENS: SANDBOX_UI_TOKENS,
            UI_Z_INDEX,
            createStyleScope,
            getActiveTheme: () => activeTheme,
            readThemeSnapshot: () => Object.freeze({ theme: activeTheme, tokens: activeTokens }),
            readToken: (firstArg, secondArg) => {
                const keyOrVar = typeof firstArg === "string" ? firstArg : secondArg;
                const cssVar = resolveAllowedTokenVar(keyOrVar);
                if (cssVar === null) {
                    return "";
                }
                return Object.hasOwn(activeCssVars, cssVar) ? activeCssVars[cssVar] : "";
            },
            tokenVar: (tokenKeyOrVar) => {
                const cssVar = resolveAllowedTokenVar(tokenKeyOrVar);
                if (cssVar === null) {
                    throw new RangeError(`Unknown STRAT-UI Tier 2 token: ${String(tokenKeyOrVar)}`);
                }
                return `var(${cssVar})`;
            },
        });

        const resolveCursorIndex = (selectionState, visibleIds) => {
            if (selectionState.cursorId !== null) {
                const cursorIndex = visibleIds.indexOf(selectionState.cursorId);
                if (cursorIndex >= 0) {
                    return cursorIndex;
                }
            }
            if (selectionState.selectedIds.size > 0) {
                return visibleIds.findIndex((id) => selectionState.selectedIds.has(id));
            }
            return -1;
        };

        const rectsIntersect = (first, second) => {
            if (!first || !second) {
                return false;
            }
            const hasPositiveArea =
                first.right > first.left &&
                first.bottom > first.top &&
                second.right > second.left &&
                second.bottom > second.top;
            if (!hasPositiveArea) {
                return false;
            }
            return (
                first.left < second.right &&
                first.right > second.left &&
                first.top < second.bottom &&
                first.bottom > second.top
            );
        };

        const clearSelection = (selectionState, clearOptions = {}) => {
            const safeOptions = clearOptions ?? {};
            selectionState.selectedIds.clear();
            selectionState.anchorId = null;
            if (!safeOptions.keepCursor) {
                selectionState.cursorId = null;
            }
        };

        const selectSingle = (selectionState, id) => {
            selectionState.selectedIds.clear();
            selectionState.selectedIds.add(id);
            selectionState.anchorId = id;
            selectionState.cursorId = id;
        };

        const selectRange = (selectionState, visibleIds, targetId, additive) => {
            const targetIndex = visibleIds.indexOf(targetId);
            if (targetIndex < 0) {
                return;
            }
            const anchorIndex =
                selectionState.anchorId !== null ? visibleIds.indexOf(selectionState.anchorId) : -1;
            const startAnchor = anchorIndex >= 0 ? anchorIndex : targetIndex;
            const from = Math.min(startAnchor, targetIndex);
            const to = Math.max(startAnchor, targetIndex);
            if (!additive) {
                selectionState.selectedIds.clear();
            }
            for (let index = from; index <= to; index += 1) {
                selectionState.selectedIds.add(visibleIds[index]);
            }
            selectionState.anchorId = visibleIds[startAnchor];
            selectionState.cursorId = targetId;
        };

        const selection = Object.freeze({
            clearSelection,
            computeNormalizedRect(startX, startY, currentX, currentY) {
                const safeStartX = Number.isFinite(startX) ? startX : 0;
                const safeStartY = Number.isFinite(startY) ? startY : 0;
                const safeCurrentX = Number.isFinite(currentX) ? currentX : 0;
                const safeCurrentY = Number.isFinite(currentY) ? currentY : 0;
                const left = Math.min(safeStartX, safeCurrentX);
                const right = Math.max(safeStartX, safeCurrentX);
                const top = Math.min(safeStartY, safeCurrentY);
                const bottom = Math.max(safeStartY, safeCurrentY);
                return {
                    bottom,
                    height: bottom - top,
                    left,
                    right,
                    top,
                    width: right - left,
                };
            },
            createSelectionState: () => ({
                anchorId: null,
                cursorId: null,
                selectedIds: new Set(),
            }),
            getSelectedIds(selectionState, visibleIds = null) {
                if (selectionState.selectedIds.size === 0) {
                    return [];
                }
                if (!Array.isArray(visibleIds)) {
                    return Array.from(selectionState.selectedIds);
                }
                const ordered = [];
                for (const id of visibleIds) {
                    if (selectionState.selectedIds.has(id)) {
                        ordered.push(id);
                    }
                }
                return ordered;
            },
            moveCursor(selectionState, visibleIds, delta, moveOptions = {}) {
                if (typeof delta !== "number" || !Number.isFinite(delta)) {
                    return selectionState.cursorId;
                }
                if (visibleIds.length === 0) {
                    clearSelection(selectionState);
                    return null;
                }
                const safeOptions = moveOptions ?? {};
                const step = Math.trunc(delta);
                const currentIndex = resolveCursorIndex(selectionState, visibleIds);
                const rawTarget =
                    currentIndex < 0 ? (step >= 0 ? 0 : visibleIds.length - 1) : currentIndex + step;
                const targetIndex = Math.max(0, Math.min(visibleIds.length - 1, rawTarget));
                const targetId = visibleIds[targetIndex];
                if (safeOptions.extend) {
                    if (selectionState.anchorId === null && currentIndex >= 0) {
                        selectionState.anchorId = visibleIds[currentIndex];
                    }
                    selectRange(selectionState, visibleIds, targetId, false);
                    return targetId;
                }
                if (safeOptions.preserveSelection) {
                    selectionState.cursorId = targetId;
                    if (selectionState.anchorId === null) {
                        selectionState.anchorId = targetId;
                    }
                    return targetId;
                }
                selectSingle(selectionState, targetId);
                return targetId;
            },
            reconcileSelection(selectionState, visibleIds) {
                if (
                    selectionState.selectedIds.size === 0 &&
                    selectionState.cursorId === null &&
                    selectionState.anchorId === null
                ) {
                    return;
                }
                const present = new Set(visibleIds);
                for (const id of selectionState.selectedIds) {
                    if (!present.has(id)) {
                        selectionState.selectedIds.delete(id);
                    }
                }
                if (selectionState.cursorId !== null && !present.has(selectionState.cursorId)) {
                    const remainingSelected = visibleIds.find((id) =>
                        selectionState.selectedIds.has(id)
                    );
                    selectionState.cursorId = remainingSelected ?? visibleIds[0] ?? null;
                }
                if (selectionState.anchorId !== null && !present.has(selectionState.anchorId)) {
                    selectionState.anchorId = selectionState.cursorId;
                }
            },
            selectAll(selectionState, visibleIds) {
                selectionState.selectedIds.clear();
                for (const id of visibleIds) {
                    selectionState.selectedIds.add(id);
                }
                if (visibleIds.length === 0) {
                    selectionState.anchorId = null;
                    selectionState.cursorId = null;
                    return;
                }
                if (
                    selectionState.anchorId === null ||
                    !selectionState.selectedIds.has(selectionState.anchorId)
                ) {
                    selectionState.anchorId = visibleIds[0];
                }
                if (
                    selectionState.cursorId === null ||
                    !selectionState.selectedIds.has(selectionState.cursorId)
                ) {
                    selectionState.cursorId = visibleIds[visibleIds.length - 1];
                }
            },
            selectByMarqueeRect(selectionState, itemRects, marqueeRect, marqueeOptions = {}) {
                const isBooleanOption = typeof marqueeOptions === "boolean";
                const additive = isBooleanOption
                    ? marqueeOptions
                    : Boolean(marqueeOptions?.additive);
                const baseSelectedIds =
                    !isBooleanOption && marqueeOptions?.baseSelectedIds
                        ? marqueeOptions.baseSelectedIds
                        : null;
                if (!additive) {
                    selectionState.selectedIds.clear();
                } else if (
                    baseSelectedIds !== null &&
                    baseSelectedIds !== selectionState.selectedIds
                ) {
                    selectionState.selectedIds.clear();
                    for (const id of baseSelectedIds) {
                        selectionState.selectedIds.add(id);
                    }
                }
                let firstHit = null;
                let lastHit = null;
                for (const item of itemRects) {
                    if (!rectsIntersect(item.rect, marqueeRect)) {
                        continue;
                    }
                    selectionState.selectedIds.add(item.id);
                    if (firstHit === null) {
                        firstHit = item.id;
                    }
                    lastHit = item.id;
                }
                if (!additive) {
                    selectionState.anchorId = firstHit;
                    selectionState.cursorId = lastHit;
                    return;
                }
                if (lastHit !== null) {
                    selectionState.cursorId = lastHit;
                    if (selectionState.anchorId === null) {
                        selectionState.anchorId = firstHit;
                    }
                }
            },
            selectRange,
            selectSingle,
            toggleItem(selectionState, id) {
                if (selectionState.selectedIds.has(id)) {
                    selectionState.selectedIds.delete(id);
                } else {
                    selectionState.selectedIds.add(id);
                }
                selectionState.cursorId = id;
                selectionState.anchorId = id;
            },
        });

        const formatShortcutKey = (keyName) => {
            if (typeof keyName !== "string") {
                return "";
            }
            if (Object.hasOwn(KEY_DISPLAY_LABELS, keyName)) {
                return KEY_DISPLAY_LABELS[keyName];
            }
            const lower = keyName.toLowerCase();
            if (Object.hasOwn(KEY_DISPLAY_LABELS, lower)) {
                return KEY_DISPLAY_LABELS[lower];
            }
            if (keyName.length === 1 || /^f\d{1,2}$/i.test(keyName)) {
                return keyName.toUpperCase();
            }
            return keyName;
        };

        const parseCombo = (combo) => {
            const raw = String(combo ?? "");
            if (raw === " ") {
                return { alt: false, ctrl: false, displayKey: "Space", key: "space", shift: false };
            }
            const trimmed = raw.trim();
            if (trimmed.length === 0) {
                return { alt: false, ctrl: false, displayKey: "", key: "", shift: false };
            }
            if (trimmed === "+") {
                return { alt: false, ctrl: false, displayKey: "+", key: "+", shift: false };
            }
            const parts = raw.split("+");
            let key = "";
            let displayKey = "";
            let prefixParts = parts;
            if (
                parts.length >= 2 &&
                parts[parts.length - 1].trim() === "" &&
                parts[parts.length - 2].trim() === ""
            ) {
                key = "+";
                displayKey = "+";
                prefixParts = parts.slice(0, -2);
            } else if (parts[parts.length - 1] === " ") {
                key = "space";
                displayKey = "Space";
                prefixParts = parts.slice(0, -1);
            }
            let alt = false;
            let ctrl = false;
            let shift = false;
            for (const part of prefixParts) {
                const clean = part.trim();
                const lower = clean.toLowerCase();
                if (lower.length === 0) {
                    continue;
                }
                if (lower === "ctrl" || lower === "cmd" || lower === "mod") {
                    ctrl = true;
                } else if (lower === "alt") {
                    alt = true;
                } else if (lower === "shift") {
                    shift = true;
                } else if (lower === "plus") {
                    key = "+";
                    displayKey = "+";
                } else {
                    key = lower;
                    displayKey = clean;
                }
            }
            return { alt, ctrl, displayKey, key, shift };
        };

        const formatComboTokens = (spec) => {
            const tokens = [];
            if (spec.ctrl) {
                tokens.push("Ctrl");
            }
            if (spec.alt) {
                tokens.push("Alt");
            }
            if (spec.shift) {
                tokens.push("Shift");
            }
            tokens.push(formatShortcutKey(spec.displayKey));
            const interleaved = [];
            for (let index = 0; index < tokens.length; index += 1) {
                if (index > 0) {
                    interleaved.push("+");
                }
                interleaved.push(tokens[index]);
            }
            return interleaved;
        };

        const normalizeEventKey = (rawKey) => {
            if (typeof rawKey !== "string" || rawKey.length === 0) {
                return "";
            }
            if (rawKey === " ") {
                return "space";
            }
            const lower = rawKey.toLowerCase();
            return lower === "spacebar" ? "space" : lower;
        };

        const matchesShortcutSpec = (event, spec) => {
            if (spec.key.length === 0) {
                return false;
            }
            const ctrlPressed = Boolean(event.ctrlKey || event.metaKey);
            const rawKey = typeof event.key === "string" ? event.key : "";
            const ignoreLayoutShift =
                !spec.shift &&
                spec.key.length === 1 &&
                spec.key.toLowerCase() === spec.key.toUpperCase() &&
                rawKey === spec.key;
            if (
                ctrlPressed !== spec.ctrl ||
                Boolean(event.altKey) !== spec.alt ||
                (!ignoreLayoutShift && Boolean(event.shiftKey) !== spec.shift)
            ) {
                return false;
            }
            if (spec.key === "space") {
                return rawKey === " " || rawKey.toLowerCase() === "spacebar";
            }
            return rawKey.toLowerCase() === spec.key;
        };

        const buildShortcutSections = (bindings) => {
            const safeBindings = Array.isArray(bindings) ? bindings : [];
            const grouped = new Map();
            for (const binding of safeBindings) {
                if (
                    !binding ||
                    typeof binding.section !== "string" ||
                    typeof binding.description !== "string"
                ) {
                    continue;
                }
                const sectionTitle = binding.section.trim();
                const description = binding.description.trim();
                if (sectionTitle.length === 0 || description.length === 0) {
                    continue;
                }
                const spec = parseCombo(binding.combo);
                if (spec.key.length === 0) {
                    continue;
                }
                let items = grouped.get(sectionTitle);
                if (!items) {
                    items = [];
                    grouped.set(sectionTitle, items);
                }
                const item = { description, keys: formatComboTokens(spec) };
                if (typeof binding.note === "string" && binding.note.trim().length > 0) {
                    item.note = binding.note.trim();
                }
                items.push(item);
            }
            const sections = [];
            for (const [title, items] of grouped.entries()) {
                sections.push({ items, title });
            }
            return sections;
        };

        const shortcuts = Object.freeze({
            buildShortcutSections,
            createShortcutManager(managerOptions) {
                const safeOptions = managerOptions ?? { bindings: [] };
                const sourceBindings = Array.isArray(safeOptions.bindings)
                    ? [...safeOptions.bindings]
                    : [];
                const isActive =
                    typeof safeOptions.isActive === "function" ? safeOptions.isActive : () => true;
                const isSuspended =
                    typeof safeOptions.isSuspended === "function"
                        ? safeOptions.isSuspended
                        : () => false;
                const bindingsByKey = new Map();
                for (const binding of sourceBindings) {
                    if (!binding || typeof binding.action !== "function") {
                        continue;
                    }
                    const spec = parseCombo(binding.combo);
                    if (spec.key.length === 0) {
                        continue;
                    }
                    let bucket = bindingsByKey.get(spec.key);
                    if (!bucket) {
                        bucket = [];
                        bindingsByKey.set(spec.key, bucket);
                    }
                    bucket.push({
                        allowInInput: Boolean(binding.allowInInput),
                        binding,
                        spec,
                    });
                }
                const handleKeyDown = (event) => {
                    if (
                        !event ||
                        event.isComposing ||
                        event.key === "Process" ||
                        event.defaultPrevented ||
                        !isActive() ||
                        isSuspended()
                    ) {
                        return false;
                    }
                    const bucket = bindingsByKey.get(normalizeEventKey(event.key));
                    if (!bucket) {
                        return false;
                    }
                    const eventPath =
                        typeof event.composedPath === "function" ? event.composedPath() : null;
                    const resolvedTarget =
                        Array.isArray(eventPath) &&
                        eventPath.length > 0 &&
                        eventPath[0] !== null &&
                        eventPath[0] !== undefined
                            ? eventPath[0]
                            : event.target;
                    const inEditable = isEditableTarget(resolvedTarget);
                    for (const entry of bucket) {
                        if (inEditable && !entry.allowInInput) {
                            continue;
                        }
                        if (!matchesShortcutSpec(event, entry.spec)) {
                            continue;
                        }
                        if (typeof entry.binding.when === "function" && !entry.binding.when(event)) {
                            continue;
                        }
                        event.preventDefault?.();
                        event.stopPropagation?.();
                        entry.binding.action(event);
                        return true;
                    }
                    return false;
                };
                return {
                    attach(targetDoc, signal) {
                        attachListener(targetDoc, "keydown", handleKeyDown, signal);
                    },
                    getSections: () => buildShortcutSections(sourceBindings),
                    handleKeyDown,
                };
            },
            formatShortcutKey,
        });

        const normalizeDialogWidth = (rawWidth) =>
            rawWidth === "sm" || rawWidth === "lg" ? rawWidth : "md";

        const createOverlayService = (overlayOptions = {}) => {
            const safeOptions = overlayOptions ?? {};
            const doc = safeOptions.documentObject ?? documentObject;
            const win = safeOptions.globalObject ?? windowObject;
            const shellRef = Object.hasOwn(safeOptions, "shell")
                ? (safeOptions.shell ?? {})
                : (defaultShell ?? {});
            const activeModalClosers = new Set();
            let activePopoverClose = null;
            let overlayDisposed = false;
            let pendingDelegatedModalCount = 0;

            const closeActivePopover = () => {
                if (activePopoverClose !== null) {
                    const closer = activePopoverClose;
                    activePopoverClose = null;
                    closer();
                }
            };

            const closeAllModals = () => {
                for (const closer of [...activeModalClosers]) {
                    closer();
                }
                activeModalClosers.clear();
            };

            const isTopMostModal = (closer) => {
                let topMost = null;
                for (const candidate of activeModalClosers) {
                    topMost = candidate;
                }
                return topMost === closer;
            };

            const trackDelegatedModal = (invokeModal) => {
                pendingDelegatedModalCount += 1;
                let promise;
                try {
                    promise = Promise.resolve(invokeModal());
                } catch (error) {
                    pendingDelegatedModalCount = Math.max(0, pendingDelegatedModalCount - 1);
                    return Promise.reject(error);
                }
                return promise.finally(() => {
                    pendingDelegatedModalCount = Math.max(0, pendingDelegatedModalCount - 1);
                });
            };

            const openLocalModal = (dialogElement, onDismiss) => {
                closeActivePopover();
                const modalController = new AbortController();
                const backdrop = createSafeElement(doc, "div", {
                    attrs: { "aria-modal": "true", role: "dialog" },
                    className: "skit-modal-backdrop",
                });
                backdrop.appendChild(dialogElement);
                if (doc.body) {
                    doc.body.appendChild(backdrop);
                }
                let closed = false;
                const close = () => {
                    if (closed) {
                        return;
                    }
                    closed = true;
                    modalController.abort();
                    activeModalClosers.delete(close);
                    if (backdrop.parentNode) {
                        backdrop.parentNode.removeChild(backdrop);
                    }
                    onDismiss?.();
                };
                backdrop.addEventListener(
                    "mousedown",
                    (event) => {
                        if (event.target === backdrop) {
                            close();
                        }
                    },
                    { signal: modalController.signal }
                );
                doc.addEventListener(
                    "keydown",
                    (event) => {
                        if (
                            event.key !== "Escape" ||
                            activePopoverClose !== null ||
                            !isTopMostModal(close)
                        ) {
                            return;
                        }
                        event.preventDefault?.();
                        event.stopPropagation?.();
                        event.stopImmediatePropagation?.();
                        close();
                    },
                    { capture: true, signal: modalController.signal }
                );
                activeModalClosers.add(close);
                return { close, signal: modalController.signal };
            };

            const showCustomModal = (spec) => {
                if (overlayDisposed || !spec || typeof spec !== "object") {
                    return { close() {} };
                }
                closeActivePopover();
                const widthToken = normalizeDialogWidth(spec.width);
                const dialog = createSafeElement(doc, "div", {
                    className: `skit-dialog skit-dialog-${widthToken}`,
                });
                const header = createSafeElement(doc, "div", { className: "skit-dialog-header" });
                header.append(
                    createSafeElement(doc, "h3", {
                        className: "skit-dialog-title",
                        textContent: String(spec.title ?? ""),
                    }),
                    createSafeElement(doc, "span", {
                        className: "skit-dialog-hint",
                        textContent: "Escape closes",
                    })
                );
                const bodyHost = createSafeElement(doc, "div", { className: "skit-dialog-body" });
                dialog.append(header, bodyHost);
                let bodyCleanup = null;
                let closedDuringMount = false;
                const runBodyCleanup = () => {
                    closedDuringMount = true;
                    if (typeof bodyCleanup === "function") {
                        const cleanup = bodyCleanup;
                        bodyCleanup = null;
                        cleanup();
                    }
                };
                const modal = openLocalModal(dialog, runBodyCleanup);
                try {
                    if (typeof spec.body === "function") {
                        bodyCleanup = spec.body(bodyHost) ?? null;
                    } else if (typeof spec.body === "string") {
                        bodyHost.textContent = spec.body;
                    }
                } catch (error) {
                    modal.close();
                    throw error;
                }
                if (closedDuringMount && typeof bodyCleanup === "function") {
                    const cleanup = bodyCleanup;
                    bodyCleanup = null;
                    cleanup();
                }
                return { close: () => modal.close() };
            };

            const choose = (spec) => {
                if (overlayDisposed || !spec || typeof spec !== "object") {
                    return Promise.resolve(null);
                }
                return new Promise((resolve) => {
                    let settled = false;
                    const finish = (outcome) => {
                        if (settled) {
                            return;
                        }
                        settled = true;
                        resolve(outcome);
                    };
                    let defaultFocusButton = null;
                    let bodyMounted = false;
                    let pendingClose = false;
                    let closeDialog = null;
                    const handle = showCustomModal({
                        body(container) {
                            bodyMounted = true;
                            const contentAbort = new AbortController();
                            const root = createSafeElement(doc, "div", {
                                className: "skit-choice-dialog",
                            });
                            if (typeof spec.lead === "string" && spec.lead.length > 0) {
                                root.appendChild(
                                    createSafeElement(doc, "p", {
                                        className: "skit-choice-lead",
                                        textContent: spec.lead,
                                    })
                                );
                            }
                            if (typeof spec.message === "string" && spec.message.length > 0) {
                                root.appendChild(
                                    createSafeElement(doc, "p", {
                                        className: "skit-dialog-message",
                                        textContent: spec.message,
                                    })
                                );
                            }
                            let applyCheckbox = null;
                            if (
                                typeof spec.applyToAllLabel === "string" &&
                                spec.applyToAllLabel.length > 0
                            ) {
                                const labelNode = createSafeElement(doc, "label", {
                                    className: "skit-choice-apply-all",
                                });
                                applyCheckbox = createSafeElement(doc, "input", {
                                    attrs: { "data-skit-choice-apply-all": "true" },
                                    type: "checkbox",
                                });
                                labelNode.append(
                                    applyCheckbox,
                                    createSafeElement(doc, "span", {
                                        textContent: spec.applyToAllLabel,
                                    })
                                );
                                root.appendChild(labelNode);
                            }
                            const actions = createSafeElement(doc, "div", {
                                className: "skit-dialog-actions",
                            });
                            const enabledButtons = [];
                            const choices = Array.isArray(spec.choices) ? spec.choices : [];
                            for (const option of choices) {
                                if (!option || typeof option !== "object") {
                                    continue;
                                }
                                const actionId =
                                    typeof option.id === "string"
                                        ? option.id
                                        : String(option.id ?? "");
                                const labelText =
                                    typeof option.label === "string"
                                        ? option.label
                                        : String(option.label ?? actionId);
                                const variantClass =
                                    option.variant === "primary"
                                        ? "skit-btn skit-btn-solid"
                                        : option.variant === "danger"
                                          ? "skit-btn skit-btn-danger-solid"
                                          : "skit-btn";
                                const button = createSafeElement(doc, "button", {
                                    attrs: { "data-skit-choice": actionId },
                                    className: variantClass,
                                    disabled: Boolean(option.disabled),
                                    textContent: labelText,
                                    type: "button",
                                });
                                button.addEventListener(
                                    "click",
                                    () => {
                                        finish({
                                            actionId,
                                            applyToAll: Boolean(applyCheckbox?.checked),
                                        });
                                        if (closeDialog !== null) {
                                            closeDialog();
                                        } else {
                                            pendingClose = true;
                                        }
                                    },
                                    { signal: contentAbort.signal }
                                );
                                actions.appendChild(button);
                                if (!option.disabled) {
                                    enabledButtons.push(button);
                                    if (option.defaultFocus) {
                                        defaultFocusButton = button;
                                    }
                                }
                            }
                            if (defaultFocusButton === null && enabledButtons.length > 0) {
                                defaultFocusButton = enabledButtons[enabledButtons.length - 1];
                            }
                            root.appendChild(actions);
                            container.replaceChildren(root);
                            return () => {
                                contentAbort.abort();
                                finish(null);
                            };
                        },
                        title: spec.title,
                        width: normalizeDialogWidth(spec.width),
                    });
                    closeDialog = () => handle.close();
                    if (pendingClose) {
                        pendingClose = false;
                        closeDialog();
                        return;
                    }
                    if (!bodyMounted) {
                        finish(null);
                        return;
                    }
                    if (defaultFocusButton && typeof defaultFocusButton.focus === "function") {
                        defaultFocusButton.focus();
                    }
                });
            };

            const confirm = (spec) => {
                if (overlayDisposed) {
                    return Promise.resolve(false);
                }
                closeActivePopover();
                if (typeof shellRef.showConfirm === "function") {
                    return trackDelegatedModal(() => shellRef.showConfirm(spec));
                }
                return new Promise((resolve) => {
                    let settled = false;
                    const finish = (outcome) => {
                        if (settled) {
                            return;
                        }
                        settled = true;
                        resolve(outcome);
                    };
                    const dialog = createSafeElement(doc, "div", {
                        className: "skit-dialog skit-dialog-sm",
                    });
                    const actions = createSafeElement(doc, "div", {
                        className: "skit-dialog-actions",
                    });
                    const cancelButton = createSafeElement(doc, "button", {
                        attrs: { "data-skit-dialog-cancel": "true" },
                        className: "skit-btn",
                        textContent: spec?.cancelLabel ?? "Cancel",
                        type: "button",
                    });
                    const confirmButton = createSafeElement(doc, "button", {
                        attrs: { "data-skit-dialog-confirm": "true" },
                        className: spec?.confirmDanger
                            ? "skit-btn skit-btn-danger-solid"
                            : "skit-btn skit-btn-solid",
                        textContent: spec?.confirmLabel ?? "Confirm",
                        type: "button",
                    });
                    actions.append(cancelButton, confirmButton);
                    dialog.append(
                        createSafeElement(doc, "h3", {
                            className: "skit-dialog-title",
                            textContent: String(spec?.title ?? "Confirm"),
                        }),
                        createSafeElement(doc, "p", {
                            className: "skit-dialog-message",
                            textContent: typeof spec?.body === "string" ? spec.body : "",
                        }),
                        actions
                    );
                    const modal = openLocalModal(dialog, () => finish(false));
                    cancelButton.addEventListener(
                        "click",
                        () => {
                            finish(false);
                            modal.close();
                        },
                        { signal: modal.signal }
                    );
                    confirmButton.addEventListener(
                        "click",
                        () => {
                            finish(true);
                            modal.close();
                        },
                        { signal: modal.signal }
                    );
                    if (typeof confirmButton.focus === "function") {
                        confirmButton.focus();
                    }
                });
            };

            const prompt = (spec) => {
                if (overlayDisposed) {
                    return Promise.resolve(null);
                }
                closeActivePopover();
                if (typeof shellRef.showPrompt === "function") {
                    return trackDelegatedModal(() => shellRef.showPrompt(spec));
                }
                return new Promise((resolve) => {
                    let settled = false;
                    const finish = (outcome) => {
                        if (settled) {
                            return;
                        }
                        settled = true;
                        resolve(outcome);
                    };
                    const dialog = createSafeElement(doc, "div", {
                        className: "skit-dialog skit-dialog-sm",
                    });
                    const input = createSafeElement(doc, "input", {
                        attrs: {
                            "aria-label": String(spec?.label ?? spec?.title ?? "Input"),
                            "data-skit-prompt-input": "true",
                        },
                        className: "skit-input skit-prompt-input",
                        placeholder: spec?.placeholder ?? "",
                        type: "text",
                        value: spec?.defaultValue ?? "",
                    });
                    const errorNode = createSafeElement(doc, "div", {
                        className: "skit-dialog-error",
                        hidden: true,
                    });
                    const actions = createSafeElement(doc, "div", {
                        className: "skit-dialog-actions",
                    });
                    const cancelButton = createSafeElement(doc, "button", {
                        attrs: { "data-skit-dialog-cancel": "true" },
                        className: "skit-btn",
                        textContent: "Cancel",
                        type: "button",
                    });
                    const confirmButton = createSafeElement(doc, "button", {
                        attrs: { "data-skit-dialog-confirm": "true" },
                        className: "skit-btn skit-btn-solid",
                        textContent: spec?.confirmLabel ?? "Confirm",
                        type: "button",
                    });
                    actions.append(cancelButton, confirmButton);
                    dialog.append(
                        createSafeElement(doc, "h3", {
                            className: "skit-dialog-title",
                            textContent: String(spec?.title ?? "Enter value"),
                        }),
                        input,
                        errorNode,
                        actions
                    );
                    const modal = openLocalModal(dialog, () => finish(null));
                    const submit = () => {
                        const candidate = input.value.trim();
                        const errorText =
                            typeof spec?.validate === "function" ? spec.validate(candidate) : null;
                        if (typeof errorText === "string" && errorText.length > 0) {
                            input.classList.add("skit-input-invalid");
                            errorNode.textContent = errorText;
                            errorNode.hidden = false;
                            if (typeof input.focus === "function") {
                                input.focus();
                            }
                            return;
                        }
                        input.classList.remove("skit-input-invalid");
                        finish(candidate);
                        modal.close();
                    };
                    cancelButton.addEventListener(
                        "click",
                        () => {
                            finish(null);
                            modal.close();
                        },
                        { signal: modal.signal }
                    );
                    confirmButton.addEventListener("click", submit, { signal: modal.signal });
                    input.addEventListener(
                        "keydown",
                        (event) => {
                            if (event.key === "Enter") {
                                event.preventDefault?.();
                                event.stopPropagation?.();
                                submit();
                            }
                        },
                        { signal: modal.signal }
                    );
                    if (typeof input.focus === "function") {
                        input.focus();
                    }
                    const initialValue = input.value;
                    if (Boolean(spec?.selectStem) && typeof input.setSelectionRange === "function") {
                        const dotIndex = initialValue.lastIndexOf(".");
                        if (dotIndex > 0) {
                            input.setSelectionRange(0, dotIndex);
                        } else if (typeof input.select === "function") {
                            input.select();
                        }
                    } else if (typeof input.select === "function") {
                        input.select();
                    }
                });
            };

            const showPopover = (spec) => {
                if (overlayDisposed || !spec || typeof spec.mount !== "function") {
                    return { close() {} };
                }
                closeActivePopover();
                const popAbort = new AbortController();
                const ariaLabel =
                    typeof spec.ariaLabel === "string" && spec.ariaLabel.trim()
                        ? spec.ariaLabel
                        : "Popover";
                const popover = createSafeElement(doc, "div", {
                    attrs: { "aria-label": ariaLabel, role: "menu" },
                    className: composeClasses("skit-popover", spec.className),
                });
                if (doc.body) {
                    doc.body.appendChild(popover);
                }
                let mountCleanup = null;
                let closed = false;
                const close = () => {
                    if (closed) {
                        return;
                    }
                    closed = true;
                    popAbort.abort();
                    if (activePopoverClose === close) {
                        activePopoverClose = null;
                    }
                    if (typeof mountCleanup === "function") {
                        const cleanup = mountCleanup;
                        mountCleanup = null;
                        cleanup();
                    }
                    if (popover.parentNode) {
                        popover.parentNode.removeChild(popover);
                    }
                    spec.onClose?.();
                };
                activePopoverClose = close;
                try {
                    mountCleanup = spec.mount(popover, close) ?? null;
                } catch (error) {
                    close();
                    throw error;
                }
                if (closed) {
                    if (typeof mountCleanup === "function") {
                        const cleanup = mountCleanup;
                        mountCleanup = null;
                        cleanup();
                    }
                    return { close };
                }
                const anchorRect = readBoundingRect(spec.anchor) ?? {
                    bottom: 40,
                    height: 30,
                    left: 16,
                    right: 46,
                    top: 10,
                    width: 30,
                };
                const popRect = readBoundingRect(popover);
                const width = popRect && popRect.width > 0 ? popRect.width : POPOVER_ESTIMATED_WIDTH_PX;
                const height =
                    popRect && popRect.height > 0 ? popRect.height : POPOVER_ESTIMATED_HEIGHT_PX;
                const viewportWidth = Number.isFinite(win?.innerWidth) ? win.innerWidth : 1200;
                const viewportHeight = Number.isFinite(win?.innerHeight) ? win.innerHeight : 800;
                const rawLeft = spec.align === "end" ? anchorRect.right - width : anchorRect.left;
                const rawTop =
                    spec.placement === "top"
                        ? anchorRect.top - height - POPOVER_GAP_PX
                        : anchorRect.bottom + POPOVER_GAP_PX;
                popover.style.left = `${Math.round(
                    clampNumber(
                        rawLeft,
                        POPOVER_MARGIN_PX,
                        Math.max(POPOVER_MARGIN_PX, viewportWidth - width - POPOVER_MARGIN_PX)
                    )
                )}px`;
                popover.style.top = `${Math.round(
                    clampNumber(
                        rawTop,
                        POPOVER_MARGIN_PX,
                        Math.max(POPOVER_MARGIN_PX, viewportHeight - height - POPOVER_MARGIN_PX)
                    )
                )}px`;
                doc.addEventListener(
                    "mousedown",
                    (event) => {
                        if (
                            !popover.contains(event.target) &&
                            (!spec.anchor || !spec.anchor.contains?.(event.target))
                        ) {
                            close();
                        }
                    },
                    { capture: true, signal: popAbort.signal }
                );
                doc.addEventListener(
                    "keydown",
                    (event) => {
                        if (event.key === "Escape") {
                            event.preventDefault?.();
                            event.stopPropagation?.();
                            close();
                        }
                    },
                    { capture: true, signal: popAbort.signal }
                );
                return { close };
            };

            const showShortcutsModal = (title, sections) =>
                showCustomModal({
                    body(container) {
                        const fragment = doc.createDocumentFragment();
                        const safeSections = Array.isArray(sections) ? sections : [];
                        for (const section of safeSections) {
                            if (!section || typeof section !== "object") {
                                continue;
                            }
                            const block = createSafeElement(doc, "section", {
                                className: "skit-shortcuts-section",
                            });
                            block.appendChild(
                                createSafeElement(doc, "h4", {
                                    className: "skit-shortcuts-heading",
                                    textContent: String(section.title ?? ""),
                                })
                            );
                            const items = Array.isArray(section.items) ? section.items : [];
                            for (const item of items) {
                                if (!item || typeof item !== "object") {
                                    continue;
                                }
                                const row = createSafeElement(doc, "div", {
                                    className: "skit-shortcuts-row",
                                });
                                const keyGroup = createSafeElement(doc, "span", {
                                    className: "skit-shortcuts-keys",
                                });
                                const keys = Array.isArray(item.keys) ? item.keys : [];
                                for (const token of keys) {
                                    if (typeof token !== "string" || token.length === 0) {
                                        continue;
                                    }
                                    if (token === "/" || token === "+") {
                                        keyGroup.appendChild(
                                            createSafeElement(doc, "span", {
                                                className: "skit-shortcuts-sep",
                                                textContent: token,
                                            })
                                        );
                                    } else {
                                        keyGroup.appendChild(createKbdBadge(doc, token));
                                    }
                                }
                                if (typeof item.note === "string" && item.note.length > 0) {
                                    keyGroup.appendChild(
                                        createSafeElement(doc, "span", {
                                            className: "skit-shortcuts-note",
                                            textContent: item.note,
                                        })
                                    );
                                }
                                row.append(
                                    createSafeElement(doc, "span", {
                                        className: "skit-shortcuts-desc",
                                        textContent: String(item.description ?? ""),
                                    }),
                                    keyGroup
                                );
                                block.appendChild(row);
                            }
                            fragment.appendChild(block);
                        }
                        container.appendChild(fragment);
                    },
                    title,
                    width: "lg",
                });

            const serviceHandle = {
                choose,
                closeAll() {
                    closeActivePopover();
                    closeAllModals();
                },
                closePopover: closeActivePopover,
                confirm,
                dispose() {
                    overlayDisposed = true;
                    activeLocalOverlayServices.delete(serviceHandle);
                    closeActivePopover();
                    closeAllModals();
                },
                isModalOpen: () =>
                    !overlayDisposed &&
                    (activeModalClosers.size > 0 || pendingDelegatedModalCount > 0),
                isPopoverOpen: () => !overlayDisposed && activePopoverClose !== null,
                prompt,
                showCustomModal,
                showPopover,
                showShortcutsModal,
            };
            activeLocalOverlayServices.add(serviceHandle);
            return serviceHandle;
        };

        const overlays = Object.freeze({
            createOverlayService,
        });

        const createPointerDragController = (dragConfig) => {
            const doc = dragConfig?.documentObject ?? documentObject;
            const win = dragConfig?.globalObject ?? windowObject;
            const enableCopyMode = Boolean(dragConfig?.enableCopyMode);
            const showModeBadge =
                typeof dragConfig?.showModeBadge === "boolean"
                    ? dragConfig.showModeBadge
                    : enableCopyMode;
            const copyModeLabel =
                typeof dragConfig?.modeLabels?.copy === "string" &&
                dragConfig.modeLabels.copy.length > 0
                    ? dragConfig.modeLabels.copy
                    : "Copy";
            const moveModeLabel =
                typeof dragConfig?.modeLabels?.move === "string" &&
                dragConfig.modeLabels.move.length > 0
                    ? dragConfig.modeLabels.move
                    : "Move";
            const nowFn = typeof dragConfig?.now === "function" ? dragConfig.now : () => Date.now();
            const resolveDropTarget =
                typeof dragConfig?.resolveDropTarget === "function"
                    ? dragConfig.resolveDropTarget
                    : () => null;
            const onDrop = typeof dragConfig?.onDrop === "function" ? dragConfig.onDrop : () => {};
            const onDragStateChange =
                typeof dragConfig?.onDragStateChange === "function"
                    ? dragConfig.onDragStateChange
                    : null;

            let session = null;
            let controllerDisposed = false;
            let suppressClickUntil = 0;

            const clearSuppressedClick = () => {
                suppressClickUntil = 0;
                doc?.removeEventListener?.("click", handleSuppressedClick, true);
            };
            const handleSuppressedClick = (event) => {
                const suppress = nowFn() <= suppressClickUntil;
                clearSuppressedClick();
                if (suppress) {
                    event.preventDefault?.();
                    event.stopPropagation?.();
                }
            };
            const armClickSuppression = () => {
                if (controllerDisposed) {
                    return;
                }
                clearSuppressedClick();
                suppressClickUntil = nowFn() + 250;
                doc?.addEventListener?.("click", handleSuppressedClick, true);
            };

            const positionGhost = (ghost, pointerX, pointerY) => {
                if (ghost?.style) {
                    ghost.style.transform = `translate3d(${Math.round(pointerX + 14)}px, ${Math.round(pointerY + 12)}px, 0)`;
                }
            };

            const teardownSession = () => {
                doc?.removeEventListener?.("pointermove", handlePointerMove);
                doc?.removeEventListener?.("pointerup", handlePointerUp);
                doc?.removeEventListener?.("pointercancel", handlePointerCancel);
                doc?.removeEventListener?.("keydown", handleKeyDown);
                win?.removeEventListener?.("blur", handleCancel);
                if (!session) {
                    return false;
                }
                const wasActive = session.active;
                if (session.highlightedElement) {
                    session.highlightedElement.classList?.remove?.("skit-drop-target");
                }
                if (session.ghostElement) {
                    session.ghostElement.remove?.();
                }
                session.sourceElement?.classList?.remove?.("skit-dragging-source");
                doc?.body?.classList?.remove?.("skit-is-dragging");
                try {
                    if (
                        session.pointerId !== null &&
                        typeof session.captureTarget?.releasePointerCapture === "function"
                    ) {
                        session.captureTarget.releasePointerCapture(session.pointerId);
                    }
                } catch {
                    // Ignore pointer capture release errors in synthetic environments.
                }
                session = null;
                if (wasActive && onDragStateChange) {
                    onDragStateChange(false);
                }
                return wasActive;
            };

            const syncSessionTarget = (pointerX, pointerY) => {
                if (!session) {
                    return;
                }
                positionGhost(session.ghostElement, pointerX, pointerY);
                const resolved = resolveDropTarget(pointerX, pointerY, {
                    items: [...session.items],
                    mode: session.mode,
                    sourceZone: session.sourceZone,
                });
                if (!session) {
                    return;
                }
                const nextEl = resolved?.element ?? null;
                if (session.highlightedElement !== nextEl) {
                    session.highlightedElement?.classList?.remove?.("skit-drop-target");
                    if (nextEl) {
                        nextEl.classList?.add?.("skit-drop-target");
                    }
                    session.highlightedElement = nextEl;
                }
                session.resolvedTarget = resolved ?? null;
                if (session.ghostModeBadge && showModeBadge) {
                    const nextModeText = session.mode === "copy" ? copyModeLabel : moveModeLabel;
                    session.ghostModeBadge.textContent = nextModeText;
                    session.ghostModeBadge.hidden = nextModeText.length === 0;
                    session.ghostElement?.classList?.toggle?.(
                        "skit-drag-ghost-copy",
                        session.mode === "copy"
                    );
                }
            };

            const matchesPointer = (event) =>
                session !== null &&
                (session.pointerId === null ||
                    !Number.isFinite(event?.pointerId) ||
                    event.pointerId === session.pointerId);

            const handlePointerMove = (event) => {
                if (!matchesPointer(event)) {
                    return;
                }
                const pointerX = Number.isFinite(event?.clientX) ? event.clientX : null;
                const pointerY = Number.isFinite(event?.clientY) ? event.clientY : null;
                if (pointerX === null || pointerY === null) {
                    return;
                }
                session.mode = enableCopyMode && event.ctrlKey ? "copy" : "move";
                if (!session.active) {
                    const dist = Math.hypot(
                        pointerX - session.startPointerX,
                        pointerY - session.startPointerY
                    );
                    if (dist < 6) {
                        return;
                    }
                    session.active = true;
                    try {
                        if (
                            session.pointerId !== null &&
                            typeof session.captureTarget?.setPointerCapture === "function"
                        ) {
                            session.captureTarget.setPointerCapture(session.pointerId);
                        }
                    } catch {
                        // Ignore pointer capture restrictions.
                    }
                    session.sourceElement?.classList?.add?.("skit-dragging-source");
                    doc?.body?.classList?.add?.("skit-is-dragging");
                    const ghost = createSafeElement(doc, "div", { className: "skit-drag-ghost" });
                    ghost.style.left = "0px";
                    ghost.style.top = "0px";
                    ghost.appendChild(
                        createSafeElement(doc, "span", {
                            className: "skit-drag-ghost-label",
                            textContent: session.label,
                        })
                    );
                    const badge = createSafeElement(doc, "span", {
                        className: "skit-drag-ghost-mode",
                        textContent: showModeBadge
                            ? session.mode === "copy"
                                ? copyModeLabel
                                : moveModeLabel
                            : "",
                    });
                    badge.hidden = !showModeBadge;
                    ghost.appendChild(badge);
                    doc?.body?.appendChild?.(ghost);
                    session.ghostElement = ghost;
                    session.ghostModeBadge = badge;
                    onDragStateChange?.(true);
                    if (!session) {
                        return;
                    }
                }
                syncSessionTarget(pointerX, pointerY);
            };

            const handlePointerUp = (event) => {
                if (!matchesPointer(event)) {
                    return;
                }
                if (
                    session.active &&
                    Number.isFinite(event?.clientX) &&
                    Number.isFinite(event?.clientY)
                ) {
                    session.mode = enableCopyMode && event.ctrlKey ? "copy" : "move";
                    syncSessionTarget(event.clientX, event.clientY);
                }
                const payload = session
                    ? {
                          items: [...session.items],
                          mode: session.mode,
                          sourceZone: session.sourceZone,
                          target: session.resolvedTarget ? session.resolvedTarget.target : null,
                      }
                    : null;
                const wasActive = teardownSession();
                if (wasActive) {
                    armClickSuppression();
                    if (payload !== null && payload.target !== null) {
                        onDrop(payload);
                    }
                }
            };

            const handleCancel = () => {
                const wasActive = teardownSession();
                if (wasActive) {
                    armClickSuppression();
                }
            };
            const handlePointerCancel = (event) => {
                if (matchesPointer(event)) {
                    handleCancel();
                }
            };
            const handleKeyDown = (event) => {
                if (event?.key === "Escape") {
                    event.preventDefault?.();
                    handleCancel();
                }
            };

            return {
                cancel: () => {
                    teardownSession();
                },
                dispose: () => {
                    controllerDisposed = true;
                    clearSuppressedClick();
                    teardownSession();
                },
                isDragging: () => Boolean(session && session.active),
                startDrag(event, startOptions) {
                    if (controllerDisposed || event?.button !== 0) {
                        return false;
                    }
                    const startX = Number.isFinite(event?.clientX) ? event.clientX : null;
                    const startY = Number.isFinite(event?.clientY) ? event.clientY : null;
                    if (
                        startX === null ||
                        startY === null ||
                        !Array.isArray(startOptions?.items) ||
                        startOptions.items.length === 0
                    ) {
                        return false;
                    }
                    teardownSession();
                    session = {
                        active: false,
                        captureTarget: event?.currentTarget ?? event?.target ?? null,
                        ghostElement: null,
                        ghostModeBadge: null,
                        highlightedElement: null,
                        items: [...startOptions.items],
                        label:
                            typeof startOptions.label === "string" && startOptions.label.length > 0
                                ? startOptions.label
                                : startOptions.items.length === 1
                                  ? "1 item"
                                  : `${startOptions.items.length} items`,
                        mode: enableCopyMode && event.ctrlKey ? "copy" : "move",
                        pointerId: Number.isFinite(event?.pointerId) ? event.pointerId : null,
                        resolvedTarget: null,
                        sourceElement: startOptions.sourceElement ?? null,
                        sourceZone:
                            typeof startOptions.sourceZone === "string"
                                ? startOptions.sourceZone
                                : null,
                        startPointerX: startX,
                        startPointerY: startY,
                    };
                    doc?.addEventListener?.("pointermove", handlePointerMove);
                    doc?.addEventListener?.("pointerup", handlePointerUp);
                    doc?.addEventListener?.("pointercancel", handlePointerCancel);
                    doc?.addEventListener?.("keydown", handleKeyDown);
                    win?.addEventListener?.("blur", handleCancel);
                    return true;
                },
            };
        };

        const pointerDrag = Object.freeze({
            createPointerDragController,
        });

        return Object.freeze({
            components,
            dom,
            overlays,
            pointerDrag,
            selection,
            shortcuts,
            theme,
            version: "1.0.0",
        });
    };

    const buildInIframeWindowController = (rootElement, initialDrawerState = null) => {
        const DRAWER_MIN_WIDTH = 180;
        const DRAWER_MAX_WIDTH = 420;
        const DRAWER_MIN_HEIGHT = 100;
        const DRAWER_MAX_HEIGHT = 340;
        const clampRange = (value, min, max, fallback) => {
            if (typeof value !== "number" || !Number.isFinite(value)) {
                return fallback;
            }
            return Math.min(max, Math.max(min, Math.round(value)));
        };

        const body = documentObject.createElement("div");
        body.className = "tile-sandbox-window-body";
        body.dataset.drawerMode = activeWidthPx < 520 ? "overlay" : "docked";

        const makeDrawer = (side) => {
            const root = documentObject.createElement("aside");
            root.className = `tile-sandbox-drawer tile-sandbox-drawer-${side}`;
            root.hidden = true;
            const tabs = documentObject.createElement("div");
            tabs.className = "tile-sandbox-drawer-tabs";
            tabs.setAttribute("role", "tablist");
            const content = documentObject.createElement("div");
            content.className = "tile-sandbox-drawer-body";
            root.append(tabs, content);
            return { body: content, root, tabs };
        };

        const makeResizeHandle = (side) => {
            const handle = documentObject.createElement("div");
            handle.className = `tile-sandbox-drawer-resize tile-sandbox-drawer-resize-${side}`;
            handle.dataset.drawerResizeSide = side;
            handle.hidden = true;
            return handle;
        };

        const leftDrawer = makeDrawer("left");
        const leftResize = makeResizeHandle("left");
        const center = documentObject.createElement("div");
        center.className = "tile-sandbox-center";
        const surface = documentObject.createElement("div");
        surface.className = "tile-sandbox-surface";
        const bottomResize = makeResizeHandle("bottom");
        const bottomDrawer = makeDrawer("bottom");
        center.append(surface, bottomResize, bottomDrawer.root);
        const rightResize = makeResizeHandle("right");
        const rightDrawer = makeDrawer("right");
        const scrim = documentObject.createElement("div");
        scrim.className = "tile-sandbox-scrim";
        scrim.hidden = true;

        body.append(leftDrawer.root, leftResize, center, rightResize, rightDrawer.root, scrim);
        rootElement.replaceChildren(body);

        const drawerViews = { bottom: [], left: [], right: [] };
        const mountedPanesBySide = { bottom: new Map(), left: new Map(), right: new Map() };
        const beforeCloseGuards = new Set();
        const externalFileDropHandlers = new Set();
        const captureCloseStateHandlers = new Set();
        const headerActionHandlers = new Map();
        const initial =
            initialDrawerState && typeof initialDrawerState === "object" ? initialDrawerState : {};
        const drawerState = {
            activeBottomViewId:
                typeof initial.activeBottomViewId === "string" ? initial.activeBottomViewId : null,
            activeLeftViewId:
                typeof initial.activeLeftViewId === "string" ? initial.activeLeftViewId : null,
            activeRightViewId:
                typeof initial.activeRightViewId === "string" ? initial.activeRightViewId : null,
            bottomHeightPx: clampRange(
                initial.bottomHeightPx,
                DRAWER_MIN_HEIGHT,
                DRAWER_MAX_HEIGHT,
                156
            ),
            bottomOpen: Boolean(initial.bottomOpen),
            leftOpen: Boolean(initial.leftOpen),
            leftWidthPx: clampRange(initial.leftWidthPx, DRAWER_MIN_WIDTH, DRAWER_MAX_WIDTH, 224),
            rightOpen: Boolean(initial.rightOpen),
            rightWidthPx: clampRange(initial.rightWidthPx, DRAWER_MIN_WIDTH, DRAWER_MAX_WIDTH, 232),
        };
        const drawersBySide = { bottom: bottomDrawer, left: leftDrawer, right: rightDrawer };
        const explicitActiveSide = {
            bottom: drawerState.activeBottomViewId !== null,
            left: drawerState.activeLeftViewId !== null,
            right: drawerState.activeRightViewId !== null,
        };
        const lastTabSignatures = { bottom: "", left: "", right: "" };
        const activeRenderedViewIds = { bottom: null, left: null, right: null };
        let lastSyncedSignature = "";
        let activeResizeCleanups = [];
        const isValidSide = (side) =>
            typeof side === "string" && Object.hasOwn(drawersBySide, side);

        const applyDrawerDimensionVars = () => {
            body.style?.setProperty?.("--tile-sandbox-left-width", `${drawerState.leftWidthPx}px`);
            body.style?.setProperty?.("--tile-sandbox-right-width", `${drawerState.rightWidthPx}px`);
            body.style?.setProperty?.(
                "--tile-sandbox-bottom-height",
                `${drawerState.bottomHeightPx}px`
            );
        };
        applyDrawerDimensionVars();

        const computeOverlayMode = (leftOpen, rightOpen) =>
            activeWidthPx < 520 || (leftOpen && rightOpen && activeWidthPx < 760);

        const syncToHost = () => {
            const availability = {
                bottom: drawerViews.bottom.length > 0,
                left: drawerViews.left.length > 0,
                right: drawerViews.right.length > 0,
            };
            const stateSnapshot = {
                activeBottomViewId: drawerState.activeBottomViewId,
                activeLeftViewId: drawerState.activeLeftViewId,
                activeRightViewId: drawerState.activeRightViewId,
                bottomHeightPx: drawerState.bottomHeightPx,
                bottomOpen: availability.bottom && drawerState.bottomOpen,
                leftOpen: availability.left && drawerState.leftOpen,
                leftWidthPx: drawerState.leftWidthPx,
                rightOpen: availability.right && drawerState.rightOpen,
                rightWidthPx: drawerState.rightWidthPx,
            };
            const drawerMode = body.dataset.drawerMode === "overlay" ? "overlay" : "docked";
            const signature = JSON.stringify({ availability, drawerMode, stateSnapshot });
            if (signature === lastSyncedSignature) {
                return;
            }
            lastSyncedSignature = signature;
            void sendRpcRequest("windowShell.syncDrawers", {
                availability,
                drawerMode,
                state: stateSnapshot,
            }).catch(() => {});
        };

        const disposeDrawerView = (side, viewId) => {
            const paneMap = mountedPanesBySide[side];
            const entry = paneMap?.get(viewId);
            if (!entry) {
                return;
            }
            paneMap.delete(viewId);
            if (typeof entry.cleanup === "function") {
                try {
                    entry.cleanup();
                } catch {
                    // Isolate drawer cleanup errors.
                }
            }
            entry.container?.remove?.();
            if (activeRenderedViewIds[side] === viewId) {
                activeRenderedViewIds[side] = null;
            }
        };

        const disposeAllDrawersForSide = (side) => {
            if (!isValidSide(side)) {
                return;
            }
            const paneMap = mountedPanesBySide[side];
            for (const viewId of [...paneMap.keys()]) {
                disposeDrawerView(side, viewId);
            }
            drawersBySide[side].body.replaceChildren();
        };

        const renderSide = (side, isOpen) => {
            if (!isValidSide(side)) {
                return;
            }
            const list = drawerViews[side];
            const dom = drawersBySide[side];
            const paneMap = mountedPanesBySide[side];
            const activeKey =
                side === "left"
                    ? "activeLeftViewId"
                    : side === "right"
                      ? "activeRightViewId"
                      : "activeBottomViewId";
            let activeId = drawerState[activeKey];
            const hasActiveMatch = list.some((view) => view.id === activeId);
            if (!hasActiveMatch || !explicitActiveSide[side]) {
                const defaultView = list.find((view) => view.default) ?? list[0] ?? null;
                activeId = defaultView?.id ?? null;
                drawerState[activeKey] = activeId;
            }
            const tabSignature =
                list.length <= 1
                    ? "single"
                    : `${activeId ?? ""}|${list.map((view) => `${view.id}:${view.icon}:${view.title}`).join("\u001f")}`;
            if (lastTabSignatures[side] !== tabSignature) {
                lastTabSignatures[side] = tabSignature;
                dom.tabs.hidden = list.length <= 1;
                if (list.length > 1) {
                    const frag = documentObject.createDocumentFragment();
                    for (const view of list) {
                        const btn = documentObject.createElement("button");
                        btn.type = "button";
                        btn.className = "tile-sandbox-drawer-tab";
                        btn.setAttribute("role", "tab");
                        btn.setAttribute("aria-selected", String(view.id === activeId));
                        btn.setAttribute("data-drawer-view-id", view.id);
                        if (typeof view.icon === "string" && view.icon.length > 0) {
                            const iconDot = documentObject.createElement("span");
                            iconDot.className = "tile-sandbox-drawer-tab-icon";
                            iconDot.setAttribute("data-icon", view.icon);
                            iconDot.setAttribute("aria-hidden", "true");
                            btn.appendChild(iconDot);
                        }
                        const labelEl = documentObject.createElement("span");
                        labelEl.textContent = view.title;
                        btn.appendChild(labelEl);
                        btn.addEventListener("click", () => {
                            explicitActiveSide[side] = true;
                            drawerState[activeKey] = view.id;
                            syncDrawersLayout();
                        });
                        frag.appendChild(btn);
                    }
                    dom.tabs.replaceChildren(frag);
                } else {
                    dom.tabs.replaceChildren();
                }
            }
            if (!isOpen || activeId === null) {
                activeRenderedViewIds[side] = null;
                for (const entry of paneMap.values()) {
                    entry.container.hidden = true;
                }
                return;
            }
            const spec = list.find((view) => view.id === activeId);
            if (!spec) {
                return;
            }
            const alreadyActive = activeRenderedViewIds[side] === activeId;
            activeRenderedViewIds[side] = activeId;
            for (const [entryId, entry] of paneMap.entries()) {
                entry.container.hidden = entryId !== activeId;
            }
            if (!paneMap.has(activeId)) {
                const pane = documentObject.createElement("div");
                pane.className = "tile-sandbox-drawer-pane";
                pane.setAttribute("data-drawer-view-id", activeId);
                dom.body.appendChild(pane);
                const cleanup = spec.mount(pane, { signal: lifecycleController.signal });
                paneMap.set(activeId, {
                    cleanup:
                        typeof cleanup === "function"
                            ? cleanup
                            : cleanup && typeof cleanup.dispose === "function"
                              ? () => cleanup.dispose()
                              : null,
                    container: pane,
                });
            }
            if (!alreadyActive && typeof spec.onActivate === "function") {
                try {
                    spec.onActivate();
                } catch (error) {
                    reportPluginError(error, false);
                }
            }
        };

        const syncDrawersLayout = () => {
            const leftOpen = drawerViews.left.length > 0 && drawerState.leftOpen;
            const rightOpen = drawerViews.right.length > 0 && drawerState.rightOpen;
            const bottomOpen = drawerViews.bottom.length > 0 && drawerState.bottomOpen;
            const overlay = computeOverlayMode(leftOpen, rightOpen);
            body.dataset.drawerMode = overlay ? "overlay" : "docked";
            applyDrawerDimensionVars();
            leftDrawer.root.hidden = !leftOpen;
            rightDrawer.root.hidden = !rightOpen;
            bottomDrawer.root.hidden = !bottomOpen;
            leftResize.hidden = !leftOpen || overlay;
            rightResize.hidden = !rightOpen || overlay;
            bottomResize.hidden = !bottomOpen;
            scrim.hidden = !(overlay && (leftOpen || rightOpen));
            renderSide("left", leftOpen);
            renderSide("right", rightOpen);
            renderSide("bottom", bottomOpen);
            syncToHost();
        };

        const bindDrawerResize = (handleElement, side) => {
            const onPointerDown = (startEvent) => {
                if (startEvent?.button !== 0) {
                    return;
                }
                startEvent.preventDefault?.();
                const startX = Number(startEvent.clientX) || 0;
                const startY = Number(startEvent.clientY) || 0;
                const startSize =
                    side === "left"
                        ? drawerState.leftWidthPx
                        : side === "right"
                          ? drawerState.rightWidthPx
                          : drawerState.bottomHeightPx;
                const onMove = (moveEvent) => {
                    const deltaX = (Number(moveEvent.clientX) || 0) - startX;
                    const deltaY = (Number(moveEvent.clientY) || 0) - startY;
                    if (side === "left") {
                        drawerState.leftWidthPx = clampRange(
                            startSize + deltaX,
                            DRAWER_MIN_WIDTH,
                            DRAWER_MAX_WIDTH,
                            224
                        );
                    } else if (side === "right") {
                        drawerState.rightWidthPx = clampRange(
                            startSize - deltaX,
                            DRAWER_MIN_WIDTH,
                            DRAWER_MAX_WIDTH,
                            232
                        );
                    } else {
                        drawerState.bottomHeightPx = clampRange(
                            startSize - deltaY,
                            DRAWER_MIN_HEIGHT,
                            DRAWER_MAX_HEIGHT,
                            156
                        );
                    }
                    applyDrawerDimensionVars();
                };
                const onEnd = () => {
                    documentObject?.removeEventListener?.("pointermove", onMove);
                    documentObject?.removeEventListener?.("pointerup", onEnd);
                    documentObject?.removeEventListener?.("pointercancel", onEnd);
                    syncToHost();
                };
                documentObject?.addEventListener?.("pointermove", onMove);
                documentObject?.addEventListener?.("pointerup", onEnd);
                documentObject?.addEventListener?.("pointercancel", onEnd);
                activeResizeCleanups.push(onEnd);
            };
            handleElement.addEventListener("pointerdown", onPointerDown);
            activeResizeCleanups.push(() =>
                handleElement.removeEventListener("pointerdown", onPointerDown)
            );
        };
        bindDrawerResize(leftResize, "left");
        bindDrawerResize(rightResize, "right");
        bindDrawerResize(bottomResize, "bottom");

        const toggleSide = (side, explicitOpen = null) => {
            if (!isValidSide(side) || drawerViews[side].length === 0) {
                return;
            }
            const openKey =
                side === "left" ? "leftOpen" : side === "right" ? "rightOpen" : "bottomOpen";
            const nextOpen =
                explicitOpen === null ? !drawerState[openKey] : Boolean(explicitOpen);
            const nextLeft =
                side === "left" ? nextOpen : drawerViews.left.length > 0 && drawerState.leftOpen;
            const nextRight =
                side === "right" ? nextOpen : drawerViews.right.length > 0 && drawerState.rightOpen;
            const postToggleOverlay = computeOverlayMode(nextLeft, nextRight);
            drawerState[openKey] = nextOpen;
            if (nextOpen && postToggleOverlay) {
                if (side === "left") {
                    drawerState.rightOpen = false;
                } else if (side === "right") {
                    drawerState.leftOpen = false;
                }
            }
            syncDrawersLayout();
        };

        scrim.addEventListener("click", () => {
            drawerState.leftOpen = false;
            drawerState.rightOpen = false;
            syncDrawersLayout();
        });

        const notifyBeforeCloseGuardState = () => {
            void sendRpcRequest("windowShell.setBeforeCloseGuardActive", {
                active: beforeCloseGuards.size > 0,
            }).catch(() => {});
        };

        const windowShellApi = Object.freeze({
            activateDrawerView(side, viewId) {
                if (!isValidSide(side)) {
                    return;
                }
                const activeKey =
                    side === "left"
                        ? "activeLeftViewId"
                        : side === "right"
                          ? "activeRightViewId"
                          : "activeBottomViewId";
                explicitActiveSide[side] = true;
                drawerState[activeKey] = viewId;
                syncDrawersLayout();
            },
            close: () => sendRpcRequest("windowShell.close", {}),
            focus: () => sendRpcRequest("windowShell.focus", {}),
            getMetrics: () => ({
                drawerMode: body.dataset.drawerMode === "overlay" ? "overlay" : "docked",
                height: activeHeightPx,
                sizeClass:
                    activeWidthPx >= 760 ? "wide" : activeWidthPx >= 520 ? "medium" : "compact",
                width: activeWidthPx,
            }),
            onBeforeClose(guard) {
                if (typeof guard !== "function") {
                    return () => {};
                }
                const wasEmpty = beforeCloseGuards.size === 0;
                beforeCloseGuards.add(guard);
                if (wasEmpty) {
                    notifyBeforeCloseGuardState();
                }
                return () => {
                    const removed = beforeCloseGuards.delete(guard);
                    if (removed && beforeCloseGuards.size === 0) {
                        notifyBeforeCloseGuardState();
                    }
                };
            },
            onCaptureCloseState(handler) {
                if (typeof handler !== "function") {
                    return () => {};
                }
                captureCloseStateHandlers.add(handler);
                return () => {
                    captureCloseStateHandlers.delete(handler);
                };
            },
            onExternalFileDrop(handler) {
                if (typeof handler !== "function") {
                    return () => {};
                }
                externalFileDropHandlers.add(handler);
                return () => {
                    externalFileDropHandlers.delete(handler);
                };
            },
            registerDrawerView(side, spec) {
                if (
                    !isValidSide(side) ||
                    !spec ||
                    typeof spec.id !== "string" ||
                    typeof spec.mount !== "function"
                ) {
                    return () => {};
                }
                const list = drawerViews[side];
                if (list.length >= 12 || list.some((entry) => entry.id === spec.id)) {
                    return () => {};
                }
                list.push({
                    default: Boolean(spec.default),
                    icon: spec.icon ?? "folder",
                    id: spec.id,
                    mount: spec.mount,
                    onActivate: typeof spec.onActivate === "function" ? spec.onActivate : null,
                    order: Number.isFinite(spec.order) ? spec.order : 100,
                    title: spec.title ?? spec.id,
                });
                list.sort(
                    (leftView, rightView) =>
                        leftView.order - rightView.order || leftView.id.localeCompare(rightView.id)
                );
                syncDrawersLayout();
                return () => {
                    const index = list.findIndex((entry) => entry.id === spec.id);
                    if (index >= 0) {
                        list.splice(index, 1);
                        disposeDrawerView(side, spec.id);
                        syncDrawersLayout();
                    }
                };
            },
            setDirty: (dirty) => sendRpcRequest("windowShell.setDirty", { dirty: Boolean(dirty) }),
            setDrawerOpen: (side, open) => toggleSide(side, Boolean(open)),
            setHeaderActions(actions) {
                headerActionHandlers.clear();
                const descriptors = [];
                if (Array.isArray(actions)) {
                    for (const item of actions) {
                        if (!item || typeof item !== "object" || typeof item.id !== "string") {
                            continue;
                        }
                        const id = item.id.trim();
                        if (id.length === 0) {
                            continue;
                        }
                        if (typeof item.onClick === "function") {
                            headerActionHandlers.set(id, item.onClick);
                        }
                        const descriptor = { id };
                        if (typeof item.icon === "string" && item.icon.length > 0) {
                            descriptor.icon = item.icon;
                        }
                        if (typeof item.label === "string" && item.label.length > 0) {
                            descriptor.label = item.label;
                        }
                        if (typeof item.title === "string" && item.title.length > 0) {
                            descriptor.title = item.title;
                        }
                        if (typeof item.pressed === "boolean") {
                            descriptor.pressed = item.pressed;
                        }
                        descriptors.push(descriptor);
                    }
                }
                return sendRpcRequest("windowShell.setHeaderActions", { actions: descriptors });
            },
            setHeaderBadge: (text, tone = "info") =>
                sendRpcRequest("windowShell.setHeaderBadge", { text, tone }),
            setIcon: (icon) => sendRpcRequest("windowShell.setIcon", { icon: String(icon ?? "") }),
            setSubtitle: (subtitle) =>
                sendRpcRequest("windowShell.setSubtitle", {
                    subtitle: typeof subtitle === "string" ? subtitle : null,
                }),
            setTitle: (title) => sendRpcRequest("windowShell.setTitle", { title: String(title ?? "") }),
        });

        mountedCleanups.push(() => {
            for (const cleanupResize of [...activeResizeCleanups]) {
                try {
                    cleanupResize();
                } catch {
                    // Ignore resize teardown errors.
                }
            }
            activeResizeCleanups = [];
            beforeCloseGuards.clear();
            externalFileDropHandlers.clear();
            captureCloseStateHandlers.clear();
            headerActionHandlers.clear();
            disposeAllDrawersForSide("left");
            disposeAllDrawersForSide("right");
            disposeAllDrawersForSide("bottom");
        });

        return {
            async checkBeforeClose() {
                for (const guard of [...beforeCloseGuards]) {
                    try {
                        const allowed = await guard();
                        if (allowed === false) {
                            return false;
                        }
                    } catch (error) {
                        reportPluginError(error, false);
                        return false;
                    }
                }
                return true;
            },
            deliverExternalFileDrop(payload) {
                for (const handler of [...externalFileDropHandlers]) {
                    try {
                        handler(payload);
                    } catch (error) {
                        reportPluginError(error, false);
                    }
                }
            },
            handleDrawerCommand(command) {
                if (!command || typeof command !== "object") {
                    return;
                }
                if (command.type === "toggle") {
                    toggleSide(command.side);
                } else if (command.type === "set-open") {
                    toggleSide(command.side, Boolean(command.open));
                } else if (command.type === "activate-view" && typeof command.viewId === "string") {
                    windowShellApi.activateDrawerView(command.side, command.viewId);
                }
            },
            onResize() {
                syncDrawersLayout();
            },
            surface,
            triggerHeaderAction(actionId) {
                const handler = headerActionHandlers.get(actionId);
                if (typeof handler === "function") {
                    try {
                        handler();
                    } catch (error) {
                        reportPluginError(error, false);
                    }
                }
            },
            windowShellApi,
        };
    };

    const createSandboxContext = (initPayload) => {
        const pluginMeta = Object.freeze({ ...(initPayload.plugin ?? {}) });
        const pluginId = String(pluginMeta.id ?? "");
        const rootElement = documentObject?.getElementById?.("plugin-root") ?? documentObject?.body;
        const onLocal = (topic, handler) => {
            if (typeof topic !== "string" || typeof handler !== "function") {
                return () => {};
            }
            if (!eventListeners.has(topic)) {
                eventListeners.set(topic, new Set());
            }
            const bucket = eventListeners.get(topic);
            bucket.add(handler);
            return () => bucket.delete(handler);
        };
        const runSurfaceMount = (mountFunction, mountArg) => {
            if (disposed || typeof mountFunction !== "function") {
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
            if (activeSurface !== surfaceKind) {
                return false;
            }
            if (activeSlotId === null || candidateId === undefined) {
                return true;
            }
            return (
                candidateId === activeSlotId ||
                candidateId === `${pluginId}:${activeSlotId}` ||
                `${pluginId}:${candidateId}` === activeSlotId
            );
        };

        const bridge = Object.freeze({
            on: onLocal,
            protocol: PROTOCOL,
            request: sendRpcRequest,
        });
        const config = Object.freeze({
            get: (scope, key = null) => sendRpcRequest("config.get", { key, scope }),
            removeOption: (key, scope = null) => sendRpcRequest("config.removeOption", { key, scope }),
            setOption: (key, value, scope = null) =>
                sendRpcRequest("config.setOption", { key, scope, value }),
        });
        const files = Object.freeze({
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
        const buildSandboxLogApi = (baseFields = null) => {
            const frozenBase = baseFields !== null ? normalizeSandboxLogFields(baseFields) : null;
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
                debug: (event, fields = {}, message = null) =>
                    emitLog("debug", event, fields, message),
                error: (event, fields = {}, message = null) =>
                    emitLog("error", event, fields, message),
                event: emitLog,
                info: (event, fields = {}, message = null) =>
                    emitLog("info", event, fields, message),
                warn: (event, fields = {}, message = null) =>
                    emitLog("warn", event, fields, message),
                withContext: (extraFields) =>
                    buildSandboxLogApi(normalizeSandboxLogFields(extraFields, frozenBase)),
            });
        };
        const log = buildSandboxLogApi(null);
        const state = Object.freeze({
            clear: (expectedVaultEpoch = undefined) => {
                stateDirty = false;
                return sendRpcRequest("state.clear", {
                    expectedVaultEpoch:
                        expectedVaultEpoch === undefined ? activeVaultEpoch : expectedVaultEpoch,
                }).then((result) => Boolean(result?.saved));
            },
            isEnabled: () => activeRestoreWorkspaceState,
            load: () => {
                if (disposed || !activeRestoreWorkspaceState) {
                    return Promise.resolve(null);
                }
                return sendRpcRequest("state.load", {});
            },
            markDirty: () => {
                if (disposed || !activeRestoreWorkspaceState || stateProviders.length === 0) {
                    return;
                }
                stateDirty = true;
                if (stateSaveTimerId !== null) {
                    clearTimeout(stateSaveTimerId);
                }
                stateSaveTimerId = setTimeout(flushDirtyStateProviders, STATE_SAVE_DEBOUNCE_MS);
                const timerHandle = /** @type {any} */ (stateSaveTimerId);
                if (typeof timerHandle?.unref === "function") {
                    timerHandle.unref();
                }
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
                if (provider.autoRestore !== false && activeRestoreWorkspaceState) {
                    void sendRpcRequest("state.load", {})
                        .then((entry) => {
                            if (
                                !disposed &&
                                activeRestoreWorkspaceState &&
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
                if (disposed || !activeRestoreWorkspaceState) {
                    return false;
                }
                const entry = await sendRpcRequest("state.load", {});
                if (
                    disposed ||
                    !activeRestoreWorkspaceState ||
                    !entry ||
                    typeof entry !== "object" ||
                    !("data" in entry)
                ) {
                    return false;
                }
                for (const provider of [...stateProviders]) {
                    if (disposed || !stateProviders.includes(provider)) {
                        continue;
                    }
                    await provider.restore({ data: entry.data, version: entry.version ?? 1 });
                }
                return true;
            },
            save: (data, rawSaveOptions = {}) => {
                if (disposed || !activeRestoreWorkspaceState) {
                    return Promise.resolve(false);
                }
                const saveOptions = /** @type {Record<string, any>} */ (
                    rawSaveOptions && typeof rawSaveOptions === "object" ? rawSaveOptions : {}
                );
                const resolvedEpoch =
                    Object.hasOwn(saveOptions, "expectedVaultEpoch") &&
                    saveOptions.expectedVaultEpoch !== undefined
                        ? saveOptions.expectedVaultEpoch
                        : activeVaultEpoch;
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
            createFolder: (relativePath) =>
                sendRpcRequest("transport.createFolder", { relativePath }),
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
            getHistorySnapshot: (entryId) =>
                sendRpcRequest("transport.getHistorySnapshot", { entryId }),
            getSyncRulesFor: (relativePath) =>
                sendRpcRequest("transport.getSyncRulesFor", { relativePath }),
            insertBlockAfter: (request) => sendRpcRequest("transport.insertBlockAfter", { request }),
            invokePluginCommand: (_ignored, command, payload = {}) =>
                sendRpcRequest("transport.invokePluginCommand", { command, payload }),
            kind: "plugin-bridge/1",
            listDocumentHistory: (request = {}) =>
                sendRpcRequest("transport.listDocumentHistory", { request }),
            listEntities: (filter = {}) => sendRpcRequest("transport.listEntities", { filter }),
            listEntitiesPage: (filter = {}) =>
                sendRpcRequest("transport.listEntitiesPage", { filter }),
            listFolders: () => sendRpcRequest("transport.listFolders", {}),
            listVaultFiles: () => sendRpcRequest("transport.listVaultFiles", {}),
            listVaultFilesPage: (filter = {}) =>
                sendRpcRequest("transport.listVaultFilesPage", { filter }),
            moveBlock: (request) => sendRpcRequest("transport.moveBlock", { request }),
            moveEntity: (
                entityId,
                newRelativePath,
                expectedRevision = null,
                changeGroupId = null
            ) =>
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
            removeEntityField: (request) =>
                sendRpcRequest("transport.removeEntityField", { request }),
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
            deletePermanently: (paths, options = null) =>
                sendRpcRequest("systemFs.deletePermanently", { options, paths }),
            emptyTrash: () => sendRpcRequest("systemFs.emptyTrash", {}),
            getCapabilities: () => sendRpcRequest("systemFs.getCapabilities", {}),
            listDirectory: (path, options = null) =>
                sendRpcRequest("systemFs.listDirectory", { options, path }),
            listOpenWithApps: (path) => sendRpcRequest("systemFs.listOpenWithApps", { path }),
            listPlaces: () => sendRpcRequest("systemFs.listPlaces", {}),
            listRecents: (options = null) => sendRpcRequest("systemFs.listRecents", { options }),
            listTrash: () => sendRpcRequest("systemFs.listTrash", {}),
            moveEntries: (sourcePaths, targetDir, options = null) =>
                sendRpcRequest("systemFs.moveEntries", { options, sourcePaths, targetDir }),
            openTerminal: (directoryPath) =>
                sendRpcRequest("systemFs.openTerminal", { directoryPath }),
            openWithApp: (path, appId = null) =>
                sendRpcRequest("systemFs.openWithApp", { appId, path }),
            renameEntry: (path, newName) =>
                sendRpcRequest("systemFs.renameEntry", { newName, path }),
            restoreTrashEntries: (ids) => sendRpcRequest("systemFs.restoreTrashEntries", { ids }),
            searchDirectory: (rootPath, options = null) =>
                sendRpcRequest("systemFs.searchDirectory", { options, rootPath }),
            setExecutable: (path, executable) =>
                sendRpcRequest("systemFs.setExecutable", {
                    executable: Boolean(executable),
                    path,
                }),
            statPath: (path) => sendRpcRequest("systemFs.statPath", { path }),
            trashEntries: (paths) => sendRpcRequest("systemFs.trashEntries", { paths }),
            unwatchDirectory: (watchId) =>
                sendRpcRequest("systemFs.unwatchDirectory", { watchId }),
            watchDirectory: (path) => sendRpcRequest("systemFs.watchDirectory", { path }),
        };
        const hostEnabledSystemFsMethods = Array.isArray(initPayload.systemFsMethods)
            ? initPayload.systemFsMethods
            : ["getCapabilities"];
        const systemFsMethods = {
            getCapabilities: SYSTEM_FS_WRAPPERS.getCapabilities,
        };
        for (const methodName of hostEnabledSystemFsMethods) {
            if (typeof methodName === "string" && Object.hasOwn(SYSTEM_FS_WRAPPERS, methodName)) {
                systemFsMethods[methodName] = SYSTEM_FS_WRAPPERS[methodName];
            }
        }
        const systemFs = Object.freeze(systemFsMethods);

        const shell = Object.freeze({
            closeSettings: () => sendRpcRequest("shell.closeSettings", {}),
            closeWindow: (windowId) => sendRpcRequest("shell.closeWindow", { windowId }),
            copyText: (text) => sendRpcRequest("shell.copyText", { text }),
            emit: (eventName, payload) => sendRpcRequest("shell.emit", { eventName, payload }),
            focusWindow: (windowId) => sendRpcRequest("shell.focusWindow", { windowId }),
            getFocusedWindowId: () => sendRpcRequest("shell.getFocusedWindowId", {}),
            getOpenWindows: () => sendRpcRequest("shell.getOpenWindows", {}),
            getPlatformCapabilities: () => sendRpcRequest("shell.getPlatformCapabilities", {}),
            getTheme: () => activeTheme,
            getVaultEpoch: () => activeVaultEpoch,
            getVaultSnapshot: () => sendRpcRequest("shell.getVaultSnapshot", {}),
            notify: (message, tone = "info") => sendRpcRequest("shell.notify", { message, tone }),
            on: onLocal,
            openEntity: (entityId, blockId = null, options = {}) =>
                sendRpcRequest("shell.openEntity", { blockId, entityId, options }),
            openSettings: (tabId) => sendRpcRequest("shell.openSettings", { tabId }),
            openVaultFile: (relativePath, options = {}) =>
                sendRpcRequest("shell.openVaultFile", { options, relativePath }),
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
                const activateHandler =
                    typeof spec?.onActivate === "function" ? spec.onActivate : null;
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
            registerWindowType: (spec) => {
                if (!matchesSlot("window", spec?.id)) {
                    return () => {};
                }
                if (activeWindowController === null && rootElement) {
                    activeWindowController = buildInIframeWindowController(
                        rootElement,
                        initPayload.initialDrawerState ?? null
                    );
                }
                const openEntityHandler =
                    typeof spec?.onOpenEntity === "function" ? spec.onOpenEntity : null;
                if (openEntityHandler !== null) {
                    windowOpenEntityHandlers.push(openEntityHandler);
                }
                const openVaultFileHandler =
                    typeof spec?.onOpenVaultFile === "function" ? spec.onOpenVaultFile : null;
                if (openVaultFileHandler !== null) {
                    windowOpenVaultFileHandlers.push(openVaultFileHandler);
                }
                const windowContext = Object.freeze({
                    container: activeWindowController?.surface ?? rootElement,
                    launchParams: initPayload.launchParams ?? null,
                    restoredState: initPayload.restoredState ?? null,
                    signal: lifecycleController.signal,
                    windowId: activeWindowId,
                    windowShell: activeWindowController?.windowShellApi ?? null,
                    workspaceId: activeWorkspaceId,
                });
                const disposeMount = runSurfaceMount(spec?.mount, windowContext);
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
                    if (openVaultFileHandler !== null) {
                        const idx = windowOpenVaultFileHandlers.indexOf(openVaultFileHandler);
                        if (idx >= 0) {
                            windowOpenVaultFileHandlers.splice(idx, 1);
                        }
                    }
                    disposeMount();
                };
            },
            showConfirm: (spec) => sendRpcRequest("shell.showConfirm", spec ?? {}),
            showPrompt: (spec) => sendRpcRequest("shell.showPrompt", spec ?? {}),
            spawnWindow: (typeId, options = {}) =>
                sendRpcRequest("shell.spawnWindow", { options, typeId }),
        });

        const ui = buildSafeUiKit(initPayload.hasShellApi ? shell : null);

        return Object.freeze({
            bridge,
            config,
            documentObject,
            files,
            globalObject: windowObject,
            log,
            plugin: pluginMeta,
            pluginId,
            shell,
            signal: lifecycleController.signal,
            state,
            systemFs,
            transport,
            ui,
        });
    };

    const buildNomContextProxy = (nomSnapshot) =>
        Object.freeze({
            ...(nomSnapshot ?? {}),
            onCancelInline: () => sendRpcRequest("nom.cancelInline", {}),
            onCommitInline: () => sendRpcRequest("nom.commitInline", {}),
            onDirtyChange: () => sendRpcRequest("nom.dirtyChange", {}),
            onInputBlock: (block) => sendRpcRequest("nom.inputBlock", { block }),
            onInputFile: (file) => sendRpcRequest("nom.inputFile", { file }),
            onMutateBlock: (block) => sendRpcRequest("nom.mutateBlock", { block }),
            onMutateFile: (file) => sendRpcRequest("nom.mutateFile", { file }),
            onNavigateEntity: (entityId, blockPath = null) =>
                sendRpcRequest("nom.navigateEntity", { blockPath, entityId }),
            onRegisterCardChrome: (chrome) => sendRpcRequest("nom.registerCardChrome", { chrome }),
            onRegisterCommitMode: (mode) => sendRpcRequest("nom.registerCommitMode", { mode }),
            onStartEdit: (focusHint = null) => sendRpcRequest("nom.startEdit", { focusHint }),
            reportHeight: (heightPx) => sendRpcRequest("nom.reportHeight", { heightPx }),
        });

    const onWindowError = (errorEvent) => {
        reportPluginError(errorEvent?.error ?? errorEvent?.message, false);
    };
    const onUnhandledRejection = (rejectionEvent) => {
        reportPluginError(rejectionEvent?.reason, false);
    };
    const onInteractionFocus = (event) => {
        if (event?.isTrusted !== true) {
            return;
        }
        const nowMs = Date.now();
        if (
            event.type === "focusin" &&
            lastFocusNotifyType === "pointerdown" &&
            nowMs - lastFocusNotifyMs < FOCUS_DEDUP_WINDOW_MS
        ) {
            return;
        }
        lastFocusNotifyMs = nowMs;
        lastFocusNotifyType = String(event.type ?? "");
        notifyHostFocus();
    };

    const hasOpenLocalOverlay = () => {
        for (const service of activeLocalOverlayServices) {
            if (service.isModalOpen() || service.isPopoverOpen()) {
                return true;
            }
        }
        return false;
    };

    const isForwardableShellAltChord = (event) => {
        const key = String(event?.key ?? "");
        const lower = key.toLowerCase();
        const code = String(event?.code ?? "");
        if (/^[1-9]$/.test(key) || /^Digit[1-9]$/.test(code)) {
            return true;
        }
        if (
            key === "ArrowLeft" ||
            key === "ArrowRight" ||
            key === "ArrowUp" ||
            key === "ArrowDown"
        ) {
            return true;
        }
        return (
            lower === "p" ||
            lower === "m" ||
            lower === "h" ||
            lower === "r" ||
            lower === "b" ||
            lower === "q" ||
            lower === "z" ||
            key === "\\" ||
            code === "Backslash" ||
            key === "[" ||
            key === "]" ||
            key === "/"
        );
    };

    const onSandboxKeyDown = (event) => {
        if (
            disposed ||
            activePort === null ||
            !event ||
            event.defaultPrevented ||
            event.isComposing ||
            event.key === "Process" ||
            event.ctrlKey ||
            event.metaKey
        ) {
            return;
        }
        if (event.key === "Escape") {
            if (hasOpenLocalOverlay()) {
                return;
            }
            try {
                activePort.postMessage({
                    altKey: false,
                    code: "Escape",
                    ctrlKey: false,
                    key: "Escape",
                    metaKey: false,
                    protocol: PROTOCOL,
                    shiftKey: false,
                    type: "sandbox:shortcut",
                });
            } catch {
                // Ignore closed port errors.
            }
            return;
        }
        if (event.altKey && isForwardableShellAltChord(event)) {
            event.preventDefault?.();
            try {
                activePort.postMessage({
                    altKey: true,
                    code: String(event.code ?? ""),
                    ctrlKey: false,
                    key: String(event.key ?? ""),
                    metaKey: false,
                    protocol: PROTOCOL,
                    shiftKey: Boolean(event.shiftKey),
                    type: "sandbox:shortcut",
                });
            } catch {
                // Ignore closed port errors.
            }
        }
    };

    const performUnmount = (unmountOptions = {}) => {
        if (disposed) {
            return;
        }
        const shouldFlushState = unmountOptions?.flushState !== false;
        const shouldSendUnmounted = unmountOptions?.sendUnmounted !== false;
        if (shouldFlushState && (stateDirty || stateSaveTimerId !== null)) {
            flushDirtyStateProviders();
        }
        disposed = true;
        if (stateSaveTimerId !== null) {
            clearTimeout(stateSaveTimerId);
            stateSaveTimerId = null;
        }
        windowObject.removeEventListener?.("message", handleInitMessage);
        windowObject.removeEventListener?.("error", onWindowError);
        windowObject.removeEventListener?.("unhandledrejection", onUnhandledRejection);
        documentObject?.removeEventListener?.("pointerdown", onInteractionFocus, true);
        documentObject?.removeEventListener?.("focusin", onInteractionFocus);
        documentObject?.removeEventListener?.("keydown", onSandboxKeyDown);
        try {
            lifecycleController.abort();
        } catch {
            // Continue cleanup even if abort handlers throw.
        }
        for (const pending of [...pendingRequests.values()]) {
            if (pending.timerId !== null) {
                clearTimeout(pending.timerId);
            }
            pending.reject(
                Object.assign(new Error("Plugin sandbox unmounted."), { code: "plugin_unloaded" })
            );
        }
        pendingRequests.clear();
        for (const cleanup of [...mountedCleanups].reverse()) {
            try {
                cleanup();
            } catch {
                // Isolate plugin cleanup failures during teardown.
            }
        }
        mountedCleanups.length = 0;
        slotActionHandlers.length = 0;
        slotActivateHandlers.length = 0;
        windowOpenEntityHandlers.length = 0;
        windowOpenVaultFileHandlers.length = 0;
        activeLocalOverlayServices.clear();
        activeWindowController = null;
        if (mountedElement && typeof mountedElement.disconnectedCallback === "function") {
            try {
                mountedElement.disconnectedCallback();
            } catch {
                // Isolate custom element teardown errors.
            }
        }
        mountedElement = null;
        documentObject?.getElementById?.("plugin-root")?.replaceChildren?.();
        eventListeners.clear();
        stateProviders.length = 0;
        if (activePort !== null) {
            if (shouldSendUnmounted) {
                try {
                    activePort.postMessage({ protocol: PROTOCOL, type: "sandbox:unmounted" });
                } catch {
                    // Ignore closed port errors.
                }
            }
            try {
                activePort.onmessage = null;
                activePort.close();
            } catch {
                // Ignore double-close errors.
            }
            activePort = null;
        }
    };

    const handlePortMessage = (message) => {
        if (disposed || !message || typeof message !== "object" || message.protocol !== PROTOCOL) {
            return;
        }
        if (message.type === "rpc:response") {
            const pending = pendingRequests.get(message.id);
            if (!pending) {
                return;
            }
            pendingRequests.delete(message.id);
            if (pending.timerId !== null) {
                clearTimeout(pending.timerId);
            }
            if (message.ok) {
                pending.resolve(message.result);
                return;
            }
            const errInfo = message.error && typeof message.error === "object" ? message.error : {};
            const err = Object.assign(
                new Error(
                    typeof errInfo.message === "string" ? errInfo.message : "Plugin RPC failed."
                ),
                {
                    code: typeof errInfo.code === "string" ? errInfo.code : "rpc_error",
                    currentRevision: errInfo.currentRevision,
                    expectedRevision: errInfo.expectedRevision ?? null,
                }
            );
            pending.reject(err);
            return;
        }
        if (message.type === "host:before-close-check") {
            const requestId = message.requestId;
            Promise.resolve()
                .then(() =>
                    activeWindowController
                        ? activeWindowController.checkBeforeClose()
                        : true
                )
                .then((allowed) => {
                    if (!disposed && activePort !== null) {
                        try {
                            activePort.postMessage({
                                allowed: allowed !== false,
                                protocol: PROTOCOL,
                                requestId,
                                type: "sandbox:before-close-result",
                            });
                        } catch {
                            // Ignore closed port errors.
                        }
                    }
                })
                .catch(() => {
                    if (!disposed && activePort !== null) {
                        try {
                            activePort.postMessage({
                                allowed: false,
                                protocol: PROTOCOL,
                                requestId,
                                type: "sandbox:before-close-result",
                            });
                        } catch {
                            // Ignore closed port errors.
                        }
                    }
                });
            return;
        }
        if (message.type !== "host:event") {
            return;
        }
        if (message.event === "unmount") {
            performUnmount();
            return;
        }
        if (message.event === "theme:changed") {
            applyThemeSnapshot(message.payload);
            emitLocalEvent("theme:changed", { theme: activeTheme, tokens: activeTokens });
            return;
        }
        if (message.event === "resize") {
            const validWidth =
                Number.isFinite(message.payload?.width) && message.payload.width > 0;
            const validHeight =
                Number.isFinite(message.payload?.height) && message.payload.height > 0;
            if (!validWidth && !validHeight) {
                return;
            }
            let changed = false;
            if (validWidth && activeWidthPx !== message.payload.width) {
                activeWidthPx = message.payload.width;
                changed = true;
            }
            if (validHeight && activeHeightPx !== message.payload.height) {
                activeHeightPx = message.payload.height;
                changed = true;
            }
            if (changed) {
                activeWindowController?.onResize();
            }
            emitLocalEvent("resize", message.payload);
            return;
        }
        if (message.event === "window:drawer-command") {
            activeWindowController?.handleDrawerCommand(message.payload);
            return;
        }
        if (message.event === "window:header-action") {
            if (typeof message.payload?.id === "string") {
                activeWindowController?.triggerHeaderAction(message.payload.id);
            }
            return;
        }
        if (message.event === "window:external-file-drop") {
            activeWindowController?.deliverExternalFileDrop(message.payload);
            emitLocalEvent("window:external-file-drop", message.payload);
            return;
        }
        if (message.event === "plugin:custom-event") {
            if (typeof message.payload?.eventName === "string") {
                emitLocalEvent(message.payload.eventName, message.payload.payload);
            }
            return;
        }
        if (message.event === "shell:open-entity") {
            for (const handler of [...windowOpenEntityHandlers]) {
                try {
                    handler(message.payload);
                } catch (error) {
                    reportPluginError(error, false);
                }
            }
            emitLocalEvent("shell:open-entity", message.payload);
            return;
        }
        if (message.event === "shell:open-vault-file") {
            for (const handler of [...windowOpenVaultFileHandlers]) {
                try {
                    handler(message.payload);
                } catch (error) {
                    reportPluginError(error, false);
                }
            }
            emitLocalEvent("shell:open-vault-file", message.payload);
            return;
        }
        if (message.event === "slot:activate") {
            for (const callback of slotActivateHandlers) {
                try {
                    callback();
                } catch (error) {
                    reportPluginError(error, false);
                }
            }
            emitLocalEvent("slot:activate", message.payload);
            return;
        }
        if (message.event === "slot:action") {
            for (const entry of slotActionHandlers) {
                if (!message.payload?.slotId || entry.id === message.payload.slotId) {
                    try {
                        entry.onClick(message.payload);
                    } catch (error) {
                        reportPluginError(error, false);
                    }
                }
            }
            emitLocalEvent("slot:action", message.payload);
            return;
        }
        if (
            message.event === "nom:update" &&
            mountedElement !== null &&
            activeNomBaseContext !== null
        ) {
            const nextNom = buildNomContextProxy(message.payload);
            if (typeof mountedElement.updateNomContext === "function") {
                mountedElement.updateNomContext(nextNom);
            } else if (typeof mountedElement.setPluginContext === "function") {
                mountedElement.setPluginContext(
                    Object.freeze({ ...activeNomBaseContext, nom: nextNom })
                );
            }
            return;
        }
        if (message.event === "core:event") {
            if (Number.isFinite(message.payload?.vaultEpoch)) {
                activeVaultEpoch = message.payload.vaultEpoch;
            }
            emitLocalEvent("core:event", message.payload);
            if (typeof message.payload?.topic === "string") {
                emitLocalEvent(message.payload.topic, message.payload.envelope ?? message.payload);
            }
            return;
        }
        if (message.event === "core:resync") {
            if (Number.isFinite(message.payload?.vaultEpoch)) {
                activeVaultEpoch = message.payload.vaultEpoch;
            }
            emitLocalEvent("core:resync", message.payload?.envelope ?? message.payload);
            return;
        }
        if (message.event === "vault:epoch") {
            if (Number.isFinite(message.payload?.vaultEpoch)) {
                activeVaultEpoch = message.payload.vaultEpoch;
            }
            return;
        }
        if (message.event === "session-state:changed") {
            activeRestoreWorkspaceState = Boolean(message.payload?.enabled);
            if (!activeRestoreWorkspaceState) {
                if (stateSaveTimerId !== null) {
                    clearTimeout(stateSaveTimerId);
                    stateSaveTimerId = null;
                }
                stateDirty = false;
            }
            emitLocalEvent("session-state:changed", { enabled: activeRestoreWorkspaceState });
            return;
        }
        if (message.event === "session-state:flush") {
            if (
                activeRestoreWorkspaceState &&
                (message.payload?.captureAll === true || stateDirty || stateSaveTimerId !== null)
            ) {
                flushDirtyStateProviders();
            }
            return;
        }
        if (message.event === "session-state:reset") {
            if (stateSaveTimerId !== null) {
                clearTimeout(stateSaveTimerId);
                stateSaveTimerId = null;
            }
            stateDirty = false;
            for (const provider of [...stateProviders]) {
                if (typeof provider.resetToDefault === "function") {
                    try {
                        provider.resetToDefault();
                    } catch {
                        // Isolate provider reset failures.
                    }
                }
            }
        }
    };

    const loadAndMountPlugin = async (initPayload) => {
        activeSurface = typeof initPayload.surface === "string" ? initPayload.surface : "background";
        activeSlotId = typeof initPayload.slotId === "string" ? initPayload.slotId : null;
        activeWindowId = typeof initPayload.windowId === "string" ? initPayload.windowId : null;
        activeWorkspaceId = Number.isSafeInteger(initPayload.workspaceId)
            ? initPayload.workspaceId
            : 1;
        if (Number.isFinite(initPayload.size?.width) && initPayload.size.width > 0) {
            activeWidthPx = initPayload.size.width;
        }
        if (Number.isFinite(initPayload.size?.height) && initPayload.size.height > 0) {
            activeHeightPx = initPayload.size.height;
        }
        activeVaultEpoch = Number.isFinite(initPayload.vaultEpoch) ? initPayload.vaultEpoch : 0;
        activeRestoreWorkspaceState = initPayload.restoreWorkspaceState !== false;
        applyThemeSnapshot(initPayload.themeSnapshot);

        if (
            typeof initPayload.uiKitStylesSource === "string" &&
            initPayload.uiKitStylesSource.length > 0 &&
            documentObject?.head
        ) {
            const kitStyleNode = documentObject.createElement("style");
            kitStyleNode.setAttribute("data-stratomicon-ui-kit", "true");
            kitStyleNode.textContent = initPayload.uiKitStylesSource;
            documentObject.head.appendChild(kitStyleNode);
        }

        if (
            typeof initPayload.stylesSource === "string" &&
            initPayload.stylesSource.length > 0 &&
            documentObject?.head
        ) {
            const styleNode = documentObject.createElement("style");
            styleNode.setAttribute("data-plugin-sandbox-style", String(initPayload.plugin?.id ?? ""));
            styleNode.textContent = initPayload.stylesSource;
            documentObject.head.appendChild(styleNode);
        }

        const entrySource = typeof initPayload.entrySource === "string" ? initPayload.entrySource : "";
        let loadedModule;
        if (typeof testOptions?.loadModule === "function") {
            loadedModule = await testOptions.loadModule(entrySource, initPayload);
        } else {
            const moduleBlob = new Blob([entrySource], { type: "text/javascript" });
            const moduleBlobUrl = URL.createObjectURL(moduleBlob);
            try {
                loadedModule = await import(moduleBlobUrl);
            } finally {
                URL.revokeObjectURL(moduleBlobUrl);
            }
        }
        if (disposed) {
            return;
        }

        const sandboxContext = createSandboxContext(initPayload);
        const rootElement = documentObject?.getElementById?.("plugin-root") ?? documentObject?.body;
        if (activeSurface === "nom_entity" || activeSurface === "nom_block") {
            const tagName = String(initPayload.tagName ?? "");
            if (typeof loadedModule?.registerNomComponents === "function") {
                loadedModule.registerNomComponents(windowObject);
            }
            if (tagName.length > 0 && rootElement) {
                const element = documentObject.createElement(tagName);
                element.className = "nom-plugin-mounted-element";
                rootElement.replaceChildren(element);
                mountedElement = element;
                activeNomBaseContext = Object.freeze({
                    config: sandboxContext.config,
                    handler: Object.freeze({ ...(initPayload.handler ?? {}) }),
                    log: sandboxContext.log,
                    pluginId: sandboxContext.pluginId,
                    resolveAssetUrl: () => null,
                    signal: sandboxContext.signal,
                    transport: sandboxContext.transport,
                    ui: sandboxContext.ui,
                });
                const fullNomContext = Object.freeze({
                    ...activeNomBaseContext,
                    nom: buildNomContextProxy(initPayload.nomContext),
                });
                if (typeof element.setPluginContext === "function") {
                    element.setPluginContext(fullNomContext);
                } else {
                    element.pluginContext = fullNomContext;
                }
            }
        } else if (activeSurface === "file_handler") {
            const tagName = String(initPayload.tagName ?? "");
            if (tagName.length > 0 && rootElement) {
                const element = documentObject.createElement(tagName);
                element.className = "plugin-mounted-element";
                rootElement.replaceChildren(element);
                mountedElement = element;
                const fileContext = Object.freeze({
                    config: sandboxContext.config,
                    file: Object.freeze({ ...(initPayload.fileContext?.file ?? {}) }),
                    handler: Object.freeze({ ...(initPayload.fileContext?.handler ?? {}) }),
                    hasWasm: Boolean(initPayload.fileContext?.hasWasm),
                    log: sandboxContext.log,
                    openExternally: () => sendRpcRequest("file.openExternally", {}),
                    pluginId: sandboxContext.pluginId,
                    signal: sandboxContext.signal,
                    syncRules: initPayload.fileContext?.syncRules ?? null,
                    transport: sandboxContext.transport,
                    ui: sandboxContext.ui,
                    wasmEnabled: Boolean(initPayload.fileContext?.wasmEnabled),
                });
                if (typeof element.setPluginContext === "function") {
                    element.setPluginContext(fileContext);
                } else {
                    element.pluginContext = fileContext;
                }
            }
        } else if (typeof loadedModule?.activate === "function") {
            const activated = await loadedModule.activate(sandboxContext);
            if (disposed) {
                if (activated && typeof activated.dispose === "function") {
                    try {
                        activated.dispose();
                    } catch {
                        // Isolate cleanup errors on mid-activate disposal.
                    }
                }
                return;
            }
            if (activated && typeof activated.dispose === "function") {
                mountedCleanups.push(() => activated.dispose());
            }
        } else if (typeof loadedModule?.mount === "function") {
            const mounted = await loadedModule.mount(rootElement, sandboxContext);
            if (disposed) {
                try {
                    if (typeof mounted === "function") {
                        mounted();
                    } else if (mounted && typeof mounted.dispose === "function") {
                        mounted.dispose();
                    }
                } catch {
                    // Isolate cleanup errors on mid-mount disposal.
                }
                return;
            }
            if (typeof mounted === "function") {
                mountedCleanups.push(mounted);
            } else if (mounted && typeof mounted.dispose === "function") {
                mountedCleanups.push(() => mounted.dispose());
            }
        }

        if (!disposed && activePort !== null) {
            activePort.postMessage({ protocol: PROTOCOL, type: "sandbox:mounted" });
        }
    };

    const handleInitMessage = (event) => {
        if (
            disposed ||
            activePort !== null ||
            event?.source !== windowObject.parent ||
            event?.data?.protocol !== PROTOCOL ||
            event?.data?.type !== "host:init" ||
            event?.data?.nonce !== expectedNonce
        ) {
            return;
        }
        const transferredPort = Array.isArray(event.ports) ? (event.ports[0] ?? null) : null;
        if (transferredPort === null) {
            return;
        }
        windowObject.removeEventListener?.("message", handleInitMessage);
        activePort = transferredPort;
        activePort.onmessage = (portEvent) => {
            handlePortMessage(portEvent?.data);
        };
        if (typeof activePort.start === "function") {
            activePort.start();
        }
        windowObject.addEventListener?.("error", onWindowError);
        windowObject.addEventListener?.("unhandledrejection", onUnhandledRejection);
        documentObject?.addEventListener?.("pointerdown", onInteractionFocus, true);
        documentObject?.addEventListener?.("focusin", onInteractionFocus);
        documentObject?.addEventListener?.("keydown", onSandboxKeyDown);
        void loadAndMountPlugin(event.data).catch((error) => {
            reportPluginError(error, true);
        });
    };

    windowObject.addEventListener?.("message", handleInitMessage);
    windowObject.parent.postMessage(
        { nonce: expectedNonce, protocol: PROTOCOL, type: "sandbox:ready" },
        "*"
    );
}

function encodeBytesToBase64(bytes) {
    let output = "";
    for (let index = 0; index < bytes.length; index += 3) {
        const byte0 = bytes[index];
        const byte1 = index + 1 < bytes.length ? bytes[index + 1] : 0;
        const byte2 = index + 2 < bytes.length ? bytes[index + 2] : 0;
        const triple = (byte0 << 16) | (byte1 << 8) | byte2;
        output += BASE64_ALPHABET[(triple >>> 18) & 0x3f];
        output += BASE64_ALPHABET[(triple >>> 12) & 0x3f];
        output += index + 1 < bytes.length ? BASE64_ALPHABET[(triple >>> 6) & 0x3f] : "=";
        output += index + 2 < bytes.length ? BASE64_ALPHABET[triple & 0x3f] : "=";
    }
    return output;
}

function padSha256Message(messageBytes) {
    const bitLengthHigh = Math.floor((messageBytes.length * 8) / 0x1_0000_0000);
    const bitLengthLow = (messageBytes.length * 8) >>> 0;
    const totalLength = Math.ceil((messageBytes.length + 9) / 64) * 64;
    const padded = new Uint8Array(totalLength);
    padded.set(messageBytes);
    padded[messageBytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(totalLength - 8, bitLengthHigh, false);
    view.setUint32(totalLength - 4, bitLengthLow, false);
    return padded;
}

function rotateRight(value, bits) {
    return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}
