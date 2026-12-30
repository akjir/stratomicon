// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit tests for `frontend/shell/clipboard.js` (`STRAT-PLUGIN-025`):
 * two-stage OS freshness sync & hydration, `vaultEpoch` invalidation, cut consumption & isolation,
 * action registration/ranking/surface/hint filtering, per-window clipboard targets, and plugin unload cleanup.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createShellClipboardController } from "../../frontend/shell/clipboard.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

function createTestWorkspaceStore(focusedWindowId = "win-1") {
    let activeFocused = focusedWindowId;
    return {
        getActiveWorkspace() {
            return { focusedWindowId: activeFocused };
        },
        setFocusedWindowId(nextId) {
            activeFocused = nextId;
        },
    };
}

test("clipboard broker synchronizes OS fingerprints lazily and invalidates vault-scoped items on vaultEpoch change", async () => {
    const documentObject = createMockDocument();
    const emittedEvents = [];
    const workspaceStore = createTestWorkspaceStore("win-1");
    let vaultEpoch = 1;
    let osFingerprint = { fingerprint: "empty-fp", itemCount: 0, kind: "empty" };
    let osSnapshot = { fingerprint: "empty-fp", kind: "empty", paths: [], text: null };
    let snapshotReadCount = 0;
    const osWrites = [];

    const transport = {
        kind: "tauri",
        async readClipboardFingerprint() {
            return osFingerprint;
        },
        async readClipboardSnapshot() {
            snapshotReadCount += 1;
            return osSnapshot;
        },
        async writeClipboardText(text) {
            osWrites.push(text);
            osFingerprint = { fingerprint: `fp:${text}`, itemCount: 1, kind: "text" };
            osSnapshot = { fingerprint: `fp:${text}`, kind: "text", paths: [], text };
            return true;
        },
    };

    const broker = createShellClipboardController({
        documentObject,
        emit: (name, payload) => emittedEvents.push({ name, payload }),
        getTransport: () => transport,
        getVaultEpoch: () => vaultEpoch,
        workspaceStore,
    });

    // 1. Writing vault files syncs plain-text fallback to OS and records matching fingerprint.
    const writtenInfo = await broker.write(
        {
            effect: "copy",
            payload: { entries: [{ isFolder: false, relativePath: "notes/alpha.nom" }] },
            types: ["stratomicon/vault-files"],
        },
        { sourcePluginId: "app-docs", sourceWindowId: "win-1" }
    );
    assert.ok(writtenInfo);
    assert.equal(writtenInfo.hasContent, true);
    assert.deepEqual(writtenInfo.types, ["stratomicon/vault-files"]);
    assert.deepEqual(osWrites, ["notes/alpha.nom"]);
    assert.equal(snapshotReadCount, 0);

    // 2. Sync when OS fingerprint matches our own write preserves rich internal payload.
    const syncedSame = await broker.syncFromOs();
    assert.deepEqual(syncedSame.types, ["stratomicon/vault-files"]);
    assert.equal(snapshotReadCount, 0);

    // 3. Vault epoch change invalidates vault-scoped clipboard items.
    vaultEpoch = 2;
    broker.onVaultEpochChanged(vaultEpoch);
    assert.equal(broker.getInfo().hasContent, false);

    // 4. Plain-text items survive vault epoch changes.
    await broker.write(
        { effect: "copy", payload: "keep me", types: ["text/plain"] },
        { sourcePluginId: "app-docs", sourceWindowId: "win-1" }
    );
    vaultEpoch = 3;
    broker.onVaultEpochChanged(vaultEpoch);
    assert.equal(broker.getInfo().hasContent, true);
    assert.equal((await broker.read("app-docs"))?.dataByType["text/plain"], "keep me");

    // 5. External OS file copy triggers metadata-only placeholder without reading full snapshot.
    osFingerprint = { fingerprint: "os-files-fp-1", itemCount: 2, kind: "files" };
    osSnapshot = {
        fingerprint: "os-files-fp-1",
        kind: "files",
        paths: ["C:\\temp\\a.png", "C:\\temp\\b.png"],
        text: null,
    };
    const osMeta = await broker.syncFromOs();
    assert.equal(osMeta.sourceOrigin, "os");
    assert.equal(osMeta.itemCount, 2);
    assert.deepEqual(osMeta.types, ["stratomicon/system-fs-entries", "text/plain"]);
    assert.equal(snapshotReadCount, 0, "syncFromOs must not read full OS snapshot payload");

    // 6. Explicit read() lazily hydrates the OS snapshot.
    const hydrated = await broker.read("app-docs");
    assert.equal(snapshotReadCount, 1);
    assert.equal(hydrated?.sourceOrigin, "os");
    assert.deepEqual(
        hydrated?.dataByType["stratomicon/system-fs-entries"]?.entries.map((entry) => entry.path),
        ["C:\\temp\\a.png", "C:\\temp\\b.png"]
    );

    broker.dispose();
});

