// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for the Shell-owned global Media Link coordinator, Top Bar Media Link
 * control pill, single-active-playback preemption across workspaces/windows/embedded blocks,
 * jump-to-source routing (including exiting competing fullscreen), and sandbox RPC parity.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { buildRpcMethodTable } from "../../frontend/plugin-host/iframe_rpc_methods.js";
import { isInteractiveTopBarTarget } from "../../frontend/shell/dom.js";
import { createShellHost } from "../../frontend/shell/host.js";
import { createShellMediaLinkController } from "../../frontend/shell/media_link.js";
import { createWorkspaceStore } from "../../frontend/tiling/workspace_store.js";
import { createMockDocumentFromIndexHtml } from "./helpers/mock_dom.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("createShellMediaLinkController enforces single active playback, jump-to-source, bounds, and lifecycle cleanup", () => {
    const store = createWorkspaceStore();
    store.registerWindowType({ id: "app-media:viewer", pluginId: "app-media", title: "Media" });
    store.registerWindowType({ id: "app-docs:editor", pluginId: "app-docs", title: "Docs" });
    store.registerWindowType({ id: "ext-player:view", pluginId: "ext-player", title: "Ext" });

    const winA = store.spawnWindow("app-media:viewer", { workspaceId: 1 });
    const winB = store.spawnWindow("app-docs:editor", { workspaceId: 2 });
    const winExt = store.spawnWindow("ext-player:view", { workspaceId: 3 });

    let competingFullscreenExited = null;
    let activeFullscreenSession = { mode: "app-fullscreen", windowId: winB.windowId };
    /** @type {Array<unknown>} */
    const emittedEvents = [];

    const controller = createShellMediaLinkController({
        emit: (name, payload) => emittedEvents.push({ name, payload }),
        focusWindowById: (windowId) => store.focusWindow(windowId, { switchWorkspace: true }),
        getPresentationController: () => ({
            getActiveFullscreenSession: () => activeFullscreenSession,
            setMode: (windowId, mode) => {
                competingFullscreenExited = { mode, windowId };
                activeFullscreenSession = null;
                return mode;
            },
        }),
        workspaceStore: store,
    });

    let aPaused = 0;
    let aPlayed = 0;
    let aStopped = 0;
    let aNext = 0;
    let aPrev = 0;
    let aSeek = -1;
    let aFocused = 0;
    let bPaused = 0;

    // 1. Registering paused does not show Media Link until playback starts.
    const sessionA = controller.registerSession(
        { isCore: true, pluginId: "app-media" },
        {
            canNext: true,
            canPrevious: false,
            durationSeconds: 180,
            kind: "audio",
            onFocusSource: () => {
                aFocused += 1;
            },
            onNext: () => {
                aNext += 1;
            },
            onPause: () => {
                aPaused += 1;
                sessionA.update({ playing: false });
            },
            onPlay: () => {
                aPlayed += 1;
                sessionA.update({ playing: true });
            },
            onPrevious: () => {
                aPrev += 1;
            },
            onSeekTo: (seconds) => {
                aSeek = seconds;
                sessionA.update({ currentTimeSeconds: seconds });
            },
            onStop: () => {
                aStopped += 1;
            },
            playing: false,
            title: "Podcast\u0007 Episode 1",
            windowId: winA.windowId,
        }
    );
    assert.equal(controller.getActiveSnapshot(), null, "Paused session must not claim Media Link yet");

    // 2. Starting playback claims Media Link and strips control chars from title.
    sessionA.update({ playing: true });
    const snapA = controller.getActiveSnapshot();
    assert.equal(snapA !== null, true);
    assert.equal(snapA.title, "Podcast Episode 1");
    assert.equal(snapA.kind, "audio");
    assert.equal(snapA.playing, true);
    assert.equal(snapA.workspaceId, 1);
    assert.equal(snapA.canNext, true);
    assert.equal(snapA.canPrevious, false);

    // 3. Playback controls route to active session and clamp seek bounds.
    assert.equal(controller.next(), true);
    assert.equal(aNext, 1);
    assert.equal(controller.previous(), false, "previous() must no-op when canPrevious is false");
    assert.equal(aPrev, 0);
    assert.equal(controller.seekTo(250), true);
    assert.equal(aSeek, 180, "seekTo must clamp to durationSeconds");
    assert.equal(controller.togglePlayback(), true);
    assert.equal(aPaused, 1);
    assert.equal(controller.getActiveSnapshot()?.playing, false, "Pausing keeps session linked in Top Bar");
    assert.equal(controller.togglePlayback(), true);
    assert.equal(aPlayed, 1);
    assert.equal(controller.getActiveSnapshot()?.playing, true);

    // 4. Jump-to-source exits competing fullscreen, switches to owning workspace, focuses tile, and calls onFocusSource.
    store.switchWorkspace(2);
    assert.equal(store.getActiveWorkspaceId(), 2);
    assert.equal(controller.jumpToActiveSource(), true);
    assert.deepEqual(competingFullscreenExited, { mode: "normal", windowId: winB.windowId });
    assert.equal(store.getActiveWorkspaceId(), 1);
    assert.equal(store.getActiveWorkspace()?.focusedWindowId, winA.windowId);
    assert.equal(aFocused, 1);

    // 5. Starting playback on session B (Workspace 2) preempts and pauses session A immediately.
    const sessionB = controller.registerSession(
        { isCore: true, pluginId: "app-media" },
        {
            kind: "video",
            onPause: () => {
                bPaused += 1;
            },
            playing: true,
            title: "Clip B",
            windowId: winB.windowId,
        }
    );
    assert.equal(aPaused, 2, "New playing session must immediately pause competing session");
    assert.equal(controller.getActiveSnapshot()?.sessionId, sessionB.sessionId);
    assert.equal(controller.getActiveSnapshot()?.kind, "video");
    assert.equal(controller.getActiveSnapshot()?.workspaceId, 2);

    // 6. External plugin isolation: rejects foreign windowId and strips foreign sessionId in public view.
    const rejectedForeign = controller.registerSession(
        { isCore: false, pluginId: "ext-player" },
        {
            kind: "audio",
            playing: true,
            title: "Spoof",
            windowId: winA.windowId,
        }
    );
    assert.equal(rejectedForeign, null, "External plugin must not bind session to foreign windowId");
    const publicViewForExt = controller.getPublicActiveSessionForPlugin("ext-player");
    assert.equal(publicViewForExt?.isOwn, false);
    assert.equal(publicViewForExt?.sessionId, null, "Public view must hide foreign sessionId");

    // 7. External plugin session cap (8 max) and own windowId allowed.
    const extHandles = [];
    for (let index = 0; index < 8; index += 1) {
        const handle = controller.registerSession(
            { isCore: false, pluginId: "ext-player" },
            {
                kind: "audio",
                playing: false,
                title: `Track ${index}`,
                windowId: winExt.windowId,
            }
        );
        assert.equal(handle !== null, true);
        extHandles.push(handle);
    }
    const ninth = controller.registerSession(
        { isCore: false, pluginId: "ext-player" },
        {
            kind: "audio",
            playing: false,
            title: "Overflow",
            windowId: winExt.windowId,
        }
    );
    assert.equal(ninth, null, "External plugin must be capped at 8 active media sessions");

    // 8. Stop dismisses active session and calls onStop/onPause.
    assert.equal(controller.stop(), true);
    assert.equal(bPaused, 1);
    assert.equal(controller.getActiveSnapshot(), null);

    // 9. Window close clears bound sessions via syncWithWorkspaceStore.
    sessionA.update({ playing: true });
    assert.equal(controller.getActiveSnapshot()?.sessionId, sessionA.sessionId);
    store.closeWindow(winA.windowId);
    controller.syncWithWorkspaceStore();
    assert.equal(controller.getActiveSnapshot(), null, "Closing owning window must clear Media Link");

    // 10. Plugin unload cleans up all plugin sessions.
    extHandles[0].update({ playing: true });
    assert.equal(controller.getActiveSnapshot()?.pluginId, "ext-player");
    controller.unregisterPlugin("ext-player");
    assert.equal(controller.getActiveSnapshot(), null);

    assert.equal(
        emittedEvents.some((entry) => entry.name === "shell:media-link-changed"),
        true
    );
    controller.dispose();
});

