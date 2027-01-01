// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Tests for the 4-tier `WindowShell` and Tile App Shell presentation modes:
 * `normal`, `pane-full`, `app-fullscreen`, and `os-fullscreen` across zero-reparent DOM
 * projection, drawer suppression/restoration, mode history (`Escape` returns to previous mode),
 * Tauri IPC and browser DOM fullscreen fallback, external OS exit resync, and sandbox parity.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createShellHost } from "../../frontend/shell/host.js";
import { createSandboxWindowController } from "../../frontend/plugin-host/sandbox_window_shell.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

function createTestHost(t, options = {}) {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    globalObject.innerWidth = 1440;
    globalObject.innerHeight = 900;

    let windowStateHandler = null;
    const fullscreenCalls = [];
    let currentOsFullscreen = false;

    const desktopAvailable = options.desktopAvailable !== false;
    const transport = createSkeletonTransport({
        getPlatformCapabilities: async () => ({
            externalOpenSupported: true,
            fileChooserSupported: true,
            folderPickerSupported: true,
            iosArchitectedUntested: true,
            platform: desktopAvailable ? "linux" : "browser",
            revealInExplorerSupported: true,
            vaultWatcherSupported: desktopAvailable,
        }),
        getWindowState: async () => ({
            available: desktopAvailable,
            decorated: !desktopAvailable,
            frameMode: desktopAvailable ? "custom" : "native",
            fullscreen: currentOsFullscreen,
            maximized: false,
            platform: desktopAvailable ? "linux" : "browser",
        }),
        kind: desktopAvailable ? "tauri" : "http",
        setWindowFullscreen: async (fullscreen) => {
            fullscreenCalls.push(Boolean(fullscreen));
            if (options.asyncOsFullscreen !== true) {
                currentOsFullscreen = Boolean(fullscreen);
            }
            return {
                available: desktopAvailable,
                decorated: !desktopAvailable,
                frameMode: desktopAvailable ? "custom" : "native",
                fullscreen: currentOsFullscreen,
                maximized: false,
                platform: desktopAvailable ? "linux" : "browser",
            };
        },
        subscribeWindowStateChanged: (handler) => {
            windowStateHandler = handler;
            return () => {
                windowStateHandler = null;
            };
        },
    });

    const host = createShellHost({
        documentObject,
        globalObject,
        sessionStateDebounceMs: 10,
    });
    t.after(() => host.dispose());

    return {
        documentObject,
        emitOsWindowState: (fullscreen) => {
            currentOsFullscreen = Boolean(fullscreen);
            windowStateHandler?.({
                available: desktopAvailable,
                decorated: !desktopAvailable,
                frameMode: desktopAvailable ? "custom" : "native",
                fullscreen: currentOsFullscreen,
                maximized: false,
                platform: desktopAvailable ? "linux" : "browser",
            });
        },
        fullscreenCalls,
        globalObject,
        host,
        transport,
    };
}

function registerDemoWindowType(host, onMount) {
    host.workspaceStore.registerWindowType({
        default: true,
        icon: "image",
        id: "demo:viewer",
        mount: onMount,
        order: 10,
        pluginId: "demo",
        title: "Demo viewer",
        windowMode: "multi",
    });
}

