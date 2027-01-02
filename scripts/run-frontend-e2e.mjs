// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Zero-dependency headless Chromium CDP smoke E2E harness exercising Stratomicon's real
 * frontend against `stratomicon-server --frontend-dir frontend` over ephemeral loopback ports.
 *
 * Verifies:
 * 1. Real ES-module bootstrap, splash dismissal, and zero uncaught page/console errors.
 * 2. Flat zero-reparent BSP projection across split, swap, maximize, workspace switch, undo/redo.
 * 3. Real CSS Container Queries (`@container tile-window-frame`), docked vs overlay drawers, and
 *    auto-compact 4-tab Left (`Files`, `Bookmarks`, `Tags`, `Search`) and Right drawer tab bars.
 * 4. Real `<iframe sandbox="allow-scripts">` external plugin (`mock-external`) strict CSP +
 *    `MessageChannel` `plugin-bridge/1` handshake, mirrored drawer, and zero reload.
 * 4b. Real zero-code declarative `task-tracker` view mount and live rendering.
 * 4c. Real multi-module + dynamic `import()` external `.nom` block handler (`multi-block-e2e`).
 * 5. Command Palette (`Alt+Shift+P`), theme/motion, live i18n (`en` -> `de` -> `en`), inert
 *    Settings/Vault focus trapping, and Android hardware Back stack (`window.__stratomiconHandleBack`).
 * 6. Real `360x800` mobile layout (`data-breakpoint="mobile"`, bottom ribbon with reachable
 *    Vault/Settings controls, auto-max, scrollable Settings, zero-overflow modals).
 * 7. Optional external `stratomicon-mermaid` `.nomp` smoke check when a compatible archive is available.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
    accessSync,
    constants as fsConstants,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const CDP_POLL_INTERVAL_MS = 15;
const CHROMIUM_CANDIDATES = [
    process.env.STRATOMICON_CHROMIUM_BIN,
    ...(process.platform === "win32"
        ? [
              "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
              "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
              "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
              "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          ]
        : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"]),
].filter((candidate) => typeof candidate === "string" && candidate.length > 0);
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_GLOBAL_TIMEOUT_MS = 60_000;
const DEFAULT_HTTP_FETCH_TIMEOUT_MS = 2_000;
const DEFAULT_STEP_TIMEOUT_MS = 15_000;
const DEVTOOLS_LISTENING_PATTERN = /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s\r\n]+)/;
const DIAGNOSTIC_TIMEOUT_MS = 2_000;
const FORCE_EXIT_GRACE_MS = 5_000;
const FRAME_POLL_INTERVAL_MS = 20;
const FRAME_PROBE_TIMEOUT_MS = 500;
const HTTP_POLL_INTERVAL_MS = 20;
const LINUX_CHROMIUM_BIN_NAMES = Object.freeze([
    "chromium",
    "chromium-browser",
    "google-chrome",
    "google-chrome-stable",
]);
const PROCESS_KILL_TIMEOUT_MS = 1_000;
const PROCESS_STOP_TIMEOUT_MS = 3_000;
const TASKKILL_TIMEOUT_MS = 5_000;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const CARGO_TARGET_DIR =
    typeof process.env.CARGO_TARGET_DIR === "string" && process.env.CARGO_TARGET_DIR.trim().length > 0
        ? path.resolve(REPO_ROOT, process.env.CARGO_TARGET_DIR.trim())
        : path.join(REPO_ROOT, "build", "cargo");
const SERVER_BINARY = path.join(
    CARGO_TARGET_DIR,
    "debug",
    process.platform === "win32" ? "stratomicon-server.exe" : "stratomicon-server"
);

/**
 * Minimal zero-dependency Chrome DevTools Protocol client over native Node `WebSocket`.
 */
class CdpClient {
    /**
     * @param {string} webSocketUrl DevTools target WebSocket URL.
     */
    constructor(webSocketUrl) {
        this.webSocketUrl = webSocketUrl;
        this.nextId = 1;
        /** @type {Map<number, { reject: (error: Error) => void, resolve: (value: any) => void, timeoutId: ReturnType<typeof setTimeout> }>} */
        this.pending = new Map();
        /** @type {Map<string, Set<(params: any) => void>>} */
        this.listeners = new Map();
        /** @type {WebSocket | null} */
        this.socket = null;
    }

    /**
     * Closes the underlying WebSocket and rejects any in-flight commands.
     */
    close() {
        this.#rejectAllPending("CDP client closed.");
        const socket = this.socket;
        this.socket = null;
        if (!socket) {
            return;
        }
        try {
            socket.close();
        } catch {
            // Ignore close errors during teardown.
        }
    }

    /**
     * Opens the DevTools WebSocket with bounded timeout and pre-open close/error handling.
     * @param {number} [timeoutMs] Connection timeout in milliseconds.
     * @returns {Promise<void>}
     */
    connect(timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            const socket = new WebSocket(this.webSocketUrl);
            this.socket = socket;
            let settled = false;
            let opened = false;

            const finishWithError = (error) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(connectTimerId);
                if (this.socket === socket) {
                    this.socket = null;
                }
                try {
                    socket.close();
                } catch {
                    // Ignore close errors after failed connect.
                }
                reject(error);
            };

            const connectTimerId = setTimeout(() => {
                finishWithError(
                    new Error(`Timed out connecting to CDP WebSocket after ${timeoutMs}ms.`)
                );
            }, timeoutMs);

            socket.addEventListener(
                "open",
                () => {
                    opened = true;
                    if (settled) {
                        try {
                            socket.close();
                        } catch {
                            // Ignore late open after timeout.
                        }
                        return;
                    }
                    settled = true;
                    clearTimeout(connectTimerId);
                    resolve(undefined);
                },
                { once: true }
            );

            socket.addEventListener("error", (event) => {
                const error = new Error(
                    `CDP WebSocket error: ${String(event?.type ?? "error")}`
                );
                finishWithError(error);
                this.#rejectAllPending(error);
            });

            socket.addEventListener("message", (event) => {
                /** @type {any} */
                let payload;
                try {
                    payload = JSON.parse(String(event.data));
                } catch {
                    return;
                }
                if (!payload || typeof payload !== "object") {
                    return;
                }
                if (typeof payload.id === "number") {
                    const entry = this.pending.get(payload.id);
                    if (entry) {
                        this.pending.delete(payload.id);
                        clearTimeout(entry.timeoutId);
                        if (payload.error) {
                            entry.reject(
                                new Error(`CDP ${payload.error.code}: ${payload.error.message}`)
                            );
                        } else {
                            entry.resolve(payload.result ?? {});
                        }
                    }
                    return;
                }
                if (typeof payload.method === "string") {
                    const handlers = this.listeners.get(payload.method);
                    if (handlers) {
                        for (const handler of handlers) {
                            handler(payload.params ?? {});
                        }
                    }
                }
            });

            socket.addEventListener("close", (event) => {
                const code = String(event?.code ?? "unknown");
                if (!opened) {
                    finishWithError(new Error(`CDP WebSocket closed before open (code=${code}).`));
                }
                if (this.socket === socket) {
                    this.socket = null;
                }
                this.#rejectAllPending(`CDP WebSocket closed before response (code=${code}).`);
            });
        });
    }

    /**
     * Evaluates an expression in the page context and returns its serialized value.
     * @param {string} expression JavaScript expression.
     * @param {number} [timeoutMs] Per-command timeout in milliseconds.
     * @returns {Promise<any>}
     */
    async evaluate(expression, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
        const result = await this.send(
            "Runtime.evaluate",
            {
                awaitPromise: true,
                expression,
                returnByValue: true,
            },
            timeoutMs
        );
        if (result?.exceptionDetails) {
            const detail =
                result.exceptionDetails.exception?.description ??
                result.exceptionDetails.text ??
                "Page evaluation exception";
            throw new Error(detail);
        }
        return result?.result?.value;
    }

    /**
     * Evaluates an expression in a specific attached CDP target session (such as an OOPIF sandbox
     * iframe) and returns its serialized value.
     * @param {string} sessionId Attached CDP target session ID.
     * @param {string} expression JavaScript expression.
     * @param {number} [timeoutMs] Per-command timeout in milliseconds.
     * @returns {Promise<any>}
     */
    async evaluateInSession(sessionId, expression, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
        const result = await this.send(
            "Runtime.evaluate",
            {
                awaitPromise: true,
                expression,
                returnByValue: true,
            },
            timeoutMs,
            sessionId
        );
        if (result?.exceptionDetails) {
            const detail =
                result.exceptionDetails.exception?.description ??
                result.exceptionDetails.text ??
                "Frame evaluation exception";
            throw new Error(detail);
        }
        return result?.result?.value;
    }

    /**
     * Returns true when the underlying WebSocket is currently open.
     * @returns {boolean}
     */
    isOpen() {
        return Boolean(this.socket && this.socket.readyState === WebSocket.OPEN);
    }

    /**
     * Registers a CDP event listener.
     * @param {string} method Event name.
     * @param {(params: any) => void} handler Listener callback.
     */
    on(method, handler) {
        let set = this.listeners.get(method);
        if (!set) {
            set = new Set();
            this.listeners.set(method, set);
        }
        set.add(handler);
    }

    /**
     * Sends one CDP command with per-command timeout, optional flattened `sessionId`, and open-state validation.
     * @param {string} method CDP method name.
     * @param {Record<string, unknown>} [params] Command parameters.
     * @param {number} [timeoutMs] Command timeout in milliseconds.
     * @param {string | null} [sessionId] Optional attached OOPIF target session ID.
     * @returns {Promise<any>}
     */
    send(method, params = {}, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, sessionId = null) {
        if (!this.isOpen() || !this.socket) {
            return Promise.reject(new Error(`CDP client is not open for ${method}.`));
        }
        const id = this.nextId;
        this.nextId += 1;
        return new Promise((resolve, reject) => {
            const timeoutId = setTimeout(() => {
                if (this.pending.delete(id)) {
                    reject(new Error(`CDP command ${method} timed out after ${timeoutMs}ms.`));
                }
            }, timeoutMs);
            this.pending.set(id, { reject, resolve, timeoutId });
            try {
                const payload = sessionId
                    ? { id, method, params, sessionId }
                    : { id, method, params };
                this.socket?.send(JSON.stringify(payload));
            } catch (error) {
                this.pending.delete(id);
                clearTimeout(timeoutId);
                reject(
                    error instanceof Error
                        ? error
                        : new Error(`Failed sending CDP command ${method}: ${String(error)}`)
                );
            }
        });
    }

    /**
     * Polls a page predicate until it returns truthy or times out.
     * @param {string} expression Predicate expression.
     * @param {string} description Human-readable expectation.
     * @param {number} [timeoutMs] Wait timeout.
     */
    async waitFor(expression, description, timeoutMs = DEFAULT_STEP_TIMEOUT_MS) {
        const deadline = Date.now() + timeoutMs;
        let lastValue = null;
        while (Date.now() < deadline) {
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
                break;
            }
            const commandTimeoutMs = Math.min(DEFAULT_COMMAND_TIMEOUT_MS, Math.max(500, remainingMs));
            lastValue = await this.evaluate(expression, commandTimeoutMs);
            if (lastValue) {
                return lastValue;
            }
            await delayMs(CDP_POLL_INTERVAL_MS);
        }
        throw new Error(`Timed out waiting for ${description} (last=${JSON.stringify(lastValue)})`);
    }

    /**
     * Rejects and clears every pending command promise.
     * @param {Error | string} reason Rejection reason.
     */
    #rejectAllPending(reason) {
        const error = reason instanceof Error ? reason : new Error(String(reason));
        for (const entry of this.pending.values()) {
            clearTimeout(entry.timeoutId);
            entry.reject(error);
        }
        this.pending.clear();
    }
}

/**
 * Allocates an ephemeral free TCP port on `127.0.0.1`.
 * @returns {Promise<number>}
 */
function allocateLoopbackPort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (typeof address !== "object" || address === null) {
                server.close();
                reject(new Error("Failed to allocate loopback port."));
                return;
            }
            const { port } = address;
            server.close((closeError) => {
                if (closeError) {
                    reject(closeError);
                } else {
                    resolve(port);
                }
            });
        });
    });
}

/**
 * Sleeps for `milliseconds` ms or rejects immediately when `signal` aborts.
 * @param {number} milliseconds Delay duration.
 * @param {AbortSignal | null} [signal] Optional abort signal.
 * @returns {Promise<void>}
 */
function delayMs(milliseconds, signal = null) {
    if (signal?.aborted) {
        return Promise.reject(
            signal.reason instanceof Error ? signal.reason : new Error("Operation aborted.")
        );
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timerId);
            reject(
                signal?.reason instanceof Error ? signal.reason : new Error("Operation aborted.")
            );
        };
        const timerId = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve(undefined);
        }, milliseconds);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * Returns true when a spawned child process has already terminated by exit code or signal.
 * @param {import("node:child_process").ChildProcess | null} childProcess Child process.
 * @returns {boolean}
 */
function hasProcessExited(childProcess) {
    return (
        !childProcess ||
        childProcess.exitCode !== null ||
        childProcess.signalCode !== null
    );
}

/**
 * Logs a concise progress line to stdout.
 * @param {string} line Log message.
 */
function logLine(line) {
    process.stdout.write(`${line}\n`);
}

/**
 * Executes the full real-engine headless Chromium smoke suite.
 */
