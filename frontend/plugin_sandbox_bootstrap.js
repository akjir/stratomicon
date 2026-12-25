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
    "    --danger: #e46868;",
    "    --danger-soft: rgba(228, 104, 104, 0.15);",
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
    "    --success: #1b8755;",
    "    --success-soft: rgba(27, 135, 85, 0.11);",
    "    --danger: #c63939;",
    "    --danger-soft: rgba(198, 57, 57, 0.11);",
    "    --on-danger: #ffffff;",
    "    --warn: #9f6713;",
    "    --warn-soft: rgba(159, 103, 19, 0.12);",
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
    ".tile-sandbox-drawer-left { width: 224px; flex-shrink: 0; border-right: 1px solid var(--border); }",
    ".tile-sandbox-drawer-right { width: 232px; flex-shrink: 0; border-left: 1px solid var(--border); }",
    ".tile-sandbox-drawer-bottom { height: 156px; flex-shrink: 0; border-top: 1px solid var(--border); }",
    ".tile-sandbox-window-body[data-drawer-mode=\"overlay\"] .tile-sandbox-drawer-left { position: absolute; top: 0; bottom: 0; left: 0; z-index: 10; width: min(224px, 84%); box-shadow: var(--shadow-popover); }",
    ".tile-sandbox-window-body[data-drawer-mode=\"overlay\"] .tile-sandbox-drawer-right { position: absolute; top: 0; bottom: 0; right: 0; z-index: 10; width: min(232px, 84%); box-shadow: var(--shadow-popover); }",
    ".tile-sandbox-scrim { position: absolute; inset: 0; z-index: 9; background: rgba(0, 0, 0, 0.34); }",
    ".tile-sandbox-drawer-tabs { display: flex; gap: 2px; padding: 5px 6px; border-bottom: 1px solid var(--border-subtle); background: var(--surface); flex-shrink: 0; overflow-x: auto; }",
    ".tile-sandbox-drawer-tab { padding: 3px 8px; border: 1px solid transparent; border-radius: 4px; background: transparent; color: var(--text-muted); font: inherit; font-size: 11.5px; cursor: pointer; }",
    ".tile-sandbox-drawer-tab[aria-selected=\"true\"] { background: var(--accent-soft); color: var(--accent); }",
    ".tile-sandbox-drawer-body { flex: 1; min-height: 0; overflow: auto; padding: 8px; }",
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
        "connect-src 'none'",
        "object-src 'none'",
        "frame-src 'none'",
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
    const INTERACTIVE_MODAL_RPC_METHODS = new Set(["shell.showConfirm", "shell.showPrompt"]);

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
    let lastFocusNotifyMs = -Infinity;
    let lastFocusNotifyType = "";
    const lifecycleController = new AbortController();
    const pendingRequests = new Map();
    const eventListeners = new Map();
    const slotActivateHandlers = [];
    const slotActionHandlers = [];
    const mountedCleanups = [];
    const stateProviders = [];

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
        try {
            activePort.postMessage({
                fatal: Boolean(fatal),
                message: sanitizeErrorMessage(rawError),
                protocol: PROTOCOL,
                type: "plugin:error",
            });
        } catch {
            // Ignore closed port errors while reporting failures.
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
        const nextTokens = {};
        const tokenMap =
            snapshot.tokens && typeof snapshot.tokens === "object" ? snapshot.tokens : {};
        for (const [cssVar, cssValue] of Object.entries(tokenMap)) {
            if (typeof cssVar === "string" && cssVar.startsWith("--") && typeof cssValue === "string") {
                nextTokens[cssVar] = cssValue;
                if (typeof rootElement?.style?.setProperty === "function") {
                    rootElement.style.setProperty(cssVar, cssValue);
                }
            }
        }
        activeTokens = Object.freeze(nextTokens);
    };

    const sendRpcRequest = (method, params) => {
        if (disposed || activePort === null) {
            return Promise.reject(
                Object.assign(new Error("Plugin sandbox is disposed."), { code: "plugin_unloaded" })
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

    const buildSafeUiKit = () => {
        const ALLOWED_INPUT_TYPES = new Set(["email", "number", "search", "text", "url"]);
        const BLOCKED_ATTR_NAMES = new Set([
            "action",
            "formaction",
            "href",
            "ping",
            "poster",
            "src",
            "srcdoc",
            "style",
            "xlink:href",
        ]);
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

        const isBlockedAttr = (name) =>
            name.length === 0 ||
            /\s/.test(name) ||
            name.startsWith("on") ||
            BLOCKED_ATTR_NAMES.has(name) ||
            name === "__proto__" ||
            name === "constructor" ||
            name === "prototype";

        const applySafeAttrs = (element, attrs) => {
            if (!attrs || typeof attrs !== "object") {
                return;
            }
            for (const key of Object.keys(attrs)) {
                const value = attrs[key];
                if (typeof value !== "string") {
                    continue;
                }
                const trimmed = key.trim();
                if (!isBlockedAttr(trimmed.toLowerCase())) {
                    element.setAttribute(trimmed, value);
                }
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
            const safe = opts ?? {};
            const element = doc.createElement(tagName);
            const cls = composeClasses(safe.className);
            if (cls.length > 0) {
                element.className = cls;
            }
            if (typeof safe.type === "string" && safe.type.length > 0) {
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
            applySafeAttrs(element, safe.attrs);
            if (safe.children !== undefined && safe.children !== null) {
                appendSafeChildren(doc, element, safe.children);
            }
            return element;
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
            const node = documentObject.createElement(tagName);
            if (attrs && typeof attrs === "object") {
                for (const [key, value] of Object.entries(attrs)) {
                    if (value === undefined || value === null || value === false) {
                        continue;
                    }
                    if (key === "className") {
                        node.className = String(value);
                    } else if (key === "text") {
                        node.textContent = String(value);
                    } else if (key.startsWith("on") && typeof value === "function") {
                        node.addEventListener(key.slice(2).toLowerCase(), value);
                    } else if (!isBlockedAttr(key.trim().toLowerCase())) {
                        node.setAttribute(key, value === true ? "" : String(value));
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
            appendChildren: appendSafeChildren,
            clearChildren,
            composeClasses,
            createElement: (docOrTag, tagOrOpts, maybeOpts) => {
                if (typeof docOrTag === "string") {
                    return el(docOrTag, tagOrOpts, maybeOpts);
                }
                return createSafeElement(docOrTag, tagOrOpts, maybeOpts);
            },
            el,
            replaceChildrenSafe,
            text: (value) => documentObject.createTextNode(String(value ?? "")),
        });

        const components = Object.freeze({
            createBadge(docOrOpts, maybeOpts) {
                const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
                const toneClass = lookupClass(BADGE_TONES, opts.tone, "");
                const shapeClass = opts.mono ? "skit-chip" : "skit-badge";
                return createSafeElement(doc, "span", {
                    attrs: opts.attrs,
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
                const root = createSafeElement(doc, "div", {
                    attrs: {
                        role: opts.tone === "danger" ? "alert" : "status",
                        ...opts.attrs,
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
                    attrs: { ...extraAttrs, ...opts.attrs },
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
                    attrs: { ...stateAttrs, ...opts.attrs },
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
                    attrs: opts.attrs,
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
                    attrs: opts.attrs,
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
                    attrs: opts.attrs,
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
                    attrs: { ...attrs, ...opts.attrs },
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
                    attrs: { ...attrs, ...opts.attrs },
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
                const row = createSafeElement(doc, "div", {
                    attrs: { ...attrs, ...opts.attrs },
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
                    attrs: opts.attrs,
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
                    attrs: { ...attrs, ...opts.attrs },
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
                    attrs: opts.attrs,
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
                    attrs: { ...attrs, ...opts.attrs },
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
                    attrs: opts.attrs,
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
                const root = createSafeElement(doc, "div", {
                    attrs: { role: "toolbar", ...opts.attrs },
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
        const theme = Object.freeze({
            UI_TOKENS: SANDBOX_UI_TOKENS,
            getActiveTheme: () => activeTheme,
            readThemeSnapshot: () => Object.freeze({ theme: activeTheme, tokens: activeTokens }),
            readToken: (firstArg, secondArg) => {
                const keyOrVar = typeof firstArg === "string" ? firstArg : secondArg;
                if (typeof keyOrVar !== "string" || keyOrVar.length === 0) {
                    return "";
                }
                const cssVar = Object.hasOwn(SANDBOX_UI_TOKENS, keyOrVar)
                    ? SANDBOX_UI_TOKENS[keyOrVar]
                    : keyOrVar;
                return Object.hasOwn(activeTokens, cssVar) ? activeTokens[cssVar] : "";
            },
        });
        return Object.freeze({
            components,
            dom,
            theme,
            version: "1.0.0-sandbox",
        });
    };

    const buildInIframeWindowController = (rootElement) => {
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

        const leftDrawer = makeDrawer("left");
        const center = documentObject.createElement("div");
        center.className = "tile-sandbox-center";
        const surface = documentObject.createElement("div");
        surface.className = "tile-sandbox-surface";
        const bottomDrawer = makeDrawer("bottom");
        center.append(surface, bottomDrawer.root);
        const rightDrawer = makeDrawer("right");
        const scrim = documentObject.createElement("div");
        scrim.className = "tile-sandbox-scrim";
        scrim.hidden = true;

        body.append(leftDrawer.root, center, rightDrawer.root, scrim);
        rootElement.replaceChildren(body);

        const drawerViews = { bottom: [], left: [], right: [] };
        const mountedDrawerCleanups = { bottom: null, left: null, right: null };
        const mountedViewIds = { bottom: null, left: null, right: null };
        const drawerState = {
            activeBottomViewId: null,
            activeLeftViewId: null,
            activeRightViewId: null,
            bottomOpen: false,
            leftOpen: false,
            rightOpen: false,
        };
        const drawersBySide = { bottom: bottomDrawer, left: leftDrawer, right: rightDrawer };
        const lastTabSignatures = { bottom: "", left: "", right: "" };
        let lastSyncedSignature = "";

        const computeOverlayMode = (leftOpen, rightOpen) =>
            activeWidthPx < 520 || (leftOpen && rightOpen && activeWidthPx < 760);

        const syncToHost = () => {
            const availability = {
                bottom: drawerViews.bottom.length > 0,
                left: drawerViews.left.length > 0,
                right: drawerViews.right.length > 0,
            };
            const stateSnapshot = {
                bottomOpen: availability.bottom && drawerState.bottomOpen,
                leftOpen: availability.left && drawerState.leftOpen,
                rightOpen: availability.right && drawerState.rightOpen,
            };
            const drawerMode = body.dataset.drawerMode === "overlay" ? "overlay" : "docked";
            const signature = `${availability.left ? 1 : 0}${availability.right ? 1 : 0}${availability.bottom ? 1 : 0}|${stateSnapshot.leftOpen ? 1 : 0}${stateSnapshot.rightOpen ? 1 : 0}${stateSnapshot.bottomOpen ? 1 : 0}|${drawerMode}`;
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

        const disposeDrawer = (side) => {
            if (typeof mountedDrawerCleanups[side] === "function") {
                try {
                    mountedDrawerCleanups[side]();
                } catch {
                    // Isolate drawer cleanup errors.
                }
            }
            mountedDrawerCleanups[side] = null;
            mountedViewIds[side] = null;
            drawersBySide[side].body.replaceChildren();
        };

        const renderSide = (side, isOpen) => {
            const list = drawerViews[side];
            const dom = drawersBySide[side];
            const activeKey =
                side === "left"
                    ? "activeLeftViewId"
                    : side === "right"
                      ? "activeRightViewId"
                      : "activeBottomViewId";
            let activeId = drawerState[activeKey];
            if (!list.some((view) => view.id === activeId)) {
                activeId = list[0]?.id ?? null;
                drawerState[activeKey] = activeId;
            }
            const tabSignature =
                list.length <= 1
                    ? "single"
                    : `${activeId ?? ""}|${list.map((view) => `${view.id}:${view.title}`).join("\u001f")}`;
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
                        btn.textContent = view.title;
                        btn.addEventListener("click", () => {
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
                return;
            }
            if (mountedViewIds[side] === activeId) {
                return;
            }
            disposeDrawer(side);
            const spec = list.find((view) => view.id === activeId);
            if (!spec) {
                return;
            }
            mountedViewIds[side] = activeId;
            const cleanup = spec.mount(dom.body, { signal: lifecycleController.signal });
            mountedDrawerCleanups[side] =
                typeof cleanup === "function"
                    ? cleanup
                    : cleanup && typeof cleanup.dispose === "function"
                      ? () => cleanup.dispose()
                      : null;
        };

        const syncDrawersLayout = () => {
            const leftOpen = drawerViews.left.length > 0 && drawerState.leftOpen;
            const rightOpen = drawerViews.right.length > 0 && drawerState.rightOpen;
            const bottomOpen = drawerViews.bottom.length > 0 && drawerState.bottomOpen;
            const overlay = computeOverlayMode(leftOpen, rightOpen);
            body.dataset.drawerMode = overlay ? "overlay" : "docked";
            leftDrawer.root.hidden = !leftOpen;
            rightDrawer.root.hidden = !rightOpen;
            bottomDrawer.root.hidden = !bottomOpen;
            scrim.hidden = !(overlay && (leftOpen || rightOpen));
            renderSide("left", leftOpen);
            renderSide("right", rightOpen);
            renderSide("bottom", bottomOpen);
            syncToHost();
        };

        const toggleSide = (side, explicitOpen = null) => {
            if (!drawersBySide[side] || drawerViews[side].length === 0) {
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

        const windowShellApi = Object.freeze({
            activateDrawerView(side, viewId) {
                if (!drawersBySide[side]) {
                    return;
                }
                const activeKey =
                    side === "left"
                        ? "activeLeftViewId"
                        : side === "right"
                          ? "activeRightViewId"
                          : "activeBottomViewId";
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
            onBeforeClose: () => () => {},
            onExternalFileDrop: () => () => {},
            registerDrawerView(side, spec) {
                if (
                    !drawersBySide[side] ||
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
                    icon: spec.icon ?? "folder",
                    id: spec.id,
                    mount: spec.mount,
                    title: spec.title ?? spec.id,
                });
                syncDrawersLayout();
                return () => {
                    const index = list.findIndex((entry) => entry.id === spec.id);
                    if (index >= 0) {
                        list.splice(index, 1);
                        if (mountedViewIds[side] === spec.id) {
                            disposeDrawer(side);
                        }
                        syncDrawersLayout();
                    }
                };
            },
            setDirty: (dirty) => sendRpcRequest("windowShell.setDirty", { dirty: Boolean(dirty) }),
            setDrawerOpen: (side, open) => toggleSide(side, Boolean(open)),
            setHeaderActions: () => {},
            setHeaderBadge: (text, tone = "info") =>
                sendRpcRequest("windowShell.setHeaderBadge", { text, tone }),
            setTitle: (title) => sendRpcRequest("windowShell.setTitle", { title: String(title ?? "") }),
        });

        mountedCleanups.push(() => {
            disposeDrawer("left");
            disposeDrawer("right");
            disposeDrawer("bottom");
        });

        return {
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
        const log = Object.freeze({
            debug: (event, fields = {}, message = null) =>
                sendRpcRequest("log.event", { event, fields, level: "debug", message }),
            error: (event, fields = {}, message = null) =>
                sendRpcRequest("log.event", { event, fields, level: "error", message }),
            event: (level, event, fields = {}, message = null) =>
                sendRpcRequest("log.event", { event, fields, level, message }),
            info: (event, fields = {}, message = null) =>
                sendRpcRequest("log.event", { event, fields, level: "info", message }),
            warn: (event, fields = {}, message = null) =>
                sendRpcRequest("log.event", { event, fields, level: "warn", message }),
        });
        const flushDirtyStateProviders = () => {
            if (stateSaveTimerId !== null) {
                clearTimeout(stateSaveTimerId);
                stateSaveTimerId = null;
            }
            if (disposed || activePort === null || stateProviders.length === 0) {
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
                            version: Number.isInteger(provider.version) ? provider.version : 1,
                        }).catch(() => {});
                    }
                } catch {
                    // Isolate capture failures.
                }
            }
        };
        const state = Object.freeze({
            clear: (expectedVaultEpoch = null) =>
                sendRpcRequest("state.clear", { expectedVaultEpoch }),
            isEnabled: () => true,
            load: () => sendRpcRequest("state.load", {}),
            markDirty: () => {
                if (disposed || stateProviders.length === 0) {
                    return;
                }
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
                if (provider.autoRestore !== false) {
                    void sendRpcRequest("state.load", {})
                        .then((entry) => {
                            if (
                                !disposed &&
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
                const entry = await sendRpcRequest("state.load", {});
                if (disposed || !entry || typeof entry !== "object" || !("data" in entry)) {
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
            save: (data, saveOptions = {}) =>
                sendRpcRequest("state.save", {
                    data,
                    expectedVaultEpoch: saveOptions?.expectedVaultEpoch ?? null,
                    version: Number.isInteger(saveOptions?.version) ? saveOptions.version : 1,
                }),
        });
        const transport = Object.freeze({
            call: (command, args = {}) => sendRpcRequest("transport.call", { args, command }),
            createEntity: (request) => sendRpcRequest("transport.createEntity", { request }),
            createFolder: (relativePath) =>
                sendRpcRequest("transport.createFolder", { relativePath }),
            deleteEntity: (entityId, expectedRevision = null) =>
                sendRpcRequest("transport.deleteEntity", { entityId, expectedRevision }),
            getActiveSchema: () => sendRpcRequest("transport.getActiveSchema", {}),
            getEntity: (entityId) => sendRpcRequest("transport.getEntity", { entityId }),
            getSyncRulesFor: (relativePath) =>
                sendRpcRequest("transport.getSyncRulesFor", { relativePath }),
            invokePluginCommand: (_ignored, command, payload = {}) =>
                sendRpcRequest("transport.invokePluginCommand", { command, payload }),
            kind: "plugin-bridge/1",
            listEntities: (filter = {}) => sendRpcRequest("transport.listEntities", { filter }),
            listEntitiesPage: (filter = {}) =>
                sendRpcRequest("transport.listEntitiesPage", { filter }),
            listFolders: () => sendRpcRequest("transport.listFolders", {}),
            listVaultFiles: () => sendRpcRequest("transport.listVaultFiles", {}),
            listVaultFilesPage: (filter = {}) =>
                sendRpcRequest("transport.listVaultFilesPage", { filter }),
            moveEntity: (entityId, newRelativePath, expectedRevision = null) =>
                sendRpcRequest("transport.moveEntity", {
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
            pluginLogEvent: (_ignored, level, event, fields = {}, message = null) =>
                sendRpcRequest("log.event", { event, fields, level, message }),
            pluginRemoveConfigOption: (_ignored, key, scope = null) =>
                sendRpcRequest("config.removeOption", { key, scope }),
            pluginSaveWorkspaceState: (_ignored, version, data, expectedVaultEpoch = null) =>
                sendRpcRequest("state.save", { data, expectedVaultEpoch, version }),
            pluginSetConfigOption: (_ignored, key, value, scope = null) =>
                sendRpcRequest("config.setOption", { key, scope, value }),
            queryVault: (query = {}) => sendRpcRequest("transport.queryVault", { query }),
            readVaultFileBase64: (relativePath) =>
                sendRpcRequest("transport.readVaultFileBase64", { relativePath }),
            saveEntity: (file, expectedRevision) =>
                sendRpcRequest("transport.saveEntity", { expectedRevision, file }),
            saveRawNom: (entityId, rawSource, expectedRevision) =>
                sendRpcRequest("transport.saveRawNom", { entityId, expectedRevision, rawSource }),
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
            validateRawNom: (rawSource, relativePath = null) =>
                sendRpcRequest("transport.validateRawNom", { rawSource, relativePath }),
        });
        const approvedHost = new Set(
            Array.isArray(pluginMeta.approvedHostPermissions)
                ? pluginMeta.approvedHostPermissions
                : []
        );
        const systemFsMethods = {
            getCapabilities: () => sendRpcRequest("systemFs.getCapabilities", {}),
            invoke: (method, params = {}) => sendRpcRequest(`systemFs.${method}`, params),
        };
        if (approvedHost.has("system_fs:read")) {
            systemFsMethods.listDirectory = (path, options = null) =>
                sendRpcRequest("systemFs.listDirectory", { options, path });
            systemFsMethods.listPlaces = () => sendRpcRequest("systemFs.listPlaces", {});
            systemFsMethods.listRecents = (options = null) =>
                sendRpcRequest("systemFs.listRecents", { options });
            systemFsMethods.searchDirectory = (rootPath, options = null) =>
                sendRpcRequest("systemFs.searchDirectory", { options, rootPath });
            systemFsMethods.statPath = (path) => sendRpcRequest("systemFs.statPath", { path });
            systemFsMethods.unwatchDirectory = (watchId) =>
                sendRpcRequest("systemFs.unwatchDirectory", { watchId });
            systemFsMethods.watchDirectory = (path) =>
                sendRpcRequest("systemFs.watchDirectory", { path });
            systemFsMethods.cancelJob = (jobId) => sendRpcRequest("systemFs.cancelJob", { jobId });
        }
        if (approvedHost.has("system_fs:write")) {
            systemFsMethods.compressEntries = (paths, targetArchivePath, options = null) =>
                sendRpcRequest("systemFs.compressEntries", { options, paths, targetArchivePath });
            systemFsMethods.copyEntries = (sourcePaths, targetDir, options = null) =>
                sendRpcRequest("systemFs.copyEntries", { options, sourcePaths, targetDir });
            systemFsMethods.createDirectory = (parentPath, name) =>
                sendRpcRequest("systemFs.createDirectory", { name, parentPath });
            systemFsMethods.createFile = (parentPath, name) =>
                sendRpcRequest("systemFs.createFile", { name, parentPath });
            systemFsMethods.deletePermanently = (paths, options = null) =>
                sendRpcRequest("systemFs.deletePermanently", { options, paths });
            systemFsMethods.moveEntries = (sourcePaths, targetDir, options = null) =>
                sendRpcRequest("systemFs.moveEntries", { options, sourcePaths, targetDir });
            systemFsMethods.renameEntry = (path, newName) =>
                sendRpcRequest("systemFs.renameEntry", { newName, path });
            systemFsMethods.setExecutable = (path, executable) =>
                sendRpcRequest("systemFs.setExecutable", { executable: Boolean(executable), path });
        }
        if (approvedHost.has("system_fs:trash")) {
            systemFsMethods.emptyTrash = () => sendRpcRequest("systemFs.emptyTrash", {});
            systemFsMethods.listTrash = () => sendRpcRequest("systemFs.listTrash", {});
            systemFsMethods.restoreTrashEntries = (ids) =>
                sendRpcRequest("systemFs.restoreTrashEntries", { ids });
            systemFsMethods.trashEntries = (paths) =>
                sendRpcRequest("systemFs.trashEntries", { paths });
        }
        if (approvedHost.has("os:launch")) {
            systemFsMethods.listOpenWithApps = (path) =>
                sendRpcRequest("systemFs.listOpenWithApps", { path });
            systemFsMethods.openTerminal = (directoryPath) =>
                sendRpcRequest("systemFs.openTerminal", { directoryPath });
            systemFsMethods.openWithApp = (path, appId = null) =>
                sendRpcRequest("systemFs.openWithApp", { appId, path });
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
            notify: (message, tone = "info") => sendRpcRequest("shell.notify", { message, tone }),
            on: onLocal,
            openEntity: (entityId, blockId = null, options = {}) =>
                sendRpcRequest("shell.openEntity", { blockId, entityId, options }),
            openSettings: (tabId) => sendRpcRequest("shell.openSettings", { tabId }),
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
                    activeWindowController = buildInIframeWindowController(rootElement);
                }
                const windowContext = Object.freeze({
                    container: activeWindowController?.surface ?? rootElement,
                    signal: lifecycleController.signal,
                    windowId: activeWindowId,
                    windowShell: activeWindowController?.windowShellApi ?? null,
                    workspaceId: activeWorkspaceId,
                });
                return runSurfaceMount(spec?.mount, windowContext);
            },
            showConfirm: (spec) => sendRpcRequest("shell.showConfirm", spec ?? {}),
            showPrompt: (spec) => sendRpcRequest("shell.showPrompt", spec ?? {}),
            spawnWindow: (typeId, options = {}) =>
                sendRpcRequest("shell.spawnWindow", { options, typeId }),
        });

        const ui = buildSafeUiKit();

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

    const performUnmount = () => {
        if (disposed) {
            return;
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
            try {
                activePort.postMessage({ protocol: PROTOCOL, type: "sandbox:unmounted" });
            } catch {
                // Ignore closed port errors.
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