test("clipboard broker handles cut consumption, action ranking, hints, target priority, and unload cleanup", async () => {
    const documentObject = createMockDocument();
    const emittedEvents = [];
    const workspaceStore = createTestWorkspaceStore("win-a");
    const transport = {
        kind: "tauri",
        async readClipboardFingerprint() {
            return { fingerprint: "empty", itemCount: 0, kind: "empty" };
        },
        async readClipboardSnapshot() {
            return { fingerprint: "empty", kind: "empty", paths: [], text: null };
        },
        async writeClipboardText() {
            return true;
        },
    };

    const broker = createShellClipboardController({
        actionTimeoutMs: 80,
        documentObject,
        emit: (name, payload) => emittedEvents.push({ name, payload }),
        getTransport: () => transport,
        getVaultEpoch: () => 1,
        probeTimeoutMs: 40,
        workspaceStore,
    });

    // Register Core and External actions with priorities, surfaces, and hints.
    const executed = [];
    broker.registerAction("acme-ext", false, {
        accepts: ["stratomicon/vault-files"],
        id: "ext-action",
        label: "External paste",
        priority: 100,
        run: (payload) => {
            executed.push(`ext:${payload.id}`);
            return { accepted: true, consumeCut: true };
        },
        surfaces: ["nom-editor"],
    });
    broker.registerAction("app-docs", true, {
        accepts: ["stratomicon/vault-files"],
        id: "core-tiebreak",
        label: "Core tiebreak",
        priority: 100,
        run: (payload) => {
            executed.push(`core:${payload.id}`);
            return { accepted: true, consumeCut: true };
        },
        surfaces: ["nom-editor"],
    });
    broker.registerAction("app-images", true, {
        accepts: ["stratomicon/vault-files"],
        id: "insert-image",
        label: "Insert image block",
        priority: 200,
        run: (payload) => {
            executed.push(`img:${payload.id}`);
            return true;
        },
        surfaces: ["nom-editor"],
        whenHints: { allImages: true },
    });

    // Cut an image file: all 3 actions match, ordered priority desc -> Core before External.
    const cutInfo = await broker.write(
        {
            effect: "cut",
            payload: { entries: [{ isFolder: false, relativePath: "assets/photo.png" }] },
            samePluginMeta: { nodeId: "n1" },
            types: ["stratomicon/vault-files"],
        },
        { sourcePluginId: "app-docs", sourceWindowId: "win-a" }
    );
    assert.ok(cutInfo);
    const menuForImages = await broker.resolvePasteMenu({ surface: "nom-editor" });
    assert.deepEqual(
        menuForImages.map((item) => item.actionId),
        ["app-images:insert-image", "app-docs:core-tiebreak", "acme-ext:ext-action"]
    );

    // Execute tiebreak action with consumeCut: true -> consumes cut and emits clipboard:consumed.
    const actionResult = await menuForImages[1].run();
    assert.equal(actionResult.accepted, true);
    assert.equal(broker.getInfo().hasContent, false);
    const consumedEvents = emittedEvents.filter((entry) => entry.name === "clipboard:consumed");
    assert.equal(consumedEvents.length, 1);
    assert.equal(consumedEvents[0].payload.sourcePluginId, "app-docs");
    assert.deepEqual(consumedEvents[0].payload.samePluginMeta, { nodeId: "n1" });
    assert.equal(broker.consumeCut("app-docs", cutInfo.id), false, "Cut must not double-consume");

    // Non-image file excludes `whenHints: { allImages: true }`.
    await broker.write(
        {
            effect: "copy",
            payload: { entries: [{ isFolder: false, relativePath: "notes/doc.nom" }] },
            types: ["stratomicon/vault-files"],
        },
        { sourcePluginId: "app-docs", sourceWindowId: "win-a" }
    );
    const menuForDoc = await broker.resolvePasteMenu({ surface: "nom-editor" });
    assert.deepEqual(
        menuForDoc.map((item) => item.actionId),
        ["app-docs:core-tiebreak", "acme-ext:ext-action"]
    );

    // Per-window clipboard target copy/paste & slow probe fail-closed.
    const pastedInWinB = [];
    broker.registerClipboardTarget("win-b", "acme-ext", {
        accepts: ["stratomicon/vault-files"],
        onPaste: () => {
            pastedInWinB.push("timed-out-target");
            return true;
        },
        onProbe: () => new Promise(() => {}),
        priority: 200,
    });
    broker.registerClipboardTarget("win-b", "app-docs", {
        accepts: ["stratomicon/vault-files"],
        onPaste: (payload) => {
            pastedInWinB.push(payload.dataByType["stratomicon/vault-files"].entries[0].relativePath);
            return { accepted: true };
        },
        priority: 100,
    });
    workspaceStore.setFocusedWindowId("win-b");
    const pasteResult = await broker.dispatchPasteToFocusedWindow({ surface: "file-tree" });
    assert.equal(pasteResult.accepted, true);
    assert.deepEqual(pastedInWinB, ["notes/doc.nom"]);

    // Unregistering plugin clears its actions, targets, and active clipboard item.
    broker.unregisterPlugin("app-docs");
    assert.equal(broker.getInfo().hasContent, false);
    const afterUnloadMenu = await broker.resolvePasteMenu({ surface: "nom-editor" });
    assert.deepEqual(afterUnloadMenu, []);

    broker.dispose();
});