async function main() {
    if (!existsSync(SERVER_BINARY)) {
        throw new Error(
            `Missing stratomicon-server binary at ${SERVER_BINARY}. Run 'cargo build -p stratomicon-server' first.`
        );
    }
    const chromiumBinary = resolveChromiumBinary();

    /** @type {string | null} */
    let tempRoot = null;
    /** @type {import("node:child_process").ChildProcess | null} */
    let serverProcess = null;
    /** @type {import("node:child_process").ChildProcess | null} */
    let chromeProcess = null;
    /** @type {CdpClient | null} */
    let cdp = null;
    /** @type {Error | null} */
    let serverSpawnError = null;
    /** @type {Error | null} */
    let chromeSpawnError = null;
    /** @type {Promise<void> | null} */
    let cleanupPromise = null;

    const serverStderr = [];
    const chromeStderr = [];
    const pageErrors = [];
    const consoleErrors = [];
    /** @type {Set<string>} */
    const activeFrameSessions = new Set();
    const runAbortController = new AbortController();
    let suitePassed = false;

    const cleanupResources = () => {
        if (cleanupPromise) {
            return cleanupPromise;
        }
        cleanupPromise = (async () => {
            try {
                cdp?.close();
            } catch {
                // Isolate CDP close errors.
            }
            try {
                await stopProcess(chromeProcess);
            } catch {
                // Isolate Chromium shutdown errors.
            }
            try {
                await stopProcess(serverProcess);
            } catch {
                // Isolate server shutdown errors.
            }
            if (tempRoot) {
                try {
                    rmSync(tempRoot, { force: true, recursive: true });
                } catch {
                    // Isolate temp directory cleanup errors.
                }
            }
        })();
        return cleanupPromise;
    };

    const globalTimeoutMs = parsePositiveIntEnv(
        "STRATOMICON_E2E_TIMEOUT_MS",
        DEFAULT_GLOBAL_TIMEOUT_MS
    );
    const handleTerminationSignal = (signal) => {
        process.stderr.write(`[e2e] Received ${signal}, cleaning up...\n`);
        if (!runAbortController.signal.aborted) {
            runAbortController.abort(new Error(`E2E run aborted by ${signal}.`));
        }
        const forceExitTimer = setTimeout(() => {
            process.exit(signal === "SIGINT" ? 130 : 143);
        }, FORCE_EXIT_GRACE_MS);
        forceExitTimer.unref();
        void cleanupResources().finally(() => {
            clearTimeout(forceExitTimer);
            process.exit(signal === "SIGINT" ? 130 : 143);
        });
    };
    const globalDeadlineTimer = setTimeout(() => {
        process.stderr.write(
            `[e2e] Global deadline exceeded (${globalTimeoutMs}ms), aborting and cleaning up...\n`
        );
        if (!runAbortController.signal.aborted) {
            runAbortController.abort(
                new Error(`E2E run exceeded global timeout of ${globalTimeoutMs}ms.`)
            );
        }
        cdp?.close();
        const forceExitTimer = setTimeout(() => {
            process.exit(124);
        }, FORCE_EXIT_GRACE_MS);
        forceExitTimer.unref();
        void cleanupResources().finally(() => {
            clearTimeout(forceExitTimer);
            process.exit(124);
        });
    }, globalTimeoutMs);
    globalDeadlineTimer.unref();
    process.once("SIGINT", handleTerminationSignal);
    process.once("SIGTERM", handleTerminationSignal);

    try {
        tempRoot = mkdtempSync(path.join(os.tmpdir(), "stratomicon-e2e-"));
        const vaultDir = path.join(tempRoot, "vault");
        const settingsPath = path.join(tempRoot, "settings.json");
        const chromeUserData = path.join(tempRoot, "chrome-profile");
        const externalPluginsDir = path.join(vaultDir, ".stratomicon", "plugins");
        mkdirSync(externalPluginsDir, { recursive: true });
        mkdirSync(chromeUserData, { recursive: true });

        // Seed bundled example external plugins so real sandboxed iframe + declarative view run live.
        cpSync(
            path.join(REPO_ROOT, "plugins", "examples", "mock-external"),
            path.join(externalPluginsDir, "mock-external"),
            { recursive: true }
        );
        cpSync(
            path.join(REPO_ROOT, "plugins", "examples", "task-tracker"),
            path.join(externalPluginsDir, "task-tracker"),
            { recursive: true }
        );
        seedMultiModuleBlockE2ePlugin(externalPluginsDir);
        const mermaidNompPath = resolveSiblingMermaidNompPath();
        if (mermaidNompPath !== null) {
            cpSync(mermaidNompPath, path.join(externalPluginsDir, path.basename(mermaidNompPath)));
        }

        const serverPort = await allocateLoopbackPort();
        const baseUrl = `http://127.0.0.1:${serverPort}`;

        if (runAbortController.signal.aborted) {
            throw new Error("E2E run aborted before starting stratomicon-server and Chromium.");
        }
        serverProcess = spawn(
            SERVER_BINARY,
            [
                "--bind",
                `127.0.0.1:${serverPort}`,
                "--vault",
                vaultDir,
                "--config",
                settingsPath,
                "--frontend-dir",
                path.join(REPO_ROOT, "frontend"),
            ],
            {
                cwd: REPO_ROOT,
                env: { ...process.env, STRATOMICON_DATA_DIR: tempRoot },
                stdio: ["ignore", "ignore", "pipe"],
            }
        );
        serverProcess.on("error", (error) => {
            serverSpawnError = error;
            serverStderr.push(`[spawn error] ${error.message}\n`);
        });
        serverProcess.stderr?.on("data", (chunk) => serverStderr.push(String(chunk)));

        chromeProcess = spawn(
            chromiumBinary,
            [
                "--headless=new",
                "--no-sandbox",
                "--disable-gpu",
                "--disable-dev-shm-usage",
                "--window-size=1280,820",
                "--remote-debugging-port=0",
                `--user-data-dir=${chromeUserData}`,
                "about:blank",
            ],
            { stdio: ["ignore", "ignore", "pipe"] }
        );
        chromeProcess.on("error", (error) => {
            chromeSpawnError = error;
            chromeStderr.push(`[spawn error] ${error.message}\n`);
        });
        chromeProcess.stderr?.on("data", (chunk) => chromeStderr.push(String(chunk)));

        const startupAbortController = new AbortController();
        const startupSignal = AbortSignal.any([
            runAbortController.signal,
            startupAbortController.signal,
        ]);
        /** @type {{ type: string, webSocketDebuggerUrl: string }} */
        let pageTarget;
        try {
            [, pageTarget] = await Promise.all([
                (async () => {
                    await waitForHttpOk(`${baseUrl}/health`, {
                        childProcess: serverProcess,
                        label: "stratomicon-server",
                        signal: startupSignal,
                        spawnError: () => serverSpawnError,
                    });
                    logLine(`[e2e] stratomicon-server ready at ${baseUrl}`);

                    // Enable external plugins before opening the page so mock-external and task-tracker activate.
                    const enableResponse = await fetch(`${baseUrl}/api/plugins/external-allowed`, {
                        body: JSON.stringify({ allowed: true }),
                        headers: { "content-type": "application/json" },
                        method: "POST",
                        signal: AbortSignal.any([
                            startupSignal,
                            AbortSignal.timeout(DEFAULT_COMMAND_TIMEOUT_MS),
                        ]),
                    });
                    assert.equal(
                        enableResponse.ok,
                        true,
                        `enabling allow_external via API must succeed (status=${enableResponse.status}, body=${await enableResponse.text()})`
                    );
                })(),
                (async () => {
                    const cdpPort = await waitForChromiumDevToolsPort(chromeProcess, chromeStderr, {
                        signal: startupSignal,
                        spawnError: () => chromeSpawnError,
                    });
                    return waitForCdpPageTarget(`http://127.0.0.1:${cdpPort}/json/list`, {
                        childProcess: chromeProcess,
                        signal: startupSignal,
                        spawnError: () => chromeSpawnError,
                    });
                })(),
            ]);
        } catch (error) {
            startupAbortController.abort(error);
            throw error;
        }

        cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
        await cdp.connect();
        cdp.on("Target.attachedToTarget", (params) => {
            if (typeof params?.sessionId === "string" && params.sessionId.length > 0) {
                activeFrameSessions.add(params.sessionId);
                void cdp?.send("Runtime.enable", {}, 3_000, params.sessionId).catch(() => {});
            }
        });
        cdp.on("Target.detachedFromTarget", (params) => {
            if (typeof params?.sessionId === "string") {
                activeFrameSessions.delete(params.sessionId);
            }
        });
        cdp.on("Runtime.exceptionThrown", (params) => {
            const detail =
                params?.exceptionDetails?.exception?.description ??
                params?.exceptionDetails?.text ??
                "unknown exception";
            pageErrors.push(detail);
        });
        cdp.on("Runtime.consoleAPICalled", (params) => {
            if (params?.type === "error") {
                const text = (params.args ?? [])
                    .map((arg) => arg.value ?? arg.description ?? "")
                    .join(" ");
                consoleErrors.push(text);
            }
        });
        await Promise.all([
            cdp.send("Page.enable"),
            cdp.send("Runtime.enable"),
            cdp.send("Target.setAutoAttach", {
                autoAttach: true,
                flatten: true,
                waitForDebuggerOnStart: false,
            }),
            cdp.send("Emulation.setDeviceMetricsOverride", {
                deviceScaleFactor: 1,
                height: 820,
                mobile: false,
                width: 1280,
            }),
        ]);

        // 1. Real page load and bootstrap verification.
        await cdp.send("Page.navigate", { url: `${baseUrl}/` });
        await cdp.waitFor(
            `document.getElementById("startup-splash") === null && document.querySelectorAll(".tile-window").length >= 1`,
            "initial app bootstrap and splash dismissal"
        );
        logLine("[e2e] 1. Bootstrap, splash dismissal, and initial tile window verified.");

        // 2. Flat zero-reparent BSP projection across split, swap, workspace switch, undo & redo.
        const countAfterPlainRibbonClick = await cdp.evaluate(`(() => {
            window.__e2eFirstWindow = document.querySelector(".tile-window");
            window.__e2eStageWindows = document.querySelector(".tile-stage-windows");
            const docsRibbonBtn = document.querySelector('#tile-ribbon-actions button[data-plugin-id="app-docs"]');
            docsRibbonBtn?.click();
            const countAfterPlain = document.querySelectorAll(".tile-window").length;
            docsRibbonBtn?.dispatchEvent(
                new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true })
            );
            return countAfterPlain;
        })()`);
        assert.equal(
            countAfterPlainRibbonClick,
            1,
            "plain Ribbon click on an already-open multi-window plugin must focus without spawning a duplicate"
        );
        await cdp.waitFor(
            `document.querySelectorAll(".tile-window").length >= 2`,
            "second tiled window spawn via Ctrl+Click"
        );
        const tilingCheck = await cdp.evaluate(`(() => {
            const first = window.__e2eFirstWindow;
            const layer = window.__e2eStageWindows;
            const beforeCount = document.querySelectorAll(".tile-window").length;
            const fireAlt = (key, extra = {}) => document.dispatchEvent(new KeyboardEvent("keydown", {
                altKey: true, bubbles: true, cancelable: true, key, ...extra
            }));
            fireAlt("ArrowLeft", { shiftKey: true });
            const sameParentAfterSwap = first.parentElement === layer;
            fireAlt("2");
            const hiddenOnWs2 = first.classList.contains("is-hidden-tile") && first.inert === true;
            fireAlt("1");
            const visibleBackOnWs1 = !first.classList.contains("is-hidden-tile") && first.inert === false;
            fireAlt("m");
            const modeAfterMax = document.getElementById("app-shell").dataset.effectiveMode;
            fireAlt("m");
            fireAlt("z");
            fireAlt("z", { shiftKey: true });
            const stillSameNode = document.querySelectorAll(".tile-window")[0] === first || Array.from(layer.children).includes(first);
            return { beforeCount, hiddenOnWs2, modeAfterMax, sameParentAfterSwap, stillSameNode, visibleBackOnWs1 };
        })()`);
        assert.equal(tilingCheck.sameParentAfterSwap, true, "swap must never reparent DOM window");
        assert.equal(tilingCheck.hiddenOnWs2, true, "WS2 switch must hide and inert WS1 tile");
        assert.equal(tilingCheck.visibleBackOnWs1, true, "WS1 switch must restore visibility");
        assert.equal(tilingCheck.modeAfterMax, "maximized-user", "Alt+M must enter maximized-user");
        assert.equal(tilingCheck.stillSameNode, true, "DOM node identity must survive tiling ops");
        logLine("[e2e] 2. Flat zero-reparent BSP projection, WS switch, Max, Undo/Redo verified.");

        // 3. Real CSS Container Queries & docked vs overlay drawer adaptation.
        const drawerCheck = await cdp.evaluate(`(() => {
            const windows = Array.from(document.querySelectorAll(".tile-window"));
            const tile = windows[0];
            const leftToggle = tile.querySelector(".tile-window-left-toggle");
            if (leftToggle && !leftToggle.hidden && leftToggle.getAttribute("aria-pressed") !== "true") {
                leftToggle.click();
            }
            const leftVisible = !tile.querySelector(".tile-drawer-left")?.hidden;
            const leftTabs = tile.querySelector(".tile-drawer-left .tile-drawer-tabs");
            const leftTabsRect = leftTabs?.getBoundingClientRect();
            const leftTabButtons = Array.from(leftTabs?.querySelectorAll(".tile-drawer-tab") ?? []);
            const allLeftTabsInsideDefault =
                Boolean(leftTabsRect) &&
                leftTabButtons.length >= 4 &&
                leftTabButtons.every((button) => {
                    const box = button.getBoundingClientRect();
                    return box.width > 0 && box.left >= leftTabsRect.left - 1 && box.right <= leftTabsRect.right + 1;
                });
            const leftTabModeDefault = leftTabs?.dataset?.tabMode ?? "";
            const rightToggle = tile.querySelector(".tile-window-right-toggle");
            if (rightToggle && !rightToggle.hidden && rightToggle.getAttribute("aria-pressed") !== "true") {
                rightToggle.click();
            }
            const rect = tile.getBoundingClientRect();
            const rightTabs = tile.querySelector(".tile-drawer-right .tile-drawer-tabs");
            const rightTabsRect = rightTabs?.getBoundingClientRect();
            const rightTabButtons = Array.from(rightTabs?.querySelectorAll(".tile-drawer-tab") ?? []);
            const allRightTabsInsideDefault =
                Boolean(rightTabsRect) &&
                rightTabButtons.length >= 4 &&
                rightTabButtons.every((button) => {
                    const box = button.getBoundingClientRect();
                    return box.width > 0 && box.left >= rightTabsRect.left - 1 && box.right <= rightTabsRect.right + 1;
                });
            const rightTabModeDefault = rightTabs?.dataset?.tabMode ?? "";
            if (rightToggle && !rightToggle.hidden && rightToggle.getAttribute("aria-pressed") === "true") {
                rightToggle.click();
            }
            return {
                allLeftTabsInsideDefault,
                allRightTabsInsideDefault,
                drawerMode: tile.dataset.drawerMode ?? "",
                gripDisplayWide: getComputedStyle(tile.querySelector(".tile-window-grip")).display,
                leftTabCount: leftTabButtons.length,
                leftTabModeDefault,
                leftVisible,
                rightTabCount: rightTabButtons.length,
                rightTabModeDefault,
                sizeClass: tile.dataset.sizeClass ?? "",
                tileWidth: Math.round(rect.width),
            };
        })()`);
        assert.ok(drawerCheck.tileWidth > 0, "tiled window must have positive measured width");
        assert.equal(drawerCheck.drawerMode, "docked", `expected docked drawerMode at wide tile, got ${drawerCheck.drawerMode}`);
        assert.equal(
            drawerCheck.leftTabModeDefault,
            "icon-only",
            `left drawer with four tabs (Files, Bookmarks, Tags, Search) at default width must render in icon-only mode, got ${drawerCheck.leftTabModeDefault}`
        );
        assert.equal(
            drawerCheck.allLeftTabsInsideDefault,
            true,
            `all ${drawerCheck.leftTabCount} left-drawer tabs must stay fully inside the tab bar without clipping`
        );
        assert.equal(
            drawerCheck.rightTabModeDefault,
            "icon-only",
            `right drawer with four tabs at default 236px width must render in icon-only mode, got ${drawerCheck.rightTabModeDefault}`
        );
        assert.equal(
            drawerCheck.allRightTabsInsideDefault,
            true,
            `all ${drawerCheck.rightTabCount} right-drawer tabs must stay fully inside the tab bar without clipping`
        );

        // Shrink viewport to 740px with 2 side-by-side tiles so each tile is < 460px -> overlay drawer & @container compact header.
        await cdp.send("Emulation.setDeviceMetricsOverride", {
            deviceScaleFactor: 1,
            height: 820,
            mobile: false,
            width: 740,
        });
        await cdp.waitFor(
            `Array.from(document.querySelectorAll(".tile-window")).some((tile) => tile.dataset.drawerMode === "overlay")`,
            "narrow-tile overlay drawer mode below 520px tile width"
        );
        const containerQueryCheck = await cdp.evaluate(`(() => {
            const narrowTile = Array.from(document.querySelectorAll(".tile-window")).find(
                (tile) => tile.getBoundingClientRect().width <= 459
            );
            if (!narrowTile) {
                return { found: false };
            }
            return {
                found: true,
                gripDisplayNarrow: getComputedStyle(narrowTile.querySelector(".tile-window-grip")).display,
                width: Math.round(narrowTile.getBoundingClientRect().width),
            };
        })()`);
        assert.equal(containerQueryCheck.found, true, "expected a tile <= 459px wide at 740px viewport");
        assert.equal(
            containerQueryCheck.gripDisplayNarrow,
            "none",
            "@container tile-window-frame (max-width: 459px) must hide .tile-window-grip in real Chromium"
        );
        await cdp.send("Emulation.setDeviceMetricsOverride", {
            deviceScaleFactor: 1,
            height: 820,
            mobile: false,
            width: 1280,
        });
        await cdp.waitFor(
            `document.getElementById("app-shell")?.dataset?.breakpoint === "desktop"`,
            "desktop breakpoint restoration after resizing back to 1280px"
        );
        logLine("[e2e] 3. Real CSS @container queries and docked/overlay drawer switching verified.");

        // 3b. Real Gallery grid scroll isolation and surface-size container query scaling.
        await runGalleryGridScalingCheck(cdp);
        logLine("[e2e] 3b. Real Gallery grid scroll isolation and multi-size scaling verified.");

        // 3c. Real app-screenshot capture overlay, timed preview card, and app-media annotation handoff.
        await runScreenshotAndAnnotationCheck(cdp, vaultDir);
        logLine("[e2e] 3c. Real app-screenshot capture overlay, preview card, and app-media annotation verified.");

        // 4. Real `<iframe sandbox="allow-scripts">` external plugin handshake + drawer mirror + async zero reload.
        await cdp.waitFor(
            `Boolean(document.querySelector('#tile-ribbon-actions button[data-plugin-id="mock-external"]'))`,
            "mock-external ribbon launcher button"
        );
        await cdp.evaluate(`(() => {
            document.querySelector('#tile-ribbon-actions button[data-plugin-id="mock-external"]')?.click();
        })()`);
        await cdp.waitFor(
            `(() => {
                const tile = document.querySelector('.tile-window[data-plugin-id="mock-external"]');
                const iframe = tile?.querySelector('iframe[data-stratomicon-plugin-sandbox="external"]');
                const hasMirroredDrawerBtn = Boolean(
                    tile && (
                        !tile.querySelector(".tile-window-left-toggle")?.hidden ||
                        !tile.querySelector(".tile-window-right-toggle")?.hidden ||
                        !tile.querySelector(".tile-window-bottom-toggle")?.hidden
                    )
                );
                return Boolean(iframe && iframe.getAttribute("sandbox") === "allow-scripts" && hasMirroredDrawerBtn);
            })()`,
            "real sandboxed external plugin iframe CSP execution, MessageChannel handshake, and mirrored drawer toggle"
        );
        const iframeCheck = await cdp.evaluate(`(async () => {
            const tile = document.querySelector('.tile-window[data-plugin-id="mock-external"]');
            const iframe = tile?.querySelector('iframe[data-stratomicon-plugin-sandbox="external"]');
            const stageLayer = document.querySelector(".tile-stage-windows");
            const initialWindow = iframe?.contentWindow ?? null;
            let loadCount = 0;
            const handleLoad = () => { loadCount += 1; };
            iframe?.addEventListener("load", handleLoad);
            try {
                const waitForState = (predicate, maxFrames = 30) => new Promise((resolve) => {
                    let remaining = maxFrames;
                    const step = () => {
                        if (predicate() || remaining <= 0) {
                            resolve(predicate());
                            return;
                        }
                        remaining -= 1;
                        requestAnimationFrame(step);
                    };
                    requestAnimationFrame(step);
                });
                document.dispatchEvent(new KeyboardEvent("keydown", { altKey: true, bubbles: true, cancelable: true, key: "2" }));
                const hiddenOnWorkspace2 = await waitForState(
                    () => Boolean(tile?.classList.contains("is-hidden-tile") && tile?.inert === true)
                );
                document.dispatchEvent(new KeyboardEvent("keydown", { altKey: true, bubbles: true, cancelable: true, key: "1" }));
                await waitForState(
                    () => Boolean(tile && !tile.classList.contains("is-hidden-tile") && tile.inert === false)
                );
                return {
                    hiddenOnWorkspace2,
                    loadCount,
                    sameContentWindow: Boolean(initialWindow && iframe?.contentWindow === initialWindow),
                    sameLayer: tile?.parentElement === stageLayer,
                    sandboxAttr: iframe?.getAttribute("sandbox") ?? "",
                };
            } finally {
                iframe?.removeEventListener("load", handleLoad);
            }
        })()`);
        assert.equal(iframeCheck.sandboxAttr, "allow-scripts", "iframe sandbox must stay allow-scripts only");
        assert.equal(iframeCheck.sameLayer, true, "iframe tile must remain direct child of stage layer");
        assert.equal(iframeCheck.hiddenOnWorkspace2, true, "iframe tile must hide and inert on WS2");
        assert.equal(
            iframeCheck.sameContentWindow,
            true,
            "iframe contentWindow identity must survive workspace switches without reload"
        );
        assert.equal(iframeCheck.loadCount, 0, "workspace switch must trigger zero iframe reloads");
        logLine("[e2e] 4. Real <iframe sandbox=\"allow-scripts\"> CSP, MessageChannel handshake, mirrored drawer, and zero-reload verified.");

        // 4b. Real zero-code declarative Kanban board (`task-tracker`) renders live over HTTP query engine.
        await cdp.waitFor(
            `Boolean(document.querySelector('#tile-ribbon-actions button[data-plugin-id="task-tracker"]'))`,
            "task-tracker declarative view ribbon button"
        );
        await cdp.evaluate(`(() => {
            document.querySelector('#tile-ribbon-actions button[data-plugin-id="task-tracker"]')?.click();
        })()`);
        await cdp.waitFor(
            `Boolean(document.querySelector('.tile-window[data-plugin-id="task-tracker"] .dview-toolbar'))`,
            "real declarative task-tracker view mount and toolbar"
        );
        logLine("[e2e] 4b. Real zero-code declarative task-tracker view mounted cleanly.");

        // 4c. Real multi-file ES module + dynamic import() external `.nom` block handler in Chromium.
        await runExternalMultiModuleNomBlockCheck({
            activeFrameSessions,
            baseUrl,
            cdp,
            vaultDir,
        });
        logLine("[e2e] 4c. Real multi-module + dynamic import() external .nom block handler verified.");

        // 4d. Real external stratomicon-mermaid .nomp (mermaid@12.4.1) inside strict sandbox iframe.
        if (mermaidNompPath !== null) {
            await runExternalMermaidNompCheck({
                activeFrameSessions,
                baseUrl,
                cdp,
                vaultDir,
            });
            logLine("[e2e] 4d. Real stratomicon-mermaid .nomp (mermaid@12.4.1 SVG + theme-safe edit + Escape cancel + save + unload) verified.");
        }

        // 5. Command Palette, Theme/Motion, Live i18n, Settings/Vault modals, and Android Back stack.
        const uiFlowCheck = await cdp.evaluate(`(() => {
            // Open Command Palette via Alt+Shift+P and execute shell:open-settings.
            document.dispatchEvent(new KeyboardEvent("keydown", {
                altKey: true, shiftKey: true, bubbles: true, cancelable: true, key: "P"
            }));
            const switcherInput = document.querySelector(".tile-switcher-input");
            const switcherOpen = Boolean(switcherInput && !document.querySelector(".tile-fast-switcher-backdrop")?.hidden);
            const commandRows = document.querySelectorAll(".tile-switcher-row").length;
            // Dismiss Command Palette via Android hardware Back bridge.
            const backClosedPalette = window.__stratomiconHandleBack?.() === true;
            const paletteClosedAfterBack = Boolean(document.querySelector(".tile-fast-switcher-backdrop")?.hidden);

            // Open Settings, verify removed density select is absent, check scope badges across Appearance and Vault & storage, switch motion to reduce.
            document.getElementById("ribbon-settings-button")?.click();
            const settingsOpen = !document.getElementById("settings-modal").hidden;
            const inertWhileSettingsOpen = document.getElementById("app-shell").inert === true;
            const densitySelectPresent = document.getElementById("settings-ui-density-select") !== null;
            const appearancePane = document.getElementById("settings-pane-appearance");
            const vaultStoragePane = document.getElementById("settings-pane-vault-storage");
            const settingsNav = document.querySelector(".settings-nav");
            const settingsNavOverflowY = settingsNav
                ? getComputedStyle(settingsNav).overflowY
                : null;
            const rawSettingsCheckboxCount =
                document.getElementById("settings-modal")?.querySelectorAll('input[type="checkbox"]')
                    .length ?? -1;
            const switchControlCount =
                document.getElementById("settings-modal")?.querySelectorAll('[role="switch"]').length ??
                0;
            const deviceBadgeEn =
                appearancePane?.querySelector('[data-settings-scope-badge="device"]')?.textContent?.trim() ??
                null;
            const vaultLocalBadgeEn =
                vaultStoragePane?.querySelector('[data-settings-scope-badge="vault_local"]')?.textContent?.trim() ??
                null;
            const motionSelect = document.getElementById("settings-reduced-motion-select");
            motionSelect.value = "reduce";
            motionSelect.dispatchEvent(new Event("change", { bubbles: true }));
            const densityAttr = document.documentElement.dataset.density ?? null;
            const motionAttr = document.documentElement.dataset.motion;
            const actionsTab = document.getElementById("settings-tab-actions");
            actionsTab?.click();
            const actionsOverviewCount =
                document.getElementById("settings-pane-actions")?.querySelectorAll(".actions-overview-row")
                    .length ?? 0;
            document.getElementById("settings-tab-appearance")?.click();
            const backClosedSettings = window.__stratomiconHandleBack?.() === true;

            // Open Vault Manager via quick switcher -> Manage vaults and switch language to German.
            document.getElementById("ribbon-vault-button")?.click();
            const manageBtn = Array.from(document.querySelectorAll("#vault-switcher-popover button")).pop();
            manageBtn?.click();
            const langSelect = document.getElementById("vault-language-select");
            langSelect.value = "de";
            langSelect.dispatchEvent(new Event("change", { bubbles: true }));
            const langAfterDe = document.documentElement.lang;
            const settingsNavDe = document.getElementById("settings-tab-appearance")?.textContent?.trim();
            const deviceBadgeDe =
                appearancePane?.querySelector('[data-settings-scope-badge="device"]')?.textContent?.trim() ??
                null;
            const vaultLocalBadgeDe =
                vaultStoragePane?.querySelector('[data-settings-scope-badge="vault_local"]')?.textContent?.trim() ??
                null;
            langSelect.value = "en";
            langSelect.dispatchEvent(new Event("change", { bubbles: true }));
            const langAfterEn = document.documentElement.lang;
            const deviceBadgeRestoredEn =
                appearancePane?.querySelector('[data-settings-scope-badge="device"]')?.textContent?.trim() ??
                null;
            const vaultLocalBadgeRestoredEn =
                vaultStoragePane?.querySelector('[data-settings-scope-badge="vault_local"]')?.textContent?.trim() ??
                null;
            const backClosedVault = window.__stratomiconHandleBack?.() === true;

            return {
                actionsOverviewCount,
                backClosedPalette,
                backClosedSettings,
                backClosedVault,
                commandRows,
                densityAttr,
                densitySelectPresent,
                deviceBadgeDe,
                deviceBadgeEn,
                deviceBadgeRestoredEn,
                inertWhileSettingsOpen,
                langAfterDe,
                langAfterEn,
                motionAttr,
                paletteClosedAfterBack,
                rawSettingsCheckboxCount,
                settingsNavDe,
                settingsNavOverflowY,
                settingsOpen,
                switchControlCount,
                switcherOpen,
                vaultLocalBadgeDe,
                vaultLocalBadgeEn,
                vaultLocalBadgeRestoredEn,
            };
        })()`);
        assert.equal(uiFlowCheck.switcherOpen, true, "Alt+Shift+P must open Command Palette");
        assert.ok(uiFlowCheck.commandRows >= 10, "Command Palette must list built-in shell commands");
        assert.equal(uiFlowCheck.backClosedPalette, true, "Android Back must dismiss Command Palette");
        assert.equal(uiFlowCheck.paletteClosedAfterBack, true);
        assert.equal(uiFlowCheck.settingsOpen, true);
        assert.equal(uiFlowCheck.inertWhileSettingsOpen, true, "app-shell must be inert behind Settings");
        assert.equal(uiFlowCheck.densitySelectPresent, false, "Settings must omit removed Interface density select");
        assert.equal(
            uiFlowCheck.settingsNavOverflowY,
            "auto",
            "Settings navigation sidebar must enable vertical scrolling when entries overflow"
        );
        assert.equal(
            uiFlowCheck.rawSettingsCheckboxCount,
            0,
            "Settings modal must use bubble switches with zero raw boolean checkboxes"
        );
        assert.ok(
            uiFlowCheck.switchControlCount >= 4,
            `Settings modal must render accessible role=switch bubble controls (got ${uiFlowCheck.switchControlCount})`
        );
        assert.ok(
            uiFlowCheck.actionsOverviewCount >= 10,
            `Central Actions Overview must list shell and plugin actions (got ${uiFlowCheck.actionsOverviewCount})`
        );
        assert.equal(
            uiFlowCheck.deviceBadgeEn,
            "This device",
            "Appearance pane must render English device scope badge"
        );
        assert.equal(
            uiFlowCheck.vaultLocalBadgeEn,
            "This vault (local)",
            "Vault & storage pane must render English vault_local scope badge"
        );
        assert.equal(uiFlowCheck.densityAttr, null, "documentElement must not set data-density");
        assert.equal(uiFlowCheck.motionAttr, "reduce", "Reduced motion must apply data-motion=reduce");
        assert.equal(uiFlowCheck.backClosedSettings, true, "Android Back must dismiss Settings");
        assert.equal(uiFlowCheck.langAfterDe, "de", "Language selector must switch document lang to de");
        assert.equal(uiFlowCheck.settingsNavDe, "Erscheinungsbild", "German i18n must translate shell UI live");
        assert.equal(
            uiFlowCheck.deviceBadgeDe,
            "Dieses Gerät",
            "German i18n must translate device scope badge live"
        );
        assert.equal(
            uiFlowCheck.vaultLocalBadgeDe,
            "Dieser Vault (lokal)",
            "German i18n must translate vault_local scope badge live"
        );
        assert.equal(uiFlowCheck.langAfterEn, "en", "Language selector must switch document lang back to en");
        assert.equal(
            uiFlowCheck.deviceBadgeRestoredEn,
            "This device",
            "Switching back to English must restore device scope badge"
        );
        assert.equal(
            uiFlowCheck.vaultLocalBadgeRestoredEn,
            "This vault (local)",
            "Switching back to English must restore vault_local scope badge"
        );
        assert.equal(uiFlowCheck.backClosedVault, true, "Android Back must dismiss Vault Manager");

        // Verify unified Settings Store persistence on disk across vault_shared and device buckets.
        const editorSettingsChange = await cdp.evaluate(`(() => {
            document.getElementById("ribbon-settings-button")?.click();
            const editorTab = document.getElementById("settings-tab-editor");
            editorTab?.click();
            const tabWidthSelect = document.getElementById("settings-editor-tab-width");
            const hasEditorTab = Boolean(editorTab);
            const hasTabWidthSelect = Boolean(tabWidthSelect);
            if (tabWidthSelect) {
                tabWidthSelect.value = "2";
                tabWidthSelect.dispatchEvent(new Event("change", { bubbles: true }));
            }
            const vaultStorageTab = document.getElementById("settings-tab-vault-storage");
            vaultStorageTab?.click();
            const cacheSection = document.querySelector('[data-section="application-cache"]');
            const hasCacheSection = Boolean(cacheSection);
            const cacheButtonCount = cacheSection ? cacheSection.querySelectorAll("button").length : 0;
            const hasRebuildIndexButton = Boolean(document.getElementById("settings-rebuild-index-button"));
            document.getElementById("settings-tab-appearance")?.click();
            const closedAfterEditor = window.__stratomiconHandleBack?.() === true;
            return {
                cacheButtonCount,
                closedAfterEditor,
                hasCacheSection,
                hasEditorTab,
                hasRebuildIndexButton,
                hasTabWidthSelect,
            };
        })()`);
        assert.equal(editorSettingsChange.hasEditorTab, true, "Settings modal must expose Core Editor tab");
        assert.equal(
            editorSettingsChange.hasTabWidthSelect,
            true,
            "Editor tab must render #settings-editor-tab-width"
        );
        assert.equal(
            editorSettingsChange.hasCacheSection,
            true,
            "Vault & storage tab must render Application cache section"
        );
        assert.equal(
            editorSettingsChange.cacheButtonCount,
            2,
            "Application cache section must render Clear persistent cache and Clear session temp buttons"
        );
        assert.equal(
            editorSettingsChange.hasRebuildIndexButton,
            true,
            "Vault & storage tab must render Rebuild SQLite index button"
        );
        assert.equal(
            editorSettingsChange.closedAfterEditor,
            true,
            "Android Back must dismiss Settings after editing Editor options"
        );

        const sharedSettingsPath = path.join(vaultDir, ".stratomicon", "settings.nom");
        const [sharedSettingsContent, deviceSettingsRaw] = await Promise.all([
            pollFileUntil(
                sharedSettingsPath,
                (content) => content.includes("tab_width 2"),
                DEFAULT_COMMAND_TIMEOUT_MS,
                runAbortController.signal
            ),
            pollFileUntil(
                settingsPath,
                (content) => content.trim().length > 0,
                DEFAULT_COMMAND_TIMEOUT_MS,
                runAbortController.signal
            ),
        ]);
        assert.equal(
            existsSync(sharedSettingsPath),
            true,
            `vault_shared settings.nom must exist on disk at ${sharedSettingsPath}`
        );
        assert.equal(
            sharedSettingsContent.includes("settings VaultCfg01"),
            true,
            "vault_shared settings.nom must contain deterministic root entity header settings VaultCfg01"
        );
        assert.equal(
            sharedSettingsContent.includes("settings_spec 1.0.0"),
            true,
            "vault_shared settings.nom must declare settings_spec 1.0.0"
        );
        assert.equal(
            sharedSettingsContent.includes("tier vault_shared"),
            true,
            "vault_shared settings.nom must declare tier vault_shared"
        );
        assert.equal(
            sharedSettingsContent.includes("tab_width 2"),
            true,
            "vault_shared settings.nom must persist edited tab_width 2"
        );

        assert.equal(
            existsSync(settingsPath),
            true,
            `device settings.json must exist on disk at ${settingsPath}`
        );
        const parsedDeviceSettings = JSON.parse(deviceSettingsRaw);
        assert.equal(
            typeof parsedDeviceSettings === "object" &&
                parsedDeviceSettings !== null &&
                !Array.isArray(parsedDeviceSettings),
            true,
            "device settings.json must parse as a valid JSON object"
        );
        logLine("[e2e] 5. Command Palette, motion, scope badges, live i18n (de), unified settings persistence, inert modals, and Android Back verified.");

        // 6. Real 360x800 mobile viewport verification (zero horizontal overflow on Shell + ribbon controls + Settings + Vault).
        await cdp.send("Emulation.setDeviceMetricsOverride", {
            deviceScaleFactor: 2,
            height: 800,
            mobile: true,
            width: 360,
        });
        await cdp.waitFor(
            `document.getElementById("app-shell")?.dataset?.breakpoint === "mobile" && document.getElementById("app-shell")?.dataset?.ribbonPlacement === "bottom"`,
            "360px mobile breakpoint and bottom ribbon placement"
        );
        const mobileCheck = await cdp.evaluate(`(() => {
            const shell = document.getElementById("app-shell");
            const shellOverflow = document.documentElement.scrollWidth > window.innerWidth;
            const vaultButtonRect = document.getElementById("ribbon-vault-button")?.getBoundingClientRect();
            const settingsButtonRect = document.getElementById("ribbon-settings-button")?.getBoundingClientRect();
            const ribbonVaultFits = Boolean(
                vaultButtonRect &&
                vaultButtonRect.width > 0 &&
                vaultButtonRect.left >= -1 &&
                vaultButtonRect.right <= window.innerWidth + 1
            );
            const ribbonSettingsFits = Boolean(
                settingsButtonRect &&
                settingsButtonRect.width > 0 &&
                settingsButtonRect.left >= -1 &&
                settingsButtonRect.right <= window.innerWidth + 1
            );
            document.getElementById("ribbon-settings-button")?.click();
            document.getElementById("settings-tab-vault-storage")?.click();
            const settingsRect = document.querySelector(".settings-modal-dialog")?.getBoundingClientRect();
            const settingsFits = Boolean(settingsRect && settingsRect.right <= window.innerWidth + 1 && settingsRect.left >= -1);
            const settingsBody = document.querySelector(".settings-body");
            let settingsBodyContained = false;
            let settingsBodyClientHeight = 0;
            let settingsBodyScrollHeight = 0;
            let settingsBodyScrollTop = 0;
            let settingsBodyScrolled = false;
            if (settingsBody && settingsRect) {
                const bodyRect = settingsBody.getBoundingClientRect();
                settingsBodyContained = bodyRect.bottom <= settingsRect.bottom + 1;
                settingsBodyClientHeight = settingsBody.clientHeight;
                settingsBodyScrollHeight = settingsBody.scrollHeight;
                settingsBody.scrollTop = 0;
                settingsBody.scrollTop = settingsBody.scrollHeight;
                settingsBodyScrollTop = settingsBody.scrollTop;
                settingsBodyScrolled =
                    settingsBodyContained &&
                    settingsBodyClientHeight > 0 &&
                    settingsBodyScrollHeight > settingsBodyClientHeight &&
                    settingsBodyScrollTop > 0;
                settingsBody.scrollTop = 0;
            }
            window.__stratomiconHandleBack?.();
            document.getElementById("ribbon-vault-button")?.click();
            const manageBtn = Array.from(document.querySelectorAll("#vault-switcher-popover button")).pop();
            manageBtn?.click();
            const vaultRect = document.querySelector(".vault-modal-dialog")?.getBoundingClientRect();
            const vaultFits = Boolean(vaultRect && vaultRect.right <= window.innerWidth + 1 && vaultRect.left >= -1);
            window.__stratomiconHandleBack?.();
            return {
                breakpoint: shell.dataset.breakpoint,
                effectiveMode: shell.dataset.effectiveMode,
                ribbonPlacement: shell.dataset.ribbonPlacement,
                ribbonSettingsFits,
                ribbonVaultFits,
                settingsBodyClientHeight,
                settingsBodyContained,
                settingsBodyScrollHeight,
                settingsBodyScrollTop,
                settingsBodyScrolled,
                settingsFits,
                shellOverflow,
                vaultFits,
            };
        })()`);
        assert.equal(mobileCheck.breakpoint, "mobile");
        assert.equal(mobileCheck.ribbonPlacement, "bottom");
        assert.equal(mobileCheck.effectiveMode, "maximized-auto");
        assert.equal(mobileCheck.shellOverflow, false, "360px shell must have zero horizontal overflow");
        assert.equal(
            mobileCheck.ribbonVaultFits,
            true,
            "#ribbon-vault-button must stay inside the 360px mobile viewport"
        );
        assert.equal(
            mobileCheck.ribbonSettingsFits,
            true,
            "#ribbon-settings-button must stay inside the 360px mobile viewport"
        );
        assert.equal(mobileCheck.settingsFits, true, "Settings modal must fit inside 360px viewport");
        assert.equal(
            mobileCheck.settingsBodyScrolled,
            true,
            `Settings .settings-body must scroll inside 360x800 modal (contained=${mobileCheck.settingsBodyContained}, clientHeight=${mobileCheck.settingsBodyClientHeight}, scrollHeight=${mobileCheck.settingsBodyScrollHeight}, scrollTop=${mobileCheck.settingsBodyScrollTop})`
        );
        assert.equal(mobileCheck.vaultFits, true, "Vault modal must fit inside 360px viewport");
        logLine("[e2e] 6. Real 360x800 mobile layout (bottom ribbon, reachable controls, auto-max, scrollable Settings, zero-overflow modals) verified.");

        assert.deepEqual(pageErrors, [], `unexpected page exceptions: ${pageErrors.join(" | ")}`);
        assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join(" | ")}`);
        suitePassed = true;
        const totalChecks = mermaidNompPath !== null ? 10 : 9;
        logLine(
            `[e2e] ALL ${totalChecks} REAL-ENGINE CHROMIUM SMOKE CHECKS PASSED (0 page errors, 0 console errors).`
        );
    } finally {
        clearTimeout(globalDeadlineTimer);
        process.off("SIGINT", handleTerminationSignal);
        process.off("SIGTERM", handleTerminationSignal);
        if (!suitePassed) {
            if (pageErrors.length > 0 || consoleErrors.length > 0) {
                process.stderr.write(`[pageErrors] ${JSON.stringify(pageErrors)}\n`);
                process.stderr.write(`[consoleErrors] ${JSON.stringify(consoleErrors)}\n`);
            }
            if (cdp && cdp.isOpen()) {
                try {
                    const diagnostics = await cdp.evaluate(
                        `({
                            href: location.href,
                            readyState: document.readyState,
                            splashExists: Boolean(document.getElementById("startup-splash")),
                            startupErrHidden: document.getElementById("startup-error-screen")?.hidden,
                            startupErrMsg: document.getElementById("startup-error-message")?.textContent,
                            windows: document.querySelectorAll(".tile-window").length,
                            toasts: Array.from(document.querySelectorAll(".tile-toast")).map((node) => node.textContent),
                            sandboxIframes: Array.from(document.querySelectorAll("iframe[data-stratomicon-plugin-sandbox]")).map((el) => ({
                                height: Math.round(el.getBoundingClientRect().height),
                                pluginId: el.getAttribute("data-plugin-id"),
                                surface: el.getAttribute("data-plugin-surface"),
                            })),
                            sandboxErrors: Array.from(document.querySelectorAll(".plugin-sandbox-error-card")).map((el) => el.textContent?.trim()),
                            editingBlocks: Array.from(document.querySelectorAll(".block-card-editing")).map((el) => ({
                                directive: el.dataset.blockDirective,
                                text: el.textContent?.trim()?.slice(0, 200),
                            })),
                        })`,
                        DIAGNOSTIC_TIMEOUT_MS
                    );
                    process.stderr.write(`[page diag] sessions=${activeFrameSessions.size} ${JSON.stringify(diagnostics)}\n`);
                } catch {
                    // Ignore diagnostic evaluation errors during teardown.
                }
            }
        }
        await cleanupResources();
        if (!suitePassed) {
            if (serverStderr.length > 0) {
                process.stderr.write(`[server stderr]\n${serverStderr.join("")}\n`);
            }
            if (chromeStderr.length > 0) {
                process.stderr.write(`[chrome stderr]\n${chromeStderr.join("")}\n`);
            }
        }
    }
}

/**
 * Polls a file on disk until `predicate(content)` returns true or the timeout expires.
 * @param {string} filePath Absolute path to poll.
 * @param {(content: string) => boolean} predicate Match predicate over file contents.
 * @param {number} timeoutMs Maximum wait duration in milliseconds.
 * @param {AbortSignal | null} [signal] Optional abort signal.
 * @returns {Promise<string>}
 */
async function pollFileUntil(filePath, predicate, timeoutMs, signal = null) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (existsSync(filePath)) {
            try {
                const candidate = readFileSync(filePath, "utf8");
                if (predicate(candidate)) {
                    return candidate;
                }
            } catch {
                // Retry if atomic rename is momentarily in progress.
            }
        }
        await delayMs(HTTP_POLL_INTERVAL_MS, signal);
    }
    return "";
}

/**
 * Evaluates a probe expression across all attached OOPIF CDP sessions in parallel via `Promise.any`
 * until one returns truthy, avoiding head-of-line stalls on closing frames.
 * @param {CdpClient} cdp Connected CDP client.
 * @param {Set<string>} sessionIds Live attached OOPIF session IDs.
 * @param {string} probeExpression JS expression returning a truthy result inside the target iframe.
 * @param {string} description Human-readable expectation.
 * @param {number} [timeoutMs] Wait timeout in milliseconds.
 * @returns {Promise<{ sessionId: string, value: any }>}
 */
async function waitForMatchingFrameSession(
    cdp,
    sessionIds,
    probeExpression,
    description,
    timeoutMs = DEFAULT_STEP_TIMEOUT_MS
) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const currentSessions = [...sessionIds];
        if (currentSessions.length > 0) {
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
                break;
            }
            const probeTimeoutMs = Math.min(FRAME_PROBE_TIMEOUT_MS, Math.max(150, remainingMs));
            try {
                return await Promise.any(
                    currentSessions.map(async (sessionId) => {
                        const value = await cdp.evaluateInSession(
                            sessionId,
                            probeExpression,
                            probeTimeoutMs
                        );
                        if (!value) {
                            throw new Error("Frame probe returned falsy.");
                        }
                        return { sessionId, value };
                    })
                );
            } catch {
                // All currently attached sessions returned falsy or detached; retry until deadline.
            }
        }
        await delayMs(FRAME_POLL_INTERVAL_MS);
    }
    throw new Error(`Timed out waiting for frame session: ${description}`);
}

/**
 * Recursively collects all `.nom` files inside `vaultDir` outside `.stratomicon`.
 * @param {string} dirPath Directory to scan.
 * @returns {Array<string>}
 */
function listVaultNomFiles(dirPath) {
    /** @type {Array<string>} */
    const found = [];
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) {
            continue;
        }
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
            found.push(...listVaultNomFiles(fullPath));
        } else if (entry.name.endsWith(".nom")) {
            found.push(fullPath);
        }
    }
    return found;
}

/**
 * Reads a UTF-8 text entry from a standard ZIP/NOMP archive without external dependencies.
 * @param {string} archivePath Path to the `.nomp` ZIP archive.
 * @param {string} targetEntryName Archive-relative entry path (e.g., `"plugin.nom"`).
 * @returns {string | null}
 */
function readZipEntryUtf8(archivePath, targetEntryName) {
    try {
        const archiveBuffer = readFileSync(archivePath);
        const minEocdOffset = Math.max(0, archiveBuffer.length - 65_557);
        let eocdOffset = -1;
        for (let cursor = archiveBuffer.length - 22; cursor >= minEocdOffset; cursor -= 1) {
            if (archiveBuffer.readUInt32LE(cursor) === 0x06054b50) {
                eocdOffset = cursor;
                break;
            }
        }
        if (eocdOffset < 0) {
            return null;
        }
        const entryCount = archiveBuffer.readUInt16LE(eocdOffset + 10);
        let centralOffset = archiveBuffer.readUInt32LE(eocdOffset + 16);
        for (let entryIndex = 0; entryIndex < entryCount; entryIndex += 1) {
            if (
                centralOffset + 46 > archiveBuffer.length ||
                archiveBuffer.readUInt32LE(centralOffset) !== 0x02014b50
            ) {
                return null;
            }
            const compressionMethod = archiveBuffer.readUInt16LE(centralOffset + 10);
            const compressedSize = archiveBuffer.readUInt32LE(centralOffset + 20);
            const nameLength = archiveBuffer.readUInt16LE(centralOffset + 28);
            const extraLength = archiveBuffer.readUInt16LE(centralOffset + 30);
            const commentLength = archiveBuffer.readUInt16LE(centralOffset + 32);
            const localHeaderOffset = archiveBuffer.readUInt32LE(centralOffset + 42);
            const nameStart = centralOffset + 46;
            const entryName = archiveBuffer.toString("utf8", nameStart, nameStart + nameLength);
            centralOffset = nameStart + nameLength + extraLength + commentLength;
            if (entryName !== targetEntryName) {
                continue;
            }
            if (
                localHeaderOffset + 30 > archiveBuffer.length ||
                archiveBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50
            ) {
                return null;
            }
            const localNameLength = archiveBuffer.readUInt16LE(localHeaderOffset + 26);
            const localExtraLength = archiveBuffer.readUInt16LE(localHeaderOffset + 28);
            const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
            const dataEnd = dataStart + compressedSize;
            if (dataEnd > archiveBuffer.length) {
                return null;
            }
            const rawSlice = archiveBuffer.subarray(dataStart, dataEnd);
            if (compressionMethod === 0) {
                return rawSlice.toString("utf8");
            }
            if (compressionMethod === 8) {
                return inflateRawSync(rawSlice).toString("utf8");
            }
            return null;
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * Resolves the built `stratomicon-mermaid` `.nomp` archive when present beside this workspace.
 * Auto-discovered sibling archives predating `::` directive syntax are skipped cleanly unless
 * explicitly requested via `STRATOMICON_MERMAID_NOMP`.
 * @returns {string | null}
 */
function resolveSiblingMermaidNompPath() {
    const envPath = process.env.STRATOMICON_MERMAID_NOMP;
    if (typeof envPath === "string") {
        const trimmed = envPath.trim();
        if (trimmed === "0" || trimmed.toLowerCase() === "false" || trimmed.toLowerCase() === "none") {
            return null;
        }
        if (trimmed.length > 0 && existsSync(trimmed)) {
            return trimmed;
        }
    }
    const siblingCandidate = path.resolve(
        REPO_ROOT,
        "..",
        "stratomicon-mermaid",
        "dist",
        "plugins",
        "stratomicon-mermaid-0.1.0.nomp"
    );
    if (!existsSync(siblingCandidate)) {
        return null;
    }
    const manifestText = readZipEntryUtf8(siblingCandidate, "plugin.nom");
    if (manifestText !== null && !manifestText.includes("stratomicon-mermaid::diagram")) {
        logLine(
            `[e2e] skipping incompatible auto-discovered sibling archive ${siblingCandidate} (predates :: directive syntax).`
        );
        return null;
    }
    return siblingCandidate;
}

/**
 * Seeds a multi-file ES module + dynamic `import()` external `.nom` block-handler plugin into
 * `externalPluginsDir` to verify multi-module loading, auto-height, live editing, and resting click.
 * @param {string} externalPluginsDir Target `.stratomicon/plugins` directory.
 */
function seedMultiModuleBlockE2ePlugin(externalPluginsDir) {
    const pluginRoot = path.join(externalPluginsDir, "multi-block-e2e");
    mkdirSync(path.join(pluginRoot, "rulesets"), { recursive: true });
    mkdirSync(path.join(pluginRoot, "ui"), { recursive: true });

    writeFileSync(
        path.join(pluginRoot, "plugin.nom"),
        [
            "NOM 1.0.0",
            "",
            "plugin mUlT1B10cK 2026-12-09T00:00:00Z {",
            "    plugin_spec 0.5.0",
            "    id multi-block-e2e",
            '    name "Multi module block"',
            "    version 0.1.0",
            '    description "Multi-file ES module and dynamic import block handler E2E fixture."',
            "    origin external",
            "",
            "    ui ui-main 2026-12-09T00:00:00Z {",
            '        entry "ui/index.js"',
            '        styles "ui/styles.css"',
            "    }",
            "",
            "    ruleset_file rs-card 2026-12-09T00:00:00Z {",
            '        path "rulesets/card.nom"',
            "    }",
            "",
            "    block_handler bh-card 2026-12-09T00:00:00Z {",
            "        directive multi-block-e2e::card",
            "        applies_to *",
            "        tag_name multi-block-e2e-view",
            "        priority 100",
            "    }",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );

    writeFileSync(
        path.join(pluginRoot, "rulesets", "card.nom"),
        [
            "NOM 1.0.0",
            "",
            "ruleset rDeF000001 2026-12-09T00:00:00Z {",
            "    ruleset_spec 0.5.0",
            "    version 0.1.0",
            "    namespace multi-block-e2e",
            '    description "Multi-module E2E card block."',
            "",
            "    block_rule blk-card 2026-12-09T00:00:00Z {",
            "        directive multi-block-e2e::card",
            "        applies_to *",
            '        description "Multi-module test card block."',
            "        sub_blocks closed",
            "        unknown_fields preserve",
            "        max_stmts 8",
            "        field body {",
            "            name body",
            "            cardinality 1 1",
            '            description "Card text body."',
            "            arg 1 {",
            "                type string",
            '                default "initial"',
            "            }",
            "        }",
            "    }",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );

    writeFileSync(
        path.join(pluginRoot, "ui", "styles.css"),
        [
            ".mm-card-resting { padding: 14px; min-height: 112px; display: flex; flex-direction: column; gap: 8px; cursor: pointer; }",
            ".mm-card-editor { padding: 10px; display: flex; flex-direction: column; gap: 8px; }",
            ".mm-card-textarea { width: 100%; min-height: 96px; }",
            "",
        ].join("\n"),
        "utf8"
    );

    writeFileSync(
        path.join(pluginRoot, "ui", "helper.js"),
        [
            'export function readBody(block) {',
            '    const field = (block?.children ?? []).find((m) => m.kind === "field" && m.name === "body");',
            '    return String(field?.arguments?.[0]?.value ?? "");',
            "}",
            'export function writeBody(block, value) {',
            '    if (!Array.isArray(block.children)) { block.children = []; }',
            '    const existing = block.children.find((m) => m.kind === "field" && m.name === "body");',
            '    if (existing) { existing.arguments = [{ kind: "quoted", value }]; return; }',
            '    block.children.push({ arguments: [{ kind: "quoted", value }], kind: "field", name: "body" });',
            "}",
            "",
        ].join("\n"),
        "utf8"
    );

    writeFileSync(
        path.join(pluginRoot, "ui", "lazy_chunk.js"),
        ['export function formatLazyTag(text) { return `LAZY:${text || "empty"}`; }', ""].join("\n"),
        "utf8"
    );

    writeFileSync(
        path.join(pluginRoot, "ui", "index.js"),
        [
            'import { readBody, writeBody } from "./helper.js";',
            'const TAG = "multi-block-e2e-view";',
            "export function registerNomComponents(globalObject = globalThis) {",
            "    if (globalObject.customElements.get(TAG)) return;",
            "    class MultiBlockView extends globalObject.HTMLElement {",
            "        setPluginContext(ctx) { this._ctx = ctx; void this._render(); }",
            "        updateNomContext(nom) { this._ctx = { ...this._ctx, nom }; void this._render(); }",
            "        async _render() {",
            "            const nom = this._ctx?.nom;",
            "            const block = nom?.block;",
            "            if (!block) return;",
            "            const doc = this.ownerDocument;",
            "            if (nom.isEditing && !nom.readOnly) {",
            '                nom.onRegisterCardChrome?.("default");',
            '                const wrap = doc.createElement("div");',
            '                wrap.className = "mm-card-editor";',
            '                const area = doc.createElement("textarea");',
            '                area.className = "mm-card-textarea";',
            "                area.value = readBody(block);",
            '                area.addEventListener("input", () => {',
            "                    writeBody(block, area.value);",
            "                    const nextValue = area.value;",
            "                    void Promise.all([",
            "                        Promise.resolve(nom.onInputBlock?.(block)),",
            "                        Promise.resolve(nom.onDirtyChange?.()),",
            "                    ]).then(() => {",
            "                        if (area.value === nextValue) { area.dataset.syncedValue = nextValue; }",
            "                    });",
            "                });",
            "                wrap.appendChild(area);",
            "                this.replaceChildren(wrap);",
            "                return;",
            "            }",
            '            nom.onRegisterCardChrome?.("framed");',
            '            const wrap = doc.createElement("div");',
            '            wrap.className = "mm-card-resting";',
            '            wrap.addEventListener("click", (ev) => { ev.stopPropagation(); nom.onStartEdit?.(null); });',
            '            const icon = nom.createIcon?.("check", "mm-check-icon");',
            "            if (icon) wrap.appendChild(icon);",
            '            const lazyMod = await import("./lazy_chunk.js");',
            '            const badge = doc.createElement("div");',
            '            badge.className = "mm-card-output";',
            "            badge.textContent = lazyMod.formatLazyTag(readBody(block));",
            "            wrap.appendChild(badge);",
            "            this.replaceChildren(wrap);",
            "        }",
            "    }",
            "    globalObject.customElements.define(TAG, MultiBlockView);",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );
}

/**
 * Ensures the primary `app-docs` tile window is visible, focused, displaying a `.nom` document, and
 * switched into Edit mode so Add-Block buttons are reachable.
 * @param {CdpClient} cdp Connected CDP client.
 */
async function ensureAppDocsInEditMode(cdp) {
    await cdp.evaluate(`(() => {
        const docsTile = document.querySelector('.tile-window[data-plugin-id="app-docs"]');
        if (docsTile) {
            docsTile.click();
        }
    })()`);
    await cdp.waitFor(
        `(() => {
            const tile = document.querySelector('.tile-window[data-plugin-id="app-docs"]');
            return Boolean(tile && tile.querySelector('[data-action="toggle-edit-mode"], #edit-mode-btn, .mode-toggle-btn, .add-block-bar'));
        })()`,
        "app-docs workspace toolbar"
    );
    await cdp.evaluate(`(() => {
        const tile = document.querySelector('.tile-window[data-plugin-id="app-docs"]');
        if (!tile) return;
        const pane = tile.querySelector(".display-pane");
        if (pane?.dataset?.mode !== "edit") {
            const editBtn = Array.from(tile.querySelectorAll("button")).find(
                (btn) => btn.textContent?.trim() === "Edit" && !btn.disabled
            );
            editBtn?.click();
        }
    })()`);
    await cdp.waitFor(
        `(() => {
            const tile = document.querySelector('.tile-window[data-plugin-id="app-docs"]');
            const bar = tile?.querySelector(".add-block-bar");
            return Boolean(bar && !bar.hidden && bar.querySelectorAll("button").length > 0);
        })()`,
        "app-docs Edit mode with visible Add block bar"
    );
}

/**
 * Exercises the seeded multi-file ES module + dynamic `import()` external `.nom` block handler
 * end-to-end inside Chromium.
 * @param {{ activeFrameSessions: Set<string>, baseUrl: string, cdp: CdpClient, vaultDir: string }} deps
 */
async function runExternalMultiModuleNomBlockCheck(deps) {
    const { activeFrameSessions, cdp, vaultDir } = deps;
    await ensureAppDocsInEditMode(cdp);

    // Click the Add block button for multi-block-e2e::card.
    await cdp.waitFor(
        `Boolean(document.querySelector('.tile-window[data-plugin-id="app-docs"] .add-block-bar button[data-display-add-block="multi-block-e2e::card"]'))`,
        "multi-block-e2e::card button in Add block bar"
    );
    await cdp.evaluate(`(() => {
        const btn = document.querySelector('.tile-window[data-plugin-id="app-docs"] .add-block-bar button[data-display-add-block="multi-block-e2e::card"]');
        btn?.click();
    })()`);

    // Wait for the sandboxed nom_block iframe to mount in edit mode and type into its textarea.
    const editFrame = await waitForMatchingFrameSession(
        cdp,
        activeFrameSessions,
        `Boolean(document.querySelector("multi-block-e2e-view .mm-card-textarea"))`,
        "multi-block-e2e edit textarea inside sandbox iframe"
    );
    await cdp.evaluateInSession(
        editFrame.sessionId,
        `(() => {
            const area = document.querySelector("multi-block-e2e-view .mm-card-textarea");
            area.value = "MultiModuleLiveValue";
            area.dispatchEvent(new Event("input", { bubbles: true }));
            return true;
        })()`
    );
    await waitForMatchingFrameSession(
        cdp,
        new Set([editFrame.sessionId]),
        `document.querySelector("multi-block-e2e-view .mm-card-textarea")?.dataset?.syncedValue === "MultiModuleLiveValue"`,
        "multi-block-e2e input RPC sync before clicking Done"
    );

    // Click Done on the enclosing editing block card in the host DOM.
    await cdp.evaluate(`(() => {
        const card = document.querySelector('.block-card-editing[data-block-directive="multi-block-e2e::card"]');
        const doneBtn = Array.from(card?.querySelectorAll(".inline-editor-footer button") ?? []).find(
            (btn) => btn.textContent?.trim() === "Done"
        );
        doneBtn?.click();
    })()`);

    // Wait for resting view to mount inside a fresh sandbox iframe and execute dynamic import("./lazy_chunk.js").
    const restingFrame = await waitForMatchingFrameSession(
        cdp,
        activeFrameSessions,
        `(() => {
            const out = document.querySelector("multi-block-e2e-view .mm-card-output")?.textContent ?? "";
            const hasIcon = Boolean(document.querySelector("multi-block-e2e-view svg.mm-check-icon"));
            return out === "LAZY:MultiModuleLiveValue" && hasIcon ? { hasIcon, out } : false;
        })()`,
        "multi-block-e2e resting dynamic import output and nom.createIcon SVG"
    );
    assert.equal(restingFrame.value.out, "LAZY:MultiModuleLiveValue");
    assert.equal(restingFrame.value.hasIcon, true);

    // Verify automatic ResizeObserver -> nom.reportHeight resized the host iframe > 100px.
    await cdp.waitFor(
        `(() => {
            const iframe = document.querySelector('.block-card[data-block-directive="multi-block-e2e::card"] iframe.plugin-sandbox-iframe-nom_block');
            return Boolean(iframe && iframe.getBoundingClientRect().height >= 100);
        })()`,
        "auto-resized nom_block iframe height >= 100px"
    );

    // Verify persisted `.nom` file on disk contains the edited block content.
    const savedOnDisk = listVaultNomFiles(vaultDir).some((filePath) => {
        const text = readFileSync(filePath, "utf8");
        return text.includes("multi-block-e2e::card") && text.includes("MultiModuleLiveValue");
    });
    assert.equal(savedOnDisk, true, "saved .nom document on disk must contain MultiModuleLiveValue");

    // Verify clicking the resting card inside the sandbox iframe opens inline edit mode via nom.onStartEdit.
    await cdp.evaluateInSession(
        restingFrame.sessionId,
        `(() => {
            document.querySelector("multi-block-e2e-view .mm-card-resting")?.click();
            return true;
        })()`
    );
    await cdp.waitFor(
        `Boolean(document.querySelector('.block-card-editing[data-block-directive="multi-block-e2e::card"]'))`,
        "resting iframe click transitioning host block card into inline edit mode"
    );
    // Cancel edit to return to clean state.
    await cdp.evaluate(`(() => {
        const card = document.querySelector('.block-card-editing[data-block-directive="multi-block-e2e::card"]');
        const cancelBtn = Array.from(card?.querySelectorAll(".inline-editor-footer button") ?? []).find(
            (btn) => btn.textContent?.trim() === "Cancel"
        );
        cancelBtn?.click();
    })()`);
}

/**
 * Exercises the real packaged `stratomicon-mermaid-0.1.0.nomp` (`mermaid@12.4.1`) end-to-end
 * inside Stratomicon's strict `<iframe sandbox="allow-scripts">` in headless Chromium.
 * @param {{ activeFrameSessions: Set<string>, baseUrl: string, cdp: CdpClient, vaultDir: string }} deps
 */
async function runExternalMermaidNompCheck(deps) {
    const { activeFrameSessions, baseUrl, cdp, vaultDir } = deps;
    await ensureAppDocsInEditMode(cdp);

    await cdp.waitFor(
        `Boolean(document.querySelector('.tile-window[data-plugin-id="app-docs"] .add-block-bar button[data-display-add-block="stratomicon-mermaid::diagram"]'))`,
        "stratomicon-mermaid::diagram button in Add block bar"
    );
    await cdp.evaluate(`(() => {
        const btn = document.querySelector('.tile-window[data-plugin-id="app-docs"] .add-block-bar button[data-display-add-block="stratomicon-mermaid::diagram"]');
        btn?.click();
    })()`);

    // Wait for editor textarea inside sandbox iframe, enter diagram source, and verify real Mermaid live preview SVG.
    const editFrame = await waitForMatchingFrameSession(
        cdp,
        activeFrameSessions,
        `Boolean(document.querySelector("stratomicon-mermaid-block .mermaid-source-area"))`,
        "stratomicon-mermaid edit textarea inside sandbox iframe"
    );
    await cdp.evaluateInSession(
        editFrame.sessionId,
        `(() => {
            const area = document.querySelector("stratomicon-mermaid-block .mermaid-source-area");
            area.value = "flowchart TD\\n    Alpha[Start] --> Beta[Verified]";
            area.dispatchEvent(new Event("input", { bubbles: true }));
            return true;
        })()`
    );

    const previewSvgCheck = await waitForMatchingFrameSession(
        cdp,
        activeFrameSessions,
        `(() => {
            const host = document.querySelector("stratomicon-mermaid-block .mermaid-block-preview-canvas .mermaid-svg-host");
            const svg = host?.shadowRoot?.querySelector("svg") ?? null;
            if (!svg) return false;
            const text = svg.textContent ?? "";
            const rect = svg.getBoundingClientRect();
            return text.includes("Start") && text.includes("Verified") && rect.height > 20
                ? { height: Math.round(rect.height), width: Math.round(rect.width) }
                : false;
        })()`,
        "real mermaid@12.4.1 live preview SVG inside ShadowRoot",
        20_000
    );
    assert.ok(previewSvgCheck.value.height > 20, "live preview SVG must have positive rendered height");

    // Toggle shell theme while actively editing inside the sandbox iframe and verify the textarea
    // DOM/value stays intact while the sandbox theme and preview SVG re-render cleanly.
    await cdp.evaluate(`document.getElementById("tile-theme-btn")?.click()`);
    await waitForMatchingFrameSession(
        cdp,
        activeFrameSessions,
        `(() => {
            const theme = document.documentElement?.getAttribute("data-theme") ?? "";
            const area = document.querySelector("stratomicon-mermaid-block .mermaid-source-area");
            const svg = document.querySelector("stratomicon-mermaid-block .mermaid-block-preview-canvas .mermaid-svg-host")?.shadowRoot?.querySelector("svg") ?? null;
            return theme === "light" && Boolean(area && area.value.includes("Beta[Verified]") && svg && svg.textContent?.includes("Verified"));
        })()`,
        "stratomicon-mermaid inline editor preserving textarea and preview across dark->light theme toggle",
        15_000
    );
    await cdp.evaluate(`document.getElementById("tile-theme-btn")?.click()`);
    await waitForMatchingFrameSession(
        cdp,
        activeFrameSessions,
        `document.documentElement?.getAttribute("data-theme") === "dark"`,
        "stratomicon-mermaid sandbox theme returning to dark",
        10_000
    );

    // Commit inline edit via Done button.
    await cdp.evaluate(`(() => {
        const card = document.querySelector('.block-card-editing[data-block-directive="stratomicon-mermaid::diagram"]');
        const doneBtn = Array.from(card?.querySelectorAll(".inline-editor-footer button") ?? []).find(
            (btn) => btn.textContent?.trim() === "Done"
        );
        doneBtn?.click();
    })()`);

    // Verify resting view mounts real Mermaid SVG inside ShadowRoot and iframe auto-sizes cleanly.
    const restingFrame = await waitForMatchingFrameSession(
        cdp,
        activeFrameSessions,
        `(() => {
            const resting = document.querySelector("stratomicon-mermaid-block .mermaid-block-resting");
            const host = resting?.querySelector(".mermaid-block-canvas .mermaid-svg-host");
            const svg = host?.shadowRoot?.querySelector("svg") ?? null;
            if (!svg) return false;
            const text = svg.textContent ?? "";
            const rect = svg.getBoundingClientRect();
            const label = resting?.querySelector(".mermaid-block-label")?.textContent?.trim() ?? "";
            return text.includes("Start") && text.includes("Verified") && rect.height > 20
                ? { height: Math.round(rect.height), label, width: Math.round(rect.width) }
                : false;
        })()`,
        "real mermaid@12.4.1 resting SVG inside ShadowRoot",
        20_000
    );
    assert.equal(restingFrame.value.label, "Mermaid", "resting header must show Mermaid badge");
    assert.ok(restingFrame.value.height > 20);

    await cdp.waitFor(
        `(() => {
            const iframe = document.querySelector('.block-card[data-block-directive="stratomicon-mermaid::diagram"] iframe.plugin-sandbox-iframe-nom_block');
            return Boolean(iframe && iframe.getBoundingClientRect().height >= 100);
        })()`,
        "stratomicon-mermaid resting iframe auto-height >= 100px"
    );

    // Verify saved .nom file on disk contains the Mermaid block and diagram source.
    const savedOnDisk = listVaultNomFiles(vaultDir).some((filePath) => {
        const text = readFileSync(filePath, "utf8");
        return text.includes("stratomicon-mermaid::diagram") && text.includes("Alpha[Start] --> Beta[Verified]");
    });
    assert.equal(savedOnDisk, true, "saved .nom file must persist stratomicon-mermaid::diagram source");

    // Verify clicking the resting Mermaid card inside the sandbox iframe re-opens edit mode,
    // typing a draft edit, and pressing Escape inside the iframe cancels cleanly without saving.
    await cdp.evaluateInSession(
        restingFrame.sessionId,
        `(() => {
            document.querySelector("stratomicon-mermaid-block .mermaid-block-resting")?.click();
            return true;
        })()`
    );
    await cdp.waitFor(
        `Boolean(document.querySelector('.block-card-editing[data-block-directive="stratomicon-mermaid::diagram"]'))`,
        "stratomicon-mermaid resting click transitioning host block card into inline edit mode"
    );
    const reopenEditFrame = await waitForMatchingFrameSession(
        cdp,
        activeFrameSessions,
        `Boolean(document.querySelector("stratomicon-mermaid-block .mermaid-source-area"))`,
        "stratomicon-mermaid reopened edit textarea inside sandbox iframe"
    );
    await cdp.evaluateInSession(
        reopenEditFrame.sessionId,
        `(() => {
            const area = document.querySelector("stratomicon-mermaid-block .mermaid-source-area");
            area.value = "flowchart LR\\n    Unsaved[Transient] --> Discard[Gone]";
            area.dispatchEvent(new Event("input", { bubbles: true }));
            area.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));
            return true;
        })()`
    );
    await cdp.waitFor(
        `document.querySelector('.block-card-editing[data-block-directive="stratomicon-mermaid::diagram"]') === null`,
        "Escape inside stratomicon-mermaid sandbox textarea cancelling inline edit"
    );
    const revertedOnDisk = listVaultNomFiles(vaultDir).every(
        (filePath) => !readFileSync(filePath, "utf8").includes("Unsaved[Transient]")
    );
    assert.equal(revertedOnDisk, true, "Escape cancel must never persist transient Mermaid draft edits");

    // Disable stratomicon-mermaid via API and confirm iframe unloads cleanly.
    const disableResp = await fetch(`${baseUrl}/api/plugins/enabled`, {
        body: JSON.stringify({ enabled: false, pluginId: "stratomicon-mermaid" }),
        headers: { "content-type": "application/json" },
        method: "POST",
        signal: AbortSignal.timeout(DEFAULT_COMMAND_TIMEOUT_MS),
    });
    assert.equal(
        disableResp.ok,
        true,
        `disabling stratomicon-mermaid via API must succeed (status=${disableResp.status})`
    );
    await cdp.waitFor(
        `document.querySelector('iframe[data-plugin-id="stratomicon-mermaid"]') === null`,
        "stratomicon-mermaid sandbox iframe teardown on plugin disable"
    );
}

/**
 * Exercises `app-gallery` grid scroll isolation and `@container app-gallery-surface` scaling
 * across wide, short, and compact tiled dimensions in real Chromium.
 * @param {CdpClient} cdp Connected CDP client.
 */
async function runGalleryGridScalingCheck(cdp) {
    await cdp.waitFor(
        `Boolean(document.querySelector('#tile-ribbon-actions button[data-plugin-id="app-gallery"]'))`,
        "app-gallery ribbon launcher button"
    );
    await cdp.evaluate(`(() => {
        document.querySelector('#tile-ribbon-actions button[data-plugin-id="app-gallery"]')?.click();
    })()`);
    await cdp.waitFor(
        `Boolean(document.querySelector('.tile-window[data-plugin-id="app-gallery"] .app-gallery-layout'))`,
        "app-gallery window mount with .app-gallery-layout"
    );

    // Maximize Gallery first and wait for mount's initial async vault refresh to render into DOM
    // (updateRevision >= 2: 1 for synchronous mount + 1 for post-refresh updateItems) so it cannot
    // overwrite the synthetic 48-card stress grid mid-measurement.
    await cdp.evaluate(`(() => {
        document.querySelector('.tile-window[data-plugin-id="app-gallery"] .tile-window-max-btn')?.click();
    })()`);
    await cdp.waitFor(
        `(() => {
            if (document.getElementById("app-shell")?.dataset?.effectiveMode !== "maximized-user") {
                return false;
            }
            const root = document.querySelector('.tile-window[data-plugin-id="app-gallery"] .app-gallery-root');
            const revision = Number(root?.dataset?.updateRevision ?? 0);
            return Number.isFinite(revision) && revision >= 2;
        })()`,
        "maximized Gallery tile and initial vault refresh settlement"
    );
    await cdp.evaluate(`new Promise((resolve) => requestAnimationFrame(() => resolve(true)))`);

    // Populate a 48-card grid using the exact DOM structure from gallery_view.js (without remote src
    // so minimal CI environments lacking OS thumbnailers stay at zero console errors).
    const populated = await cdp.evaluate(`(() => {
        const tile = document.querySelector('.tile-window[data-plugin-id="app-gallery"]');
        const layout = tile?.querySelector('.app-gallery-layout');
        if (!layout) {
            return false;
        }
        for (const emptyEl of layout.querySelectorAll('.app-gallery-empty-state, .skit-empty-state')) {
            emptyEl.remove();
        }
        layout.querySelector('.app-gallery-scroll')?.remove();
        const scroll = document.createElement('div');
        scroll.className = 'app-gallery-scroll';
        const grid = document.createElement('div');
        grid.className = 'app-gallery-grid';
        grid.setAttribute('data-grid-size', 'medium');
        const fragment = document.createDocumentFragment();
        for (let index = 0; index < 48; index += 1) {
            const card = document.createElement('div');
            card.className = 'app-gallery-card';
            card.setAttribute('data-relative-path', 'assets/sample_' + index + '.png');
            const thumb = document.createElement('div');
            thumb.className = 'app-gallery-card-thumb';
            const img = document.createElement('img');
            img.className = 'app-gallery-card-img';
            img.alt = 'sample_' + index + '.png';
            thumb.appendChild(img);
            const footer = document.createElement('div');
            footer.className = 'app-gallery-card-footer';
            const name = document.createElement('div');
            name.className = 'app-gallery-card-name';
            name.textContent = 'sample_' + index + '.png';
            const meta = document.createElement('div');
            meta.className = 'app-gallery-card-meta';
            const badge = document.createElement('span');
            badge.className = 'app-gallery-format-pill';
            badge.textContent = 'PNG';
            const size = document.createElement('span');
            size.textContent = '200 KiB';
            meta.append(badge, size);
            footer.append(name, meta);
            card.append(thumb, footer);
            fragment.appendChild(card);
        }
        grid.appendChild(fragment);
        scroll.appendChild(grid);
        layout.appendChild(scroll);
        return true;
    })()`);
    assert.equal(populated, true, "gallery layout must accept populated 48-card test grid");

    const measureGallery = async () =>
        cdp.evaluate(`(() => {
            const tile = document.querySelector('.tile-window[data-plugin-id="app-gallery"]');
            const root = tile?.querySelector('.app-gallery-root');
            const scroll = tile?.querySelector('.app-gallery-scroll');
            const grid = tile?.querySelector('.app-gallery-grid');
            const count = tile?.querySelector('.app-gallery-bar-count');
            const cards = Array.from(grid?.querySelectorAll('.app-gallery-card') ?? []);
            if (!tile || !root || !scroll || !grid || cards.length === 0) {
                return { ready: false };
            }
            const firstCard = cards[0];
            const firstRect = firstCard.getBoundingClientRect();
            const thumbRect = firstCard.querySelector('.app-gallery-card-thumb').getBoundingClientRect();
            const rootRect = root.getBoundingClientRect();
            const cols = cards.filter((card) => Math.abs(card.getBoundingClientRect().top - firstRect.top) < 2).length;
            scroll.scrollTop = 0;
            scroll.scrollTop = 120;
            const scrolled = scroll.scrollTop > 0;
            scroll.scrollTop = 0;
            return {
                barCountDisplay: count ? getComputedStyle(count).display : '',
                cardFits: firstRect.height <= scroll.clientHeight + 1,
                cardHeight: Math.round(firstRect.height),
                cardWidth: Math.round(firstRect.width),
                cols,
                overflowX: scroll.scrollWidth > scroll.clientWidth + 1,
                ready: true,
                rootHeight: Math.round(rootRect.height),
                rootWidth: Math.round(rootRect.width),
                scrollClientHeight: scroll.clientHeight,
                scrollHeight: scroll.scrollHeight,
                scrolled,
                thumbHeight: Math.round(thumbRect.height),
                thumbWidth: Math.round(thumbRect.width),
            };
        })()`);

    // 1. Wide maximized Gallery tile (1280x820).
    const wide = await measureGallery();
    assert.equal(wide.ready, true, "wide gallery must render populated grid");
    assert.equal(wide.scrolled, true, "wide gallery .app-gallery-scroll must scroll vertically");
    assert.equal(wide.overflowX, false, "wide gallery must not overflow horizontally");
    assert.ok(wide.cols >= 5, `wide gallery expected >= 5 columns, got ${wide.cols}`);
    assert.ok(wide.thumbHeight >= 110, `wide gallery thumb height must stay >= 110px, got ${wide.thumbHeight}`);
    assert.ok(
        Math.abs(wide.thumbWidth / wide.thumbHeight - 4 / 3) < 0.15,
        `wide gallery thumb must preserve 4:3 framing, got ${wide.thumbWidth}x${wide.thumbHeight}`
    );
    assert.equal(wide.cardFits, true, "wide gallery card must fit vertically inside scroll viewport");

    // 2. Short wide Gallery tile (1280x380 -> Screenshot 1 regression check).
    await cdp.send("Emulation.setDeviceMetricsOverride", {
        deviceScaleFactor: 1,
        height: 380,
        mobile: false,
        width: 1280,
    });
    await cdp.waitFor(
        `(() => {
            const root = document.querySelector('.tile-window[data-plugin-id="app-gallery"] .app-gallery-root');
            return Boolean(root && root.getBoundingClientRect().height <= 340);
        })()`,
        "short gallery surface height <= 340px"
    );
    const shortWide = await measureGallery();
    assert.equal(shortWide.scrolled, true, "short gallery must scroll vertically instead of collapsing rows");
    assert.equal(shortWide.overflowX, false, "short gallery must not overflow horizontally");
    assert.ok(
        shortWide.thumbHeight >= 80,
        `short gallery thumbnails must stay clearly visible (>= 80px), got ${shortWide.thumbHeight}`
    );
    assert.ok(
        shortWide.cardWidth < wide.cardWidth,
        `short gallery must scale cards smaller than wide gallery (${shortWide.cardWidth} < ${wide.cardWidth})`
    );
    assert.equal(shortWide.cardFits, true, "short gallery card must fit vertically inside scroll viewport");

    // 3. Compact narrow+short Gallery surface (390x360 -> surface <= 400x320, Screenshot 4 regression check).
    await cdp.evaluate(`(() => {
        document.querySelector('.tile-window[data-plugin-id="app-gallery"] .tile-window-max-btn')?.click();
    })()`);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
        deviceScaleFactor: 1,
        height: 360,
        mobile: false,
        width: 390,
    });
    await cdp.waitFor(
        `(() => {
            const root = document.querySelector('.tile-window[data-plugin-id="app-gallery"] .app-gallery-root');
            return Boolean(root && root.getBoundingClientRect().width <= 400 && root.getBoundingClientRect().height <= 320);
        })()`,
        "compact gallery surface <= 400x320"
    );
    const compact = await measureGallery();
    assert.equal(compact.scrolled, true, "compact gallery tile must scroll vertically");
    assert.equal(compact.overflowX, false, "compact gallery tile must not overflow horizontally");
    assert.ok(
        compact.cols < wide.cols && compact.cols <= 3,
        `compact gallery tile must show fewer columns than wide (${compact.cols} vs ${wide.cols})`
    );
    assert.ok(
        compact.cardWidth < wide.cardWidth,
        `compact gallery cards must scale smaller than wide (${compact.cardWidth} < ${wide.cardWidth})`
    );
    assert.ok(
        compact.thumbHeight >= 72,
        `compact gallery thumbnails must remain visible (>= 72px), got ${compact.thumbHeight}`
    );
    assert.equal(compact.cardFits, true, "compact gallery card must fit vertically inside scroll viewport");
    assert.equal(
        compact.barCountDisplay,
        "none",
        "gallery toolbar count must hide below 400px surface width so controls stay compact"
    );

    // Close Gallery tile and restore desktop viewport before subsequent E2E steps.
    await cdp.evaluate(`(() => {
        document.querySelector('.tile-window[data-plugin-id="app-gallery"] .tile-window-close-btn')?.click();
    })()`);
    await cdp.waitFor(
        `document.querySelector('.tile-window[data-plugin-id="app-gallery"]') === null`,
        "closing Gallery tile after scaling check"
    );
    await cdp.send("Emulation.setDeviceMetricsOverride", {
        deviceScaleFactor: 1,
        height: 820,
        mobile: false,
        width: 1280,
    });
    await cdp.waitFor(
        `document.getElementById("app-shell")?.dataset?.breakpoint === "desktop"`,
        "desktop breakpoint restoration after Gallery scaling check"
    );
}

/**
 * Exercises `app-screenshot` ribbon trigger, Omasnap-style capture overlay, bottom-right timed
 * preview card (`Edit` handoff), and `app-media` non-destructive annotation + sibling PNG save.
 * @param {CdpClient} cdp Connected CDP page client.
 * @param {string} vaultDir Temporary vault root on disk.
 */
async function runScreenshotAndAnnotationCheck(cdp, vaultDir) {
    const ribbonSelector =
        '#tile-ribbon-actions button[data-plugin-id="app-screenshot"][data-ribbon-action-id="capture"]';
    await cdp.waitFor(
        `Boolean(document.querySelector('${ribbonSelector}'))`,
        "app-screenshot ribbon action button"
    );

    // 1. Open selection overlay from Ribbon action and capture full window.
    await cdp.evaluate(`(() => {
        document.querySelector('${ribbonSelector}')?.click();
    })()`);
    await cdp.waitFor(
        `Boolean(document.querySelector('.app-screenshot-overlay .app-screenshot-bar button[data-action="full-window"]'))`,
        "app-screenshot selection overlay and full-window action"
    );
    await cdp.evaluate(`(() => {
        document.querySelector('.app-screenshot-overlay button[data-action="full-window"]')?.click();
    })()`);

    // 2. Verify bottom-right timed preview card appears with valid image and Edit button.
    await cdp.waitFor(
        `(() => {
            const card = document.querySelector('.app-screenshot-preview-host .app-screenshot-preview-card');
            const editBtn = card?.querySelector('button[data-action="edit"]');
            const img = card?.querySelector('.app-screenshot-preview-thumb');
            return Boolean(card && editBtn && !editBtn.disabled && img && img.getAttribute('src'));
        })()`,
        "bottom-right timed screenshot preview card with enabled Edit button"
    );

    const screenshotsDir = path.join(vaultDir, "Screenshots");
    const savedBeforeAnnotate = existsSync(screenshotsDir)
        ? readdirSync(screenshotsDir).filter((name) => name.endsWith(".png"))
        : [];
    assert.equal(
        savedBeforeAnnotate.length,
        1,
        `expected 1 saved PNG screenshot in Screenshots/, got ${JSON.stringify(savedBeforeAnnotate)}`
    );
    const originalFileName = savedBeforeAnnotate[0];
    const originalBytes = readFileSync(path.join(screenshotsDir, originalFileName));
    assert.equal(
        originalBytes.length > 8 &&
            originalBytes[0] === 0x89 &&
            originalBytes[1] === 0x50 &&
            originalBytes[2] === 0x4e &&
            originalBytes[3] === 0x47,
        true,
        "saved screenshot on disk must start with canonical PNG signature"
    );

    // 3. Click Edit on preview card -> app-media:viewer opens directly in annotation mode.
    await cdp.evaluate(`(() => {
        document.querySelector('.app-screenshot-preview-host button[data-action="edit"]')?.click();
    })()`);
    await cdp.waitFor(
        `(() => {
            const tile = document.querySelector('.tile-window[data-plugin-id="app-media"]');
            const canvas = tile?.querySelector('.media-annotator-canvas');
            const toolbarHost = tile?.querySelector('.media-annotator-toolbar-host');
            return Boolean(
                document.querySelector('.app-screenshot-preview-host') === null &&
                tile &&
                canvas &&
                toolbarHost &&
                !toolbarHost.hidden
            );
        })()`,
        "app-media viewer opening directly in annotation mode from preview Edit button"
    );

    // 4. Draw one arrow on the annotation canvas and save sibling annotated PNG copy.
    await cdp.evaluate(`(() => {
        const canvas = document.querySelector('.tile-window[data-plugin-id="app-media"] .media-annotator-canvas');
        const rect = canvas.getBoundingClientRect();
        const startX = rect.left + Math.max(10, Math.round(rect.width * 0.2));
        const startY = rect.top + Math.max(10, Math.round(rect.height * 0.2));
        const endX = rect.left + Math.max(40, Math.round(rect.width * 0.7));
        const endY = rect.top + Math.max(40, Math.round(rect.height * 0.7));
        canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: startX, clientY: startY, pointerId: 1 }));
        canvas.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, button: 0, clientX: endX, clientY: endY, pointerId: 1 }));
        canvas.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: endX, clientY: endY, pointerId: 1 }));
    })()`);
    await cdp.waitFor(
        `(() => {
            const undoBtn = document.querySelector('.tile-window[data-plugin-id="app-media"] button[data-action="annotate-undo"]');
            return Boolean(undoBtn && !undoBtn.disabled);
        })()`,
        "annotation undo button enabled after drawing arrow"
    );

    await cdp.evaluate(`(() => {
        document.querySelector('.tile-window[data-plugin-id="app-media"] button[data-action="annotate-save-copy"]')?.click();
    })()`);
    const expectedAnnotatedName = `${originalFileName.slice(0, -4)}-annotated.png`;
    await cdp.waitFor(
        `(() => {
            const toasts = Array.from(document.querySelectorAll('.tile-toast'));
            return toasts.some((node) => (node.textContent || '').includes('-annotated.png'));
        })()`,
        "annotated copy saved toast confirmation"
    );

    const savedAfterAnnotate = readdirSync(screenshotsDir).filter((name) => name.endsWith(".png"));
    assert.equal(
        savedAfterAnnotate.includes(originalFileName),
        true,
        "original screenshot must remain untouched beside annotated copy"
    );
    assert.equal(
        savedAfterAnnotate.includes(expectedAnnotatedName),
        true,
        `expected sibling annotated PNG ${expectedAnnotatedName} in Screenshots/, got ${JSON.stringify(savedAfterAnnotate)}`
    );
    const annotatedBytes = readFileSync(path.join(screenshotsDir, expectedAnnotatedName));
    assert.equal(
        annotatedBytes.length > 8 &&
            annotatedBytes[0] === 0x89 &&
            annotatedBytes[1] === 0x50 &&
            annotatedBytes[2] === 0x4e &&
            annotatedBytes[3] === 0x47,
        true,
        "annotated sibling file on disk must start with canonical PNG signature"
    );

    // 5. Exit annotate mode and close Media viewer tile cleanly before subsequent checks.
    await cdp.evaluate(`(() => {
        document.querySelector('.tile-window[data-plugin-id="app-media"] button[data-action="annotate-done"]')?.click();
        document.querySelector('.tile-window[data-plugin-id="app-media"] .tile-window-close-btn')?.click();
    })()`);
    await cdp.waitFor(
        `document.querySelector('.tile-window[data-plugin-id="app-media"]') === null`,
        "closing app-media viewer tile after annotation E2E check"
    );
}

/**
 * Parses a positive integer environment variable with a safe default fallback.
 * @param {string} name Environment variable name.
 * @param {number} fallback Default value when unset or invalid.
 * @returns {number}
 */
function parsePositiveIntEnv(name, fallback) {
    const raw = process.env[name];
    if (typeof raw !== "string" || !/^[1-9][0-9]*$/.test(raw.trim())) {
        return fallback;
    }
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Checks whether a path points to an executable file on the current OS.
 * @param {string} candidate File path to probe.
 * @returns {boolean}
 */
function isExecutableFile(candidate) {
    if (!existsSync(candidate)) {
        return false;
    }
    if (process.platform === "win32") {
        return true;
    }
    try {
        accessSync(candidate, fsConstants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/**
 * Resolves the local Chromium executable path (checking env override, `$PATH` on Linux, and standard locations).
 * @returns {string}
 */
function resolveChromiumBinary() {
    const envBin = process.env.STRATOMICON_CHROMIUM_BIN?.trim();
    if (envBin) {
        if (isExecutableFile(envBin)) {
            return envBin;
        }
        if (!envBin.includes("/") && !envBin.includes("\\")) {
            const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
            for (const dir of pathEntries) {
                const candidate = path.join(dir, envBin);
                if (isExecutableFile(candidate)) {
                    return candidate;
                }
            }
        }
    }
    if (process.platform !== "win32") {
        const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
        for (const binName of LINUX_CHROMIUM_BIN_NAMES) {
            for (const dir of pathEntries) {
                const candidate = path.join(dir, binName);
                if (isExecutableFile(candidate)) {
                    return candidate;
                }
            }
        }
    }
    for (const candidate of CHROMIUM_CANDIDATES) {
        if (isExecutableFile(candidate)) {
            return candidate;
        }
    }
    throw new Error(
        "No Chromium executable found (set STRATOMICON_CHROMIUM_BIN or install chromium)."
    );
}

/**
 * Terminates a spawned child process (and its full Windows process tree via `taskkill /T /F /PID`).
 * @param {import("node:child_process").ChildProcess | null} childProcess Child process.
 */
async function stopProcess(childProcess) {
    if (hasProcessExited(childProcess)) {
        return;
    }
    if (process.platform === "win32" && typeof childProcess.pid === "number") {
        await new Promise((resolve) => {
            let settled = false;
            const finish = () => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timerId);
                    resolve(undefined);
                }
            };
            const killer = spawn("taskkill", ["/T", "/F", "/PID", String(childProcess.pid)], {
                stdio: "ignore",
                windowsHide: true,
            });
            const timerId = setTimeout(() => {
                try {
                    killer.kill();
                } catch {
                    // Ignore timeout cleanup errors.
                }
                finish();
            }, TASKKILL_TIMEOUT_MS);
            killer.once("error", finish);
            killer.once("exit", finish);
        });
        const exitedAfterTaskkill = await waitForProcessExit(childProcess, PROCESS_KILL_TIMEOUT_MS);
        if (exitedAfterTaskkill || hasProcessExited(childProcess)) {
            return;
        }
    }
    try {
        childProcess.kill("SIGTERM");
    } catch {
        return;
    }
    const exited = await waitForProcessExit(childProcess, PROCESS_STOP_TIMEOUT_MS);
    if (!exited && !hasProcessExited(childProcess)) {
        try {
            childProcess.kill("SIGKILL");
        } catch {
            return;
        }
        await waitForProcessExit(childProcess, PROCESS_KILL_TIMEOUT_MS);
    }
}

/**
 * Waits for Chromium started with `--remote-debugging-port=0` to announce its ephemeral DevTools
 * WebSocket port on stderr.
 * @param {import("node:child_process").ChildProcess} childProcess Spawned Chromium process.
 * @param {string[]} stderrChunks Captured stderr chunks array.
 * @param {{ signal?: AbortSignal | null, spawnError?: () => Error | null, timeoutMs?: number }} [options]
 * @returns {Promise<number>}
 */
async function waitForChromiumDevToolsPort(childProcess, stderrChunks, options = {}) {
    const {
        signal = null,
        spawnError = null,
        timeoutMs = DEFAULT_STEP_TIMEOUT_MS,
    } = options;
    const extractPort = () => {
        const match = DEVTOOLS_LISTENING_PATTERN.exec(stderrChunks.join(""));
        if (!match) {
            return null;
        }
        const parsedPort = Number.parseInt(match[2], 10);
        return Number.isSafeInteger(parsedPort) && parsedPort > 0 ? parsedPort : null;
    };
    const immediatePort = extractPort();
    if (immediatePort !== null) {
        return immediatePort;
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
            clearTimeout(timerId);
            childProcess.stderr?.off("data", onData);
            childProcess.off("exit", onExit);
            childProcess.off("error", onError);
            signal?.removeEventListener("abort", onAbort);
        };
        const succeed = (port) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            resolve(port);
        };
        const fail = (error) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            reject(error);
        };
        const onData = () => {
            const port = extractPort();
            if (port !== null) {
                succeed(port);
            }
        };
        const onExit = (code, exitSignal) => {
            const port = extractPort();
            if (port !== null) {
                succeed(port);
                return;
            }
            fail(
                new Error(
                    `chromium exited early (code=${String(code)}, signal=${String(exitSignal)}) before printing DevTools port.`
                )
            );
        };
        const onError = (error) => {
            fail(new Error(`chromium failed to spawn: ${error.message}`));
        };
        const onAbort = () => {
            fail(new Error("Aborted while waiting for Chromium DevTools port."));
        };
        const timerId = setTimeout(() => {
            fail(new Error(`Timed out waiting for Chromium DevTools listening port after ${timeoutMs}ms.`));
        }, timeoutMs);

        if (signal?.aborted) {
            onAbort();
            return;
        }
        const existingError = spawnError ? spawnError() : null;
        if (existingError) {
            onError(existingError);
            return;
        }
        if (hasProcessExited(childProcess)) {
            onExit(childProcess.exitCode, childProcess.signalCode);
            return;
        }
        childProcess.stderr?.on("data", onData);
        childProcess.once("exit", onExit);
        childProcess.once("error", onError);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * Polls Chromium's DevTools `/json/list` endpoint until a page target with a WebSocket debugger URL
 * is ready, or until the process fails/exits, the run aborts, or the deadline expires.
 * @param {string} url Chromium `/json/list` URL.
 * @param {{ childProcess?: import("node:child_process").ChildProcess | null, signal?: AbortSignal | null, spawnError?: () => Error | null, timeoutMs?: number }} [options]
 * @returns {Promise<{ type: string, webSocketDebuggerUrl: string }>}
 */
async function waitForCdpPageTarget(url, options = {}) {
    const {
        childProcess = null,
        signal = null,
        spawnError = null,
        timeoutMs = DEFAULT_STEP_TIMEOUT_MS,
    } = options;
    const deadline = Date.now() + timeoutMs;
    let lastTargetsCount = 0;
    while (Date.now() < deadline) {
        if (signal?.aborted) {
            throw new Error(`Aborted while waiting for Chromium CDP page target at ${url}`);
        }
        const earlySpawnError = spawnError ? spawnError() : null;
        if (earlySpawnError) {
            throw new Error(
                `chromium failed to spawn while waiting for ${url}: ${earlySpawnError.message}`
            );
        }
        if (childProcess && hasProcessExited(childProcess)) {
            throw new Error(
                `chromium exited early (code=${String(childProcess.exitCode)}, signal=${String(childProcess.signalCode)}) while waiting for ${url}`
            );
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
            break;
        }
        const fetchTimeoutMs = Math.min(DEFAULT_HTTP_FETCH_TIMEOUT_MS, remainingMs);
        const requestSignal = signal
            ? AbortSignal.any([signal, AbortSignal.timeout(fetchTimeoutMs)])
            : AbortSignal.timeout(fetchTimeoutMs);
        try {
            const response = await fetch(url, { signal: requestSignal });
            if (response.ok) {
                const targets = await response.json();
                if (Array.isArray(targets)) {
                    lastTargetsCount = targets.length;
                    const pageTarget = targets.find(
                        (target) => target && target.type === "page" && target.webSocketDebuggerUrl
                    );
                    if (pageTarget) {
                        return pageTarget;
                    }
                }
            }
        } catch {
            if (signal?.aborted) {
                throw new Error(`Aborted while waiting for Chromium CDP page target at ${url}`);
            }
            // Wait for Chromium DevTools page target startup.
        }
        await delayMs(HTTP_POLL_INTERVAL_MS, signal);
    }
    throw new Error(
        `Timed out waiting for a Chromium CDP page target at ${url} (lastTargetsCount=${lastTargetsCount})`
    );
}

/**
 * Polls an HTTP endpoint until it returns HTTP 200, its owning process exits early, or it times out.
 * @param {string} url Target URL.
 * @param {{ childProcess?: import("node:child_process").ChildProcess | null, label?: string, signal?: AbortSignal | null, spawnError?: () => Error | null, timeoutMs?: number }} [options]
 */
async function waitForHttpOk(url, options = {}) {
    const {
        childProcess = null,
        label = "service",
        signal = null,
        spawnError = null,
        timeoutMs = DEFAULT_STEP_TIMEOUT_MS,
    } = options;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (signal?.aborted) {
            throw new Error(`Aborted while waiting for ${url}`);
        }
        const earlySpawnError = spawnError ? spawnError() : null;
        if (earlySpawnError) {
            throw new Error(
                `${label} failed to spawn while waiting for ${url}: ${earlySpawnError.message}`
            );
        }
        if (childProcess && hasProcessExited(childProcess)) {
            throw new Error(
                `${label} exited early (code=${String(childProcess.exitCode)}, signal=${String(childProcess.signalCode)}) while waiting for ${url}`
            );
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
            break;
        }
        const fetchTimeoutMs = Math.min(DEFAULT_HTTP_FETCH_TIMEOUT_MS, remainingMs);
        const requestSignal = signal
            ? AbortSignal.any([signal, AbortSignal.timeout(fetchTimeoutMs)])
            : AbortSignal.timeout(fetchTimeoutMs);
        try {
            const response = await fetch(url, { signal: requestSignal });
            if (response.ok) {
                return response;
            }
        } catch {
            if (signal?.aborted) {
                throw new Error(`Aborted while waiting for ${url}`);
            }
            // Wait for service startup.
        }
        await delayMs(HTTP_POLL_INTERVAL_MS, signal);
    }
    throw new Error(`Timed out waiting for ${url}`);
}

/**
 * Waits for a child process to emit `exit` within `timeoutMs`.
 * @param {import("node:child_process").ChildProcess} childProcess Child process.
 * @param {number} timeoutMs Maximum wait duration in milliseconds.
 * @returns {Promise<boolean>}
 */
async function waitForProcessExit(childProcess, timeoutMs) {
    if (hasProcessExited(childProcess)) {
        return true;
    }
    const controller = new AbortController();
    const timerId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        await once(childProcess, "exit", { signal: controller.signal });
        return true;
    } catch {
        return hasProcessExited(childProcess);
    } finally {
        clearTimeout(timerId);
    }
}

main().catch((error) => {
    process.stderr.write(`[e2e FAIL] ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
});