test("Shell Top Bar renders Media Link pill on right side, ignores OS drag, and jumps across workspaces", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = {
        document: doc,
        innerHeight: 900,
        innerWidth: 1440,
        matchMedia: () => ({ addEventListener() {}, matches: false, removeEventListener() {} }),
    };

    let registeredMediaHandle = null;
    let sourceFocusedCount = 0;
    let stoppedCount = 0;
    let nextCount = 0;
    let isPlaying = false;

    const host = createShellHost({
        documentObject: doc,
        globalObject,
        importPluginModule: async () => ({
            activate(context) {
                context.shell.mountWindowSlot("demo-media:player", {
                    mount({ container, windowId }) {
                        const titleEl = doc.createElement("div");
                        titleEl.textContent = "Demo Player";
                        container.replaceChildren(titleEl);
                        registeredMediaHandle = context.shell.media.registerSession({
                            canNext: true,
                            canPrevious: true,
                            durationSeconds: 120,
                            kind: "audio",
                            onFocusSource: () => {
                                sourceFocusedCount += 1;
                            },
                            onNext: () => {
                                nextCount += 1;
                            },
                            onPause: () => {
                                isPlaying = false;
                                registeredMediaHandle?.update({ playing: false });
                            },
                            onPlay: () => {
                                isPlaying = true;
                                registeredMediaHandle?.update({ playing: true });
                            },
                            onStop: () => {
                                isPlaying = false;
                                stoppedCount += 1;
                            },
                            playing: false,
                            title: "Ambient Study Mix",
                            windowId,
                        });
                        return () => {
                            registeredMediaHandle?.unregister();
                            registeredMediaHandle = null;
                        };
                    },
                });
            },
        }),
    });
    t.after(() => host.dispose());

    const transport = createSkeletonTransport({
        listPlugins: async () => [
            {
                enabled: true,
                id: "demo-media",
                name: "Demo Media",
                origin: "core",
                permissions: [],
                required: false,
                status: "active",
                ui: { entry: "ui/demo.js", styles: null, tagName: null },
                uiSlots: [
                    {
                        capabilities: [],
                        default: false,
                        icon: "music",
                        id: "player",
                        minHeight: 200,
                        minWidth: 260,
                        order: 10,
                        placement: "top",
                        region: "window",
                        title: "Demo Player",
                        windowMode: "multi",
                    },
                ],
                version: "0.1.0",
            },
        ],
        resolvePluginAssetUrl: (pluginId, assetPath) => `mock://${pluginId}/${assetPath}`,
    });
    await host.bootstrap(transport);
    const playerWindow = host.workspaceStore.spawnWindow("demo-media:player", { workspaceId: 1 });

    const mediaPill = doc.getElementById("tile-media-link-pill");
    assert.equal(mediaPill !== null, true, "Top Bar must contain #tile-media-link-pill");
    assert.equal(mediaPill.hidden, true, "Media Link pill must stay hidden when nothing is playing");
    assert.equal(registeredMediaHandle !== null, true, "Plugin must receive shell.media handle");

    assert.equal(playerWindow !== null && playerWindow !== undefined, true);
    assert.equal(playerWindow.workspaceId, 1);

    // Start playing -> Top Bar Media Link pill becomes visible on the right side.
    isPlaying = true;
    registeredMediaHandle.update({ playing: true });
    assert.equal(mediaPill.hidden, false);
    assert.equal(mediaPill.dataset.playing, "true");
    assert.equal(mediaPill.querySelector(".tile-media-link-title")?.textContent, "Ambient Study Mix");

    const jumpBtn = mediaPill.querySelector('[data-media-action="jump"]');
    const toggleBtn = mediaPill.querySelector('[data-media-action="toggle"]');
    const nextBtn = mediaPill.querySelector('[data-media-action="next"]');
    const stopBtn = mediaPill.querySelector('[data-media-action="stop"]');
    assert.equal(isInteractiveTopBarTarget(jumpBtn), true, "Jump button must block frameless OS drag");
    assert.equal(isInteractiveTopBarTarget(toggleBtn), true, "Toggle button must block frameless OS drag");

    // Switch to Workspace 2 and click title -> jumps back to Workspace 1 and focuses source.
    host.workspaceStore.switchWorkspace(2);
    assert.equal(host.workspaceStore.getActiveWorkspaceId(), 2);
    jumpBtn.click();
    assert.equal(host.workspaceStore.getActiveWorkspaceId(), 1);
    assert.equal(host.workspaceStore.getActiveWorkspace()?.focusedWindowId, playerWindow.windowId);
    assert.equal(sourceFocusedCount, 1);

    // Toggle pause, next, and stop from Top Bar.
    toggleBtn.click();
    assert.equal(isPlaying, false);
    assert.equal(mediaPill.dataset.playing, "false");
    assert.equal(mediaPill.hidden, false, "Paused media stays accessible in Top Bar until stopped");

    nextBtn.click();
    assert.equal(nextCount, 1);

    stopBtn.click();
    assert.equal(stoppedCount, 1);
    assert.equal(mediaPill.hidden, true, "Stopping hides Media Link pill immediately");
});