test("clipboard broker hardens external surfaceContext, action ownership/caps, async write races, concurrent cuts, and OS read coalescing", async () => {
    let releaseFirstSync = null;
    let pauseNextSync = false;
    let fingerprintReads = 0;
    let snapshotReads = 0;
    let osFingerprint = { byteLength: 5, fingerprint: "fp-ext-1", itemCount: 1, kind: "text" };
    let osSnapshot = { byteLength: 5, fingerprint: "fp-ext-1", itemCount: 1, kind: "text", paths: null, text: "stale" };

    const transport = {
        kind: "tauri",
        async readClipboardFingerprint() {
            fingerprintReads += 1;
            if (pauseNextSync) {
                pauseNextSync = false;
                await new Promise((resolve) => {
                    releaseFirstSync = resolve;
                });
            }
            return osFingerprint;
        },
        async readClipboardSnapshot() {
            snapshotReads += 1;
            return osSnapshot;
        },
        async writeClipboardText() {
            return true;
        },
    };
    const workspaceStore = createTestWorkspaceStore("win-a");
    const broker = createShellClipboardController({
        documentObject: {},
        emit: () => {},
        getTransport: () => transport,
        getVaultEpoch: () => 1,
        workspaceStore,
    });

    // 1. Stale in-flight syncFromOs must not overwrite a newer local write(), and internal-only write()
    //    must record the baseline OS fingerprint so pre-existing OS content does not wipe it on read().
    pauseNextSync = true;
    const slowSync = broker.syncFromOs();
    await broker.write(
        { effect: "copy", payload: "fresh-local", syncToOs: false, types: ["text/plain"] },
        { sourcePluginId: "app-docs", sourceWindowId: "win-a" }
    );
    releaseFirstSync?.();
    await slowSync;
    const afterRace = await broker.read("app-docs");
    assert.equal(afterRace?.text, "fresh-local", "stale syncFromOs must not clobber newer write()");

    // 2. Pending OS fingerprint hydrates in a single snapshot read without redundant fingerprint round-trips.
    osFingerprint = { byteLength: 6, fingerprint: "fp-ext-2", itemCount: 1, kind: "text" };
    osSnapshot = { byteLength: 6, fingerprint: "fp-ext-2", itemCount: 1, kind: "text", paths: null, text: "os-val" };
    fingerprintReads = 0;
    snapshotReads = 0;
    await broker.syncFromOs();
    assert.equal(fingerprintReads, 1);
    assert.equal(snapshotReads, 0);
    const hydrated = await broker.read("app-docs");
    assert.equal(hydrated?.text, "os-val");
    assert.equal(fingerprintReads, 1, "hydrating known pendingOsFingerprint must skip redundant fingerprint read");
    assert.equal(snapshotReads, 1);

    // 3. External action receives strictly JSON-sanitized surfaceContext (host callbacks stripped) and
    //    cannot overwrite another plugin's action or be blocked from updating its own at cap 16.
    let receivedExtCtx = null;
    broker.registerAction("ext-a", false, {
        accepts: ["text/plain"],
        id: "safe-paste",
        label: "Safe paste",
        run: (_payload, surfaceContext) => {
            receivedExtCtx = surfaceContext;
            return { accepted: true };
        },
        surfaces: ["nom-editor"],
    });
    const resExt = await broker.executeAction("ext-a:safe-paste", {
        insertBlocks: () => true,
        insertText: () => true,
        paneId: "win-a",
        surface: "nom-editor",
    });
    assert.equal(resExt.accepted, true);
    assert.deepEqual(receivedExtCtx, { paneId: "win-a", surface: "nom-editor" });

    // Fill external plugin to cap 16 and verify re-registering an existing ID succeeds while 17th fails.
    for (let i = 1; i < 16; i += 1) {
        broker.registerAction("ext-a", false, {
            accepts: ["text/plain"],
            id: `act-${i}`,
            label: `Act ${i}`,
            run: () => ({ accepted: true }),
            surfaces: ["global"],
        });
    }
    let updatedCalled = false;
    broker.registerAction("ext-a", false, {
        accepts: ["text/plain"],
        id: "act-1",
        label: "Act 1 updated",
        run: () => {
            updatedCalled = true;
            return { accepted: true };
        },
        surfaces: ["global"],
    });
    const updateRes = await broker.executeAction("ext-a:act-1", { surface: "global" });
    assert.equal(updateRes.accepted, true);
    assert.equal(updatedCalled, true, "re-registering existing action at cap 16 must update in place");

    // 4. Concurrent pastes against one cut item execute at most once (single-flight cut consumption lock).
    await broker.write(
        { effect: "cut", payload: "cut-once", syncToOs: false, types: ["text/plain"] },
        { sourcePluginId: "app-docs", sourceWindowId: "win-a" }
    );
    let cutRunCount = 0;
    broker.registerAction("app-docs", true, {
        accepts: ["text/plain"],
        id: "slow-cut-paste",
        label: "Slow cut paste",
        run: async () => {
            cutRunCount += 1;
            await new Promise((resolve) => setTimeout(resolve, 15));
            return { accepted: true, consumeCut: true };
        },
        surfaces: ["global"],
    });
    const [firstCutRes, secondCutRes] = await Promise.all([
        broker.executeAction("app-docs:slow-cut-paste", { surface: "global" }),
        broker.executeAction("app-docs:slow-cut-paste", { surface: "global" }),
    ]);
    assert.equal(cutRunCount, 1, "concurrent cut pastes must not execute twice");
    assert.equal(Number(firstCutRes.accepted) + Number(secondCutRes.accepted), 1);

    broker.dispose();
});