test("4-tier presentation modes preserve zero-reparent DOM, drawer state, and previous-mode Escape", async (t) => {
    const { documentObject, emitOsWindowState, fullscreenCalls, host, transport } =
        createTestHost(t);
    await host.bootstrap(transport);

    const mounted = [];
    registerDemoWindowType(host, (windowContext) => {
        const markerNode = documentObject.createElement("div");
        markerNode.className = "demo-persistent-marker";
        windowContext.container.appendChild(markerNode);

        let drawerMounted = 0;
        windowContext.windowShell.registerDrawerView("right", {
            default: true,
            icon: "info",
            id: "inspector",
            mount: (drawerContainer) => {
                drawerMounted += 1;
                const label = documentObject.createElement("span");
                label.textContent = "Inspector";
                drawerContainer.appendChild(label);
            },
            title: "Inspector",
        });
        windowContext.windowShell.setDrawerOpen("right", true);

        const transitions = [];
        windowContext.windowShell.onPresentationModeChange((detail) => {
            transitions.push(`${detail.previousMode}->${detail.mode}`);
        });

        mounted.push({
            getDrawerMountedCount: () => drawerMounted,
            markerNode,
            transitions,
            windowId: windowContext.windowId,
            windowShell: windowContext.windowShell,
        });
    });

    const firstRecord = host.workspaceStore.spawnWindow("demo:viewer");
    const secondRecord = host.workspaceStore.spawnWindow("demo:viewer");
    assert.ok(firstRecord);
    assert.ok(secondRecord);
    await flushMicrotasks();

    const first = mounted.find((entry) => entry.windowId === firstRecord.windowId);
    const second = mounted.find((entry) => entry.windowId === secondRecord.windowId);
    assert.ok(first);
    assert.ok(second);

    const firstTile = documentObject.querySelector(`[data-window-id="${first.windowId}"]`);
    const secondTile = documentObject.querySelector(`[data-window-id="${second.windowId}"]`);
    const appShell = documentObject.getElementById("app-shell");
    assert.ok(firstTile);
    assert.ok(secondTile);
    assert.ok(appShell);

    const rightDrawer = firstTile.querySelector(".tile-drawer-right");
    assert.ok(rightDrawer);
    assert.equal(rightDrawer.hidden, false, "right drawer starts open in normal mode");
    assert.equal(first.windowShell.getPresentationMode(), "normal");
    assert.equal(first.windowShell.getMetrics().presentationMode, "normal");

    // Mode 1 -> Mode 2 (`pane-full`): drawers hide, sibling stays visible, shell exit button active.
    assert.equal(await first.windowShell.setPresentationMode("pane-full"), "pane-full");
    assert.equal(firstTile.dataset.presentationMode, "pane-full");
    assert.equal(appShell.dataset.presentationFullscreen, "none");
    assert.equal(rightDrawer.hidden, true, "pane-full hides window drawers without destroying them");
    assert.equal(
        secondTile.classList.contains("is-hidden-tile"),
        false,
        "pane-full keeps sibling tiles visible"
    );
    const exitZone = firstTile.querySelector(".tile-window-presentation-exit-zone");
    assert.ok(exitZone);
    assert.equal(exitZone.hidden, false, "shell exit control shown when plugin does not suppress it");

    // Mode 2 -> Mode 4 (`os-fullscreen`): covers app shell, hides sibling, invokes Tauri fullscreen.
    assert.equal(await first.windowShell.setPresentationMode("os-fullscreen"), "os-fullscreen");
    assert.equal(firstTile.dataset.presentationMode, "os-fullscreen");
    assert.equal(appShell.dataset.presentationFullscreen, "os-fullscreen");
    assert.equal(
        secondTile.classList.contains("is-hidden-tile"),
        true,
        "os-fullscreen hides sibling tiles"
    );
    assert.deepEqual(fullscreenCalls, [true]);

    // Zero-reparent invariant: markerNode is still the exact same DOM node instance inside container.
    assert.ok(
        firstTile.querySelector(".demo-persistent-marker") === first.markerNode,
        "presentation mode transitions must never reparent mounted plugin DOM"
    );

    // External OS fullscreen exit (e.g. WM shortcut) returns to the previous mode (`pane-full`).
    emitOsWindowState(false);
    await flushMicrotasks();
    assert.equal(first.windowShell.getPresentationMode(), "pane-full");
    assert.equal(appShell.dataset.presentationFullscreen, "none");
    assert.equal(firstTile.dataset.presentationMode, "pane-full");

    // Escape from `pane-full` returns to `normal` and restores the right drawer without remounting it.
    let escapePrevented = false;
    documentObject.dispatchEvent({
        defaultPrevented: false,
        isComposing: false,
        key: "Escape",
        preventDefault() {
            escapePrevented = true;
        },
        target: firstTile,
        type: "keydown",
    });
    await flushMicrotasks();
    assert.equal(escapePrevented, true, "Escape must be consumed when exiting presentation mode");
    assert.equal(first.windowShell.getPresentationMode(), "normal");
    assert.equal(rightDrawer.hidden, false, "returning to normal restores previously open drawer");
    assert.equal(first.getDrawerMountedCount(), 1, "drawer view must not remount across mode switches");

    // Direct Mode 1 -> Mode 3 (`app-fullscreen`) -> Escape returns directly to Mode 1 (`normal`).
    assert.equal(await first.windowShell.setPresentationMode("app-fullscreen"), "app-fullscreen");
    assert.equal(appShell.dataset.presentationFullscreen, "app-fullscreen");
    assert.equal(await first.windowShell.exitPresentationMode(), "normal");
    assert.equal(appShell.dataset.presentationFullscreen, "none");
    assert.deepEqual(first.transitions, [
        "normal->pane-full",
        "pane-full->os-fullscreen",
        "os-fullscreen->pane-full",
        "pane-full->normal",
        "normal->app-fullscreen",
        "app-fullscreen->normal",
    ]);
});

