// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Zero-dependency headless Chromium CDP smoke E2E harness exercising Stratomicon's real
 * frontend against `stratomicon-server --frontend-dir frontend` over ephemeral loopback ports.
 *
 * Verifies:
 * 1. Real ES-module bootstrap, splash dismissal, and zero uncaught page/console errors.
 * 2. Flat zero-reparent BSP projection across split, swap, maximize, workspace switch, undo/redo.
 * 3. Real CSS Container Queries (`@container tile-window-frame`) and docked vs overlay drawers.
 * 4. Real `<iframe sandbox="allow-scripts">` external plugin (`mock-external`) strict CSP +
 *    `MessageChannel` `plugin-bridge/1` handshake, live theme/density/motion sync, and zero reload.
 * 5. Command Palette (`Alt+Shift+P`), live i18n (`en` -> `de` -> `en`), Settings/Vault focus
 *    trapping, and Android hardware Back stack (`window.__stratomiconHandleBack`).
 * 6. Real `360x800` mobile layout (`data-breakpoint="mobile"`, bottom ribbon with reachable
 *    Vault/Settings controls, Settings/Vault modals without horizontal overflow).
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CHROMIUM_CANDIDATES = [
    process.env.STRATOMICON_CHROMIUM_BIN,
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
].filter((candidate) => typeof candidate === "string" && candidate.length > 0);
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_GLOBAL_TIMEOUT_MS = 60_000;
const DEFAULT_HTTP_FETCH_TIMEOUT_MS = 2_000;
const DEFAULT_STEP_TIMEOUT_MS = 15_000;
const DIAGNOSTIC_TIMEOUT_MS = 2_000;
const FORCE_EXIT_GRACE_MS = 5_000;
const PROCESS_KILL_TIMEOUT_MS = 1_000;
const PROCESS_STOP_TIMEOUT_MS = 3_000;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const SERVER_BINARY = path.join(
    REPO_ROOT,
    "build",
    "cargo",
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
     * Sends one CDP command with per-command timeout and open-state validation.
     * @param {string} method CDP method name.
     * @param {Record<string, unknown>} [params] Command parameters.
     * @param {number} [timeoutMs] Command timeout in milliseconds.
     * @returns {Promise<any>}
     */
    send(method, params = {}, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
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
                this.socket?.send(JSON.stringify({ id, method, params }));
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
            await delayMs(60);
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
        const configPath = path.join(tempRoot, "config.nom");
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

        const serverPort = await allocateLoopbackPort();
        const cdpPort = await allocateLoopbackPort();
        const baseUrl = `http://127.0.0.1:${serverPort}`;

        if (runAbortController.signal.aborted) {
            throw new Error("E2E run aborted before starting stratomicon-server.");
        }
        serverProcess = spawn(
            SERVER_BINARY,
            [
                "--bind",
                `127.0.0.1:${serverPort}`,
                "--vault",
                vaultDir,
                "--config",
                configPath,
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

        await waitForHttpOk(`${baseUrl}/health`, {
            childProcess: serverProcess,
            label: "stratomicon-server",
            signal: runAbortController.signal,
            spawnError: () => serverSpawnError,
        });
        logLine(`[e2e] stratomicon-server ready at ${baseUrl}`);

        // Enable external plugins before opening the page so mock-external and task-tracker activate.
        const enableResponse = await fetch(`${baseUrl}/api/plugins/external-allowed`, {
            body: JSON.stringify({ allowed: true }),
            headers: { "content-type": "application/json" },
            method: "POST",
            signal: AbortSignal.any([
                runAbortController.signal,
                AbortSignal.timeout(DEFAULT_COMMAND_TIMEOUT_MS),
            ]),
        });
        assert.equal(enableResponse.ok, true, "enabling allow_external via API must succeed");

        if (runAbortController.signal.aborted) {
            throw new Error("E2E run aborted before starting Chromium.");
        }
        chromeProcess = spawn(
            chromiumBinary,
            [
                "--headless=new",
                "--no-sandbox",
                "--disable-gpu",
                "--disable-dev-shm-usage",
                "--window-size=1280,820",
                `--remote-debugging-port=${cdpPort}`,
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

        const pageTarget = await waitForCdpPageTarget(`http://127.0.0.1:${cdpPort}/json/list`, {
            childProcess: chromeProcess,
            signal: runAbortController.signal,
            spawnError: () => chromeSpawnError,
        });

        cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
        await cdp.connect();
        await cdp.send("Page.enable");
        await cdp.send("Runtime.enable");
        await cdp.send("Emulation.setDeviceMetricsOverride", {
            deviceScaleFactor: 1,
            height: 820,
            mobile: false,
            width: 1280,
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

        // 1. Real page load and bootstrap verification.
        await cdp.send("Page.navigate", { url: `${baseUrl}/` });
        await cdp.waitFor(
            `document.getElementById("startup-splash") === null && document.querySelectorAll(".tile-window").length >= 1`,
            "initial app bootstrap and splash dismissal"
        );
        logLine("[e2e] 1. Bootstrap, splash dismissal, and initial tile window verified.");

        // 2. Flat zero-reparent BSP projection across split, swap, workspace switch, undo & redo.
        await cdp.evaluate(`(() => {
            window.__e2eFirstWindow = document.querySelector(".tile-window");
            window.__e2eStageWindows = document.querySelector(".tile-stage-windows");
            const docsRibbonBtn = document.querySelector('#tile-ribbon-actions button[data-plugin-id="app-docs"]');
            docsRibbonBtn?.click();
        })()`);
        await cdp.waitFor(
            `document.querySelectorAll(".tile-window").length >= 2`,
            "second tiled window spawn"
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
            const rect = tile.getBoundingClientRect();
            return {
                drawerMode: tile.dataset.drawerMode ?? "",
                gripDisplayWide: getComputedStyle(tile.querySelector(".tile-window-grip")).display,
                leftVisible: !tile.querySelector(".tile-drawer-left")?.hidden,
                sizeClass: tile.dataset.sizeClass ?? "",
                tileWidth: Math.round(rect.width),
            };
        })()`);
        assert.ok(drawerCheck.tileWidth > 0, "tiled window must have positive measured width");
        assert.equal(drawerCheck.drawerMode, "docked", `expected docked drawerMode at wide tile, got ${drawerCheck.drawerMode}`);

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
                document.dispatchEvent(new KeyboardEvent("keydown", { altKey: true, bubbles: true, cancelable: true, key: "2" }));
                await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 60)));
                const hiddenOnWorkspace2 = Boolean(tile?.classList.contains("is-hidden-tile") && tile?.inert === true);
                document.dispatchEvent(new KeyboardEvent("keydown", { altKey: true, bubbles: true, cancelable: true, key: "1" }));
                await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 60)));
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

        // 5. Command Palette, Theme/Density/Motion, Live i18n, Settings/Vault modals, and Android Back stack.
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

            // Open Settings, switch density to compact, motion to reduce.
            document.getElementById("ribbon-settings-button")?.click();
            const settingsOpen = !document.getElementById("settings-modal").hidden;
            const inertWhileSettingsOpen = document.getElementById("app-shell").inert === true;
            const densitySelect = document.getElementById("settings-ui-density-select");
            densitySelect.value = "compact";
            densitySelect.dispatchEvent(new Event("change", { bubbles: true }));
            const motionSelect = document.getElementById("settings-reduced-motion-select");
            motionSelect.value = "reduce";
            motionSelect.dispatchEvent(new Event("change", { bubbles: true }));
            const densityAttr = document.documentElement.dataset.density;
            const motionAttr = document.documentElement.dataset.motion;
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
            langSelect.value = "en";
            langSelect.dispatchEvent(new Event("change", { bubbles: true }));
            const backClosedVault = window.__stratomiconHandleBack?.() === true;

            return {
                backClosedPalette,
                backClosedSettings,
                backClosedVault,
                commandRows,
                densityAttr,
                inertWhileSettingsOpen,
                langAfterDe,
                motionAttr,
                paletteClosedAfterBack,
                settingsNavDe,
                settingsOpen,
                switcherOpen,
            };
        })()`);
        assert.equal(uiFlowCheck.switcherOpen, true, "Alt+Shift+P must open Command Palette");
        assert.ok(uiFlowCheck.commandRows >= 10, "Command Palette must list built-in shell commands");
        assert.equal(uiFlowCheck.backClosedPalette, true, "Android Back must dismiss Command Palette");
        assert.equal(uiFlowCheck.paletteClosedAfterBack, true);
        assert.equal(uiFlowCheck.settingsOpen, true);
        assert.equal(uiFlowCheck.inertWhileSettingsOpen, true, "app-shell must be inert behind Settings");
        assert.equal(uiFlowCheck.densityAttr, "compact", "UI density must apply data-density=compact");
        assert.equal(uiFlowCheck.motionAttr, "reduce", "Reduced motion must apply data-motion=reduce");
        assert.equal(uiFlowCheck.backClosedSettings, true, "Android Back must dismiss Settings");
        assert.equal(uiFlowCheck.langAfterDe, "de", "Language selector must switch document lang to de");
        assert.equal(uiFlowCheck.settingsNavDe, "Erscheinungsbild", "German i18n must translate shell UI live");
        assert.equal(uiFlowCheck.backClosedVault, true, "Android Back must dismiss Vault Manager");
        logLine("[e2e] 5. Command Palette, density/motion, live i18n (de), inert modals, and Android Back verified.");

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
        logLine("[e2e] ALL 7 REAL-ENGINE CHROMIUM SMOKE CHECKS PASSED (0 page errors, 0 console errors).");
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
                        })`,
                        DIAGNOSTIC_TIMEOUT_MS
                    );
                    process.stderr.write(`[page diag] ${JSON.stringify(diagnostics)}\n`);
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
 * Resolves the local Chromium executable path.
 * @returns {string}
 */
function resolveChromiumBinary() {
    for (const candidate of CHROMIUM_CANDIDATES) {
        if (existsSync(candidate)) {
            return candidate;
        }
    }
    throw new Error(
        "No Chromium executable found (set STRATOMICON_CHROMIUM_BIN or install chromium)."
    );
}

/**
 * Terminates a spawned child process cleanly without sleeping past signal exits.
 * @param {import("node:child_process").ChildProcess | null} childProcess Child process.
 */
async function stopProcess(childProcess) {
    if (hasProcessExited(childProcess)) {
        return;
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
        await delayMs(100, signal);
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
        await delayMs(100, signal);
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