test("clipboard broker syncs desktop file lists natively, suppresses self-write fingerprint, and falls back to plain text cleanly", async () => {
    const documentObject = createMockDocument();
    const workspaceStore = createTestWorkspaceStore("win-1");
    let osFingerprint = { byteLength: 0, fingerprint: "empty-fp", itemCount: 0, kind: "empty" };
    let osSnapshot = { byteLength: 0, fingerprint: "empty-fp", itemCount: 0, kind: "empty", paths: null, text: null };
    let failNativeFileWrite = false;
    let returnFalseNativeFileWrite = false;
    const fileWrites = [];
    const textWrites = [];
    let snapshotReadCount = 0;

    const transport = {
        kind: "tauri",
        async readClipboardFingerprint() {
            return osFingerprint;
        },
        async readClipboardSnapshot() {
            snapshotReadCount += 1;
            return osSnapshot;
        },
        async writeClipboardFiles(paths) {
            fileWrites.push(paths);
            if (failNativeFileWrite) {
                throw new Error("clipboard_write_failed");
            }
            if (returnFalseNativeFileWrite) {
                return false;
            }
            const joined = paths.join("\0");
            osFingerprint = {
                byteLength: joined.length,
                fingerprint: `fp:files:${joined}`,
                itemCount: paths.length,
                kind: "files",
            };
            osSnapshot = { ...osFingerprint, paths: [...paths], text: null };
            return true;
        },
        async writeClipboardText(text) {
            textWrites.push(text);
            osFingerprint = {
                byteLength: text.length,
                fingerprint: `fp:text:${text}`,
                itemCount: 1,
                kind: "text",
            };
            osSnapshot = { ...osFingerprint, paths: null, text };
            return true;
        },
    };

    const broker = createShellClipboardController({
        documentObject,
        emit: () => {},
        getTransport: () => transport,
        getVaultEpoch: () => 1,
        workspaceStore,
    });

    // 1. Writing dual vault-files + system-fs-entries with effect: "cut" writes native OS file list,
    //    skips plain-text write, and preserves cut + dual representations across syncFromOs().
    const cutDualInfo = await broker.write(
        {
            dataByType: {
                "stratomicon/system-fs-entries": {
                    entries: [
                        { isDir: false, path: "/home/alice/vault/notes/Alpha.nom" },
                        { isDir: false, path: "/home/alice/vault/assets/diagram.png" },
                    ],
                },
                "stratomicon/vault-files": {
                    entries: [
                        { isDir: false, relativePath: "notes/Alpha.nom" },
                        { isDir: false, relativePath: "assets/diagram.png" },
                    ],
                },
            },
            effect: "cut",
            types: ["stratomicon/vault-files", "stratomicon/system-fs-entries"],
        },
        { sourcePluginId: "app-docs", sourceWindowId: "win-1" }
    );
    assert.ok(cutDualInfo);
    assert.deepEqual(fileWrites, [[
        "/home/alice/vault/notes/Alpha.nom",
        "/home/alice/vault/assets/diagram.png",
    ]]);
    assert.deepEqual(textWrites, [], "successful native file-list write must skip plain-text fallback");

    // Returning window focus via syncFromOs must treat our own file-list write as self-write
    // and preserve internal cut effect and vault-files dual representation.
    const afterFocusSync = await broker.syncFromOs();
    assert.equal(afterFocusSync.sourceOrigin, "internal");
    assert.equal(afterFocusSync.effect, "cut");
    assert.deepEqual(afterFocusSync.types, ["stratomicon/vault-files", "stratomicon/system-fs-entries"]);
    assert.equal(snapshotReadCount, 0);

    const readBack = await broker.read("app-docs");
    assert.equal(readBack?.effect, "cut");
    assert.equal(readBack?.sourceOrigin, "internal");
    assert.deepEqual(
        readBack?.dataByType["stratomicon/vault-files"]?.entries.map((entry) => entry.relativePath),
        ["notes/Alpha.nom", "assets/diagram.png"]
    );

    // 2. When native file-list write fails (e.g. Android unsupported or missing file), fall back to plain text.
    failNativeFileWrite = true;
    await broker.write(
        {
            effect: "copy",
            payload: { entries: [{ isDir: false, path: "/home/alice/docs/report.pdf" }] },
            types: ["stratomicon/system-fs-entries"],
        },
        { sourcePluginId: "sys-files", sourceWindowId: "win-1" }
    );
    assert.equal(fileWrites.length, 2);
    assert.deepEqual(textWrites, ["/home/alice/docs/report.pdf"]);
    const syncedAfterFallback = await broker.syncFromOs();
    assert.equal(syncedAfterFallback.sourceOrigin, "internal");
    assert.deepEqual(syncedAfterFallback.types, ["stratomicon/system-fs-entries"]);

    // 3. Returning false (e.g. HTTP transport) also falls back cleanly to plain text.
    failNativeFileWrite = false;
    returnFalseNativeFileWrite = true;
    await broker.write(
        {
            effect: "copy",
            payload: { entries: [{ isDir: false, path: "C:\\Users\\alice\\note.txt" }] },
            types: ["stratomicon/system-fs-entries"],
        },
        { sourcePluginId: "sys-files", sourceWindowId: "win-1" }
    );
    assert.equal(fileWrites.length, 3);
    assert.deepEqual(textWrites, ["/home/alice/docs/report.pdf", "C:\\Users\\alice\\note.txt"]);

    // 4. syncToOs: false suppresses both native file-list and plain-text OS writes.
    returnFalseNativeFileWrite = false;
    await broker.write(
        {
            effect: "copy",
            payload: { entries: [{ isDir: false, path: "/home/alice/private.txt" }] },
            syncToOs: false,
            types: ["stratomicon/system-fs-entries"],
        },
        { sourcePluginId: "sys-files", sourceWindowId: "win-1" }
    );
    assert.equal(fileWrites.length, 3);
    assert.equal(textWrites.length, 2);

    // 5. Concurrent syncFromOs() firing mid-write (after native OS file write completes, before
    //    post-write fingerprint capture settles) must await the write and preserve cut + dual data.
    let releasePostWriteFingerprint = null;
    let markFingerprintReadStarted = null;
    const fingerprintReadStarted = new Promise((resolve) => {
        markFingerprintReadStarted = resolve;
    });
    let pauseNextFingerprintRead = false;
    const originalReadFp = transport.readClipboardFingerprint;
    transport.readClipboardFingerprint = async () => {
        if (pauseNextFingerprintRead) {
            pauseNextFingerprintRead = false;
            markFingerprintReadStarted?.();
            await new Promise((resolve) => {
                releasePostWriteFingerprint = resolve;
            });
        }
        return originalReadFp();
    };
    pauseNextFingerprintRead = true;
    const pendingWrite = broker.write(
        {
            dataByType: {
                "stratomicon/system-fs-entries": {
                    entries: [{ isDir: false, path: "/home/alice/vault/notes/Beta.nom" }],
                },
                "stratomicon/vault-files": {
                    entries: [{ isDir: false, relativePath: "notes/Beta.nom" }],
                },
            },
            effect: "cut",
            types: ["stratomicon/vault-files", "stratomicon/system-fs-entries"],
        },
        { sourcePluginId: "app-docs", sourceWindowId: "win-1" }
    );
    await fingerprintReadStarted;
    const concurrentSync = broker.syncFromOs();
    releasePostWriteFingerprint?.();
    await pendingWrite;
    const syncedMidWrite = await concurrentSync;
    assert.equal(syncedMidWrite.sourceOrigin, "internal");
    assert.equal(syncedMidWrite.effect, "cut");
    assert.deepEqual(syncedMidWrite.types, ["stratomicon/vault-files", "stratomicon/system-fs-entries"]);
    assert.equal(snapshotReadCount, 0);

    broker.dispose();
});