test("os-fullscreen falls back cleanly to app-fullscreen when browser Fullscreen API is unavailable", async (t) => {
    const { documentObject, host, transport } = createTestHost(t, { desktopAvailable: false });
    await host.bootstrap(transport);

    let capturedShell = null;
    registerDemoWindowType(host, (windowContext) => {
        capturedShell = windowContext.windowShell;
        windowContext.windowShell.onPresentationModeChange(() => {}, {
            suppressShellExitControl: true,
        });
    });

    const record = host.workspaceStore.spawnWindow("demo:viewer");
    assert.ok(record);
    await flushMicrotasks();
    assert.ok(capturedShell);

    const resolved = await capturedShell.setPresentationMode("os-fullscreen");
    assert.equal(
        resolved,
        "app-fullscreen",
        "browser mode without requestFullscreen must degrade cleanly to app-fullscreen"
    );

    const tile = documentObject.querySelector(`[data-window-id="${record.windowId}"]`);
    assert.ok(tile);
    const exitZone = tile.querySelector(".tile-window-presentation-exit-zone");
    assert.ok(exitZone);
    assert.equal(
        exitZone.hidden,
        true,
        "plugin opting into suppressShellExitControl hides duplicate shell exit pill"
    );
});

test("closing fullscreen window or switching workspace releases OS fullscreen cleanly", async (t) => {
    const { fullscreenCalls, host, transport } = createTestHost(t);
    await host.bootstrap(transport);

    let capturedShell = null;
    registerDemoWindowType(host, (windowContext) => {
        capturedShell = windowContext.windowShell;
    });

    const record = host.workspaceStore.spawnWindow("demo:viewer");
    assert.ok(record);
    await flushMicrotasks();
    assert.ok(capturedShell);

    await capturedShell.setPresentationMode("os-fullscreen");
    assert.deepEqual(fullscreenCalls, [true]);

    host.workspaceStore.switchWorkspace(2);
    await flushMicrotasks();
    assert.equal(capturedShell.getPresentationMode(), "normal");
    assert.deepEqual(fullscreenCalls, [true, false]);
});

test("sandbox_window_shell suppresses in-iframe drawers in non-normal presentation modes and forwards RPC", async () => {
    const documentObject = createMockDocument();
    const rootElement = documentObject.createElement("div");
    documentObject.body.appendChild(rootElement);
    const rpcCalls = [];
    const controller = createSandboxWindowController({
        documentObject,
        getDimensions: () => ({ height: 700, width: 1000 }),
        lifecycleSignal: new AbortController().signal,
        mountedCleanups: [],
        reportPluginError: () => {},
        rootElement,
        sendRpcRequest: async (method, params) => {
            rpcCalls.push({ method, params });
            return params?.mode ?? "normal";
        },
    });

    controller.windowShellApi.registerDrawerView("left", {
        default: true,
        icon: "folder",
        id: "files",
        mount: () => {},
        title: "Files",
    });
    controller.windowShellApi.setDrawerOpen("left", true);

    const leftDrawer = rootElement.querySelector(".tile-sandbox-drawer-left");
    assert.ok(leftDrawer);
    assert.equal(leftDrawer.hidden, false);

    const changes = [];
    controller.windowShellApi.onPresentationModeChange((detail) => changes.push(detail.mode));

    await controller.windowShellApi.setPresentationMode("pane-full");
    assert.equal(rpcCalls.at(-1)?.method, "windowShell.setPresentationMode");
    assert.equal(rpcCalls.at(-1)?.params?.mode, "pane-full");

    controller.handlePresentationModeChange({ mode: "pane-full", previousMode: "normal" });
    assert.equal(controller.windowShellApi.getPresentationMode(), "pane-full");
    assert.equal(controller.windowShellApi.getMetrics().presentationMode, "pane-full");
    assert.equal(leftDrawer.hidden, true, "in-iframe drawer hides while in pane-full mode");

    controller.handlePresentationModeChange({ mode: "normal", previousMode: "pane-full" });
    assert.equal(leftDrawer.hidden, false, "in-iframe drawer restores on return to normal");
    assert.deepEqual(changes, ["pane-full", "normal"]);
});
