// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit tests for the synchronous OS media session bridge (`frontend/shell/os_media_session.js`),
 * covering `navigator.mediaSession` metadata/playbackState/position/action handlers and native
 * desktop IPC updates, throttling, clearing, and external command dispatch (Linux MPRIS2).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createShellMediaLinkController } from "../../frontend/shell/media_link.js";
import { createOsMediaSessionBridge } from "../../frontend/shell/os_media_session.js";
import { createWorkspaceStore } from "../../frontend/tiling/workspace_store.js";

test("createOsMediaSessionBridge synchronizes navigator.mediaSession and native IPC commands cleanly", () => {
    const store = createWorkspaceStore();
    store.registerWindowType({ id: "app-media:viewer", pluginId: "app-media", title: "Media" });
    const win = store.spawnWindow("app-media:viewer", { workspaceId: 1 });

    const mediaLink = createShellMediaLinkController({
        focusWindowById: (windowId) => store.focusWindow(windowId, { switchWorkspace: true }),
        workspaceStore: store,
    });

    /** @type {Map<string, Function | null>} */
    const actionHandlers = new Map();
    /** @type {Array<any>} */
    const positionUpdates = [];
    const fakeMediaSession = {
        metadata: null,
        playbackState: "none",
        setActionHandler(action, handler) {
            actionHandlers.set(action, handler);
        },
        setPositionState(state) {
            positionUpdates.push(state);
        },
    };
    class FakeMediaMetadata {
        constructor(init) {
            this.album = init.album;
            this.artist = init.artist;
            this.title = init.title;
        }
    }

    /** @type {Array<any>} */
    const nativeUpdates = [];
    let nativeClears = 0;
    const fakeTransport = {
        clearOsMediaSession: () => {
            nativeClears += 1;
            return Promise.resolve(null);
        },
        updateOsMediaSession: (payload) => {
            nativeUpdates.push(payload);
            return Promise.resolve(null);
        },
    };

    const bridge = createOsMediaSessionBridge({
        getTransport: () => /** @type {any} */ (fakeTransport),
        globalObject: /** @type {any} */ ({
            MediaMetadata: FakeMediaMetadata,
            navigator: { mediaSession: fakeMediaSession },
        }),
        isDisposed: () => false,
        mediaLinkController: mediaLink,
    });

    const events = [];
    const session = mediaLink.registerSession(
        { isCore: true, pluginId: "app-media" },
        {
            canNext: true,
            canPrevious: false,
            canSeek: true,
            currentTimeSeconds: 12,
            durationSeconds: 200,
            kind: "audio",
            onFocusSource: () => events.push("focus"),
            onNext: () => events.push("next"),
            onPause: () => {
                events.push("pause");
                session.update({ playing: false });
            },
            onPlay: () => {
                events.push("play");
                session.update({ playing: true });
            },
            onPrevious: () => events.push("prev"),
            onSeekTo: (seconds) => {
                events.push(`seek:${seconds}`);
                session.update({ currentTimeSeconds: seconds });
            },
            onStop: () => events.push("stop"),
            playbackRate: 1.25,
            playing: true,
            subtitle: "albums/demo.mp3",
            title: "Demo Track",
            windowId: win.windowId,
        }
    );

    // 1. navigator.mediaSession and native IPC receive synchronous updates.
    assert.equal(fakeMediaSession.playbackState, "playing");
    assert.equal(fakeMediaSession.metadata?.title, "Demo Track");
    assert.equal(fakeMediaSession.metadata?.artist, "albums/demo.mp3");
    assert.equal(fakeMediaSession.metadata?.album, "Stratomicon");
    assert.equal(positionUpdates.length, 1);
    assert.equal(positionUpdates[0].duration, 200);
    assert.equal(positionUpdates[0].position, 12);
    assert.equal(positionUpdates[0].playbackRate, 1.25);
    assert.equal(typeof actionHandlers.get("nexttrack"), "function");
    assert.equal(actionHandlers.get("previoustrack"), null, "disabled previous must register null handler");
    assert.equal(nativeUpdates.length, 1);
    assert.equal(nativeUpdates[0].title, "Demo Track");

    // 2. Action handlers from browser/Windows SMTC route to Media Link.
    actionHandlers.get("pause")?.();
    assert.equal(fakeMediaSession.playbackState, "paused");
    actionHandlers.get("seekto")?.({ seekTime: 45 });
    actionHandlers.get("seekforward")?.({ seekOffset: 5 });
    actionHandlers.get("nexttrack")?.();

    // 3. External native commands (Linux MPRIS2) route play_pause, seek_by, seek_to, raise, and stop.
    store.switchWorkspace(2);
    bridge.handleNativeCommand({ action: "raise" });
    assert.equal(store.getActiveWorkspaceId(), 1, "MPRIS2 Raise must jump to owning workspace");
    bridge.handleNativeCommand({ action: "play_pause" });
    bridge.handleNativeCommand({ action: "seek_by", seconds: -10 });
    bridge.handleNativeCommand({ action: "seek_to", seconds: 90 });
    bridge.handleNativeCommand({ action: "stop" });

    assert.deepEqual(events, [
        "pause",
        "seek:45",
        "seek:50",
        "next",
        "focus",
        "play",
        "seek:40",
        "seek:90",
        "stop",
    ]);
    assert.equal(fakeMediaSession.playbackState, "none");
    assert.equal(fakeMediaSession.metadata, null);
    assert.equal(nativeClears, 1, "Stop must clear native OS media session");

    bridge.dispose();
    mediaLink.dispose();
});