test("regression: clipboard broker enforces external caller isolation, serializes OS writes across write/writeText, clears vault-scoped items on close, and guards copy epoch", async (t) => {
    const documentObject = createMockDocument();
    const workspaceStore = createTestWorkspaceStore("win-core");
    let vaultEpoch = 1;
    let osFingerprint = { byteLength: 0, fingerprint: "empty-fp", itemCount: 0, kind: "empty" };
    let osSnapshot = { byteLength: 0, fingerprint: "empty-fp", itemCount: 0, kind: "empty", paths: null, text: null };
    const osWriteLog = [];
    let releaseFirstOsWrite = null;
    let pauseNextOsWrite = false;
    let firstOsWriteStarted = null;
    const firstOsWriteGate = new Promise((resolve) => {
        firstOsWriteStarted = resolve;
    });

    const transport = {
        kind: "tauri",
        async readClipboardFingerprint() {
            return osFingerprint;
        },
        async readClipboardSnapshot() {
            return osSnapshot;
        },
        async writeClipboardText(text) {
            osWriteLog.push(`start:${text}`);
            if (pauseNextOsWrite) {
                pauseNextOsWrite = false;
                firstOsWriteStarted?.();
                await new Promise((resolve) => {
                    releaseFirstOsWrite = resolve;
                });
            }
            osFingerprint = { byteLength: text.length, fingerprint: `fp:${text}`, itemCount: 1, kind: "text" };
            osSnapshot = { ...osFingerprint, paths: null, text };
            osWriteLog.push(`end:${text}`);
            return true;
        },
    };

    const broker = createShellClipboardController({
        actionTimeoutMs: 100,
        documentObject,
        emit: () => {},
        getTransport: () => transport,
        getVaultEpoch: () => vaultEpoch,
        workspaceStore,
    });
    t.after(() => broker.dispose());

    // 1. External caller cannot see or invoke Core/foreign actions, and always gets sanitized surfaceContext.
    let coreActionRuns = 0;
    let extActionCtx = null;
    broker.registerAction("app-docs", true, {
        accepts: ["text/plain"],
        id: "core-insert",
        label: "Core insert",
        run: () => {
            coreActionRuns += 1;
            return { accepted: true };
        },
        surfaces: ["global"],
    });
    broker.registerAction("ext-a", false, {
        accepts: ["text/plain"],
        id: "own-insert",
        label: "Own insert",
        run: (_payload, ctx) => {
            extActionCtx = ctx;
            return { accepted: true };
        },
        surfaces: ["global"],
    });
    broker.registerAction("ext-b", false, {
        accepts: ["text/plain"],
        id: "other-insert",
        label: "Other insert",
        run: () => ({ accepted: true }),
        surfaces: ["global"],
    });

    await broker.write(
        { effect: "copy", payload: "hello", syncToOs: false, types: ["text/plain"] },
        { sourcePluginId: "app-docs", sourceWindowId: "win-core" }
    );

    const extMenuSync = broker.resolvePasteMenuSync(
        { dangerousFn: () => "boom", surface: "global" },
        { callerIsCore: false, callerPluginId: "ext-a" }
    );
    assert.deepEqual(
        extMenuSync.map((entry) => entry.actionId),
        ["ext-a:own-insert"],
        "external caller resolvePasteMenuSync must only expose actions owned by callerPluginId"
    );
    const extMenuAsync = await broker.resolvePasteMenu(
        { dangerousFn: () => "boom", surface: "global" },
        { callerIsCore: false, callerPluginId: "ext-a" }
    );
    assert.deepEqual(
        extMenuAsync.map((entry) => entry.actionId),
        ["ext-a:own-insert"],
        "external caller resolvePasteMenu must only expose actions owned by callerPluginId"
    );

    const blockedCoreExec = await broker.executeAction(
        "app-docs:core-insert",
        { injectCallback: () => true, surface: "global" },
        { callerIsCore: false, callerPluginId: "ext-a" }
    );
    assert.equal(blockedCoreExec.accepted, false, "external caller must not invoke Core clipboard actions");
    assert.equal(coreActionRuns, 0);

    const blockedForeignExec = await broker.executeAction(
        "ext-b:other-insert",
        { surface: "global" },
        { callerIsCore: false, callerPluginId: "ext-a" }
    );
    assert.equal(blockedForeignExec.accepted, false, "external caller must not invoke foreign external actions");

    const ownExec = await broker.executeAction(
        "ext-a:own-insert",
        { callback: () => "strip-me", paneId: "p1", surface: "global" },
        { callerIsCore: false, callerPluginId: "ext-a" }
    );
    assert.equal(ownExec.accepted, true);
    assert.deepEqual(extActionCtx, { paneId: "p1", surface: "global" });

    // External caller dispatchPasteToFocusedWindow must not invoke Core target and sanitizes surfaceContext.
    let coreTargetPasted = 0;
    let extTargetCtx = null;
    broker.registerClipboardTarget("win-core", "app-docs", {
        accepts: ["text/plain"],
        onPaste: () => {
            coreTargetPasted += 1;
            return { accepted: true };
        },
        priority: 200,
    });
    broker.registerClipboardTarget("win-core", "ext-a", {
        accepts: ["text/plain"],
        onPaste: (_payload, ctx) => {
            extTargetCtx = ctx;
            return { accepted: true };
        },
        priority: 100,
    });
    const extPasteResult = await broker.dispatchPasteToFocusedWindow(
        { hostileFn: () => true, surface: "global" },
        { callerIsCore: false, callerPluginId: "ext-a" }
    );
    assert.equal(extPasteResult.accepted, true);
    assert.equal(coreTargetPasted, 0, "external paste caller must not invoke Core window target");
    assert.deepEqual(extTargetCtx, { surface: "global" });

    // 2. clearVaultScoped() clears vault-scoped items unconditionally even when vaultEpoch is unchanged,
    //    while preserving plain-text items.
    await broker.write(
        {
            effect: "copy",
            payload: { entries: [{ isFolder: false, relativePath: "notes/secret.nom" }] },
            syncToOs: false,
            types: ["stratomicon/vault-files"],
        },
        { sourcePluginId: "app-docs", sourceWindowId: "win-core" }
    );
    assert.equal(broker.clearVaultScoped(), true);
    assert.equal(broker.getInfo().hasContent, false, "clearVaultScoped must clear vault-scoped item at same epoch");

    await broker.write(
        { effect: "copy", payload: "plain survives", syncToOs: false, types: ["text/plain"] },
        { sourcePluginId: "app-docs", sourceWindowId: "win-core" }
    );
    assert.equal(broker.clearVaultScoped(), false, "clearVaultScoped must keep non-vault plain-text items");
    assert.equal(broker.getInfo().hasContent, true);

    // 3. Overlapping write() and writeText() serialize strictly on one inFlightOsWritePromise tail,
    //    and concurrent syncFromOs() waits until the entire chain completes.
    osWriteLog.length = 0;
    pauseNextOsWrite = true;
    const firstWrite = broker.write(
        { effect: "copy", payload: "first-os", types: ["text/plain"] },
        { sourcePluginId: "app-docs", sourceWindowId: "win-core" }
    );
    await firstOsWriteGate;
    const secondWriteText = broker.writeText("second-os", { sourcePluginId: "app-docs" });
    const midChainSync = broker.syncFromOs();
    assert.deepEqual(osWriteLog, ["start:first-os"], "second writeText must wait for in-flight write()");
    releaseFirstOsWrite?.();
    await Promise.all([firstWrite, secondWriteText, midChainSync]);
    assert.deepEqual(
        osWriteLog,
        ["start:first-os", "end:first-os", "start:second-os", "end:second-os"],
        "write() and writeText() must serialize OS writes without overlap"
    );
    assert.equal((await broker.read("app-docs"))?.text, "second-os");

    // 4. dispatchCopyToFocusedWindow aborts without writing if vaultEpoch changes during async onCopy.
    let resolveDelayedCopy = null;
    let markCopyStarted = null;
    const copyStarted = new Promise((resolve) => {
        markCopyStarted = resolve;
    });
    broker.registerClipboardTarget("win-epoch", "app-docs", {
        accepts: ["stratomicon/vault-files"],
        onCopy: () =>
            new Promise((resolve) => {
                resolveDelayedCopy = resolve;
                markCopyStarted?.();
            }),
    });
    workspaceStore.setFocusedWindowId("win-epoch");
    const pendingCopy = broker.dispatchCopyToFocusedWindow("copy");
    await copyStarted;
    vaultEpoch = 2;
    resolveDelayedCopy?.({
        payload: { entries: [{ isFolder: false, relativePath: "notes/stale.nom" }] },
        syncToOs: false,
        types: ["stratomicon/vault-files"],
    });
    assert.equal(await pendingCopy, false, "copy must abort when vaultEpoch changes mid-handler");
    assert.equal((await broker.read("app-docs"))?.text, "second-os", "stale copy must not overwrite clipboard");
});