test("sandbox iframe RPC routes shell.media session lifecycle and shell:media-session-command events", () => {
    const store = createWorkspaceStore();
    store.registerWindowType({ id: "ext-audio:main", pluginId: "ext-audio", title: "Ext Audio" });
    const win = store.spawnWindow("ext-audio:main", { workspaceId: 1 });
    const mediaLink = createShellMediaLinkController({ workspaceStore: store });
    const activeModalReleasers = new Set();
    /** @type {Array<{ eventName: string, payload: any }>} */
    const sentEvents = [];

    const table = buildRpcMethodTable(
        {
            plugin: { id: "ext-audio", origin: "external", permissions: [] },
            scopedLog: { debug() {}, error() {}, event() {}, info() {}, warn() {} },
            scopedTransport: {},
            sendEvent: (eventName, payload) => sentEvents.push({ eventName, payload }),
            shellApi: {
                media: {
                    getActiveSession: () => mediaLink.getPublicActiveSessionForPlugin("ext-audio"),
                    registerSession: (spec) =>
                        mediaLink.registerSession({ isCore: false, pluginId: "ext-audio" }, spec),
                },
            },
            windowId: win.windowId,
        },
        activeModalReleasers
    );

    const reg = table.get("shell.media.registerSession")({
        canNext: true,
        canPrevious: false,
        kind: "audio",
        playing: true,
        sessionId: "sb-media-1",
        title: "External Synth",
    });
    assert.deepEqual(reg, { sessionId: "sb-media-1" });
    assert.equal(mediaLink.getActiveSnapshot()?.title, "External Synth");
    assert.equal(mediaLink.getActiveSnapshot()?.windowId, win.windowId);

    // Host controls dispatch shell:media-session-command back to sandbox.
    mediaLink.pause();
    mediaLink.seekTo(42);
    mediaLink.next();
    assert.deepEqual(sentEvents, [
        { eventName: "shell:media-session-command", payload: { action: "pause", sessionId: "sb-media-1" } },
        {
            eventName: "shell:media-session-command",
            payload: { action: "seekTo", seconds: 42, sessionId: "sb-media-1" },
        },
        { eventName: "shell:media-session-command", payload: { action: "next", sessionId: "sb-media-1" } },
    ]);

    // Update and iframe disposal auto-cleanup.
    assert.equal(
        table.get("shell.media.updateSession")({
            patch: { playing: false, title: "Updated Synth" },
            sessionId: "sb-media-1",
        }),
        true
    );
    assert.equal(mediaLink.getActiveSnapshot()?.title, "Updated Synth");
    assert.equal(table.get("shell.media.getActiveSession")()?.isOwn, true);

    for (const release of [...activeModalReleasers]) {
        release();
    }
    assert.equal(mediaLink.getActiveSnapshot(), null, "Iframe teardown must unregister media session");
    mediaLink.dispose();
});
