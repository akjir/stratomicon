// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    ClipboardItem,
    CustomPluginClipboardData,
    NomBlocksClipboardData,
    NomEntitiesClipboardData,
    SystemFsEntriesClipboardData,
    TextClipboardData,
    VaultFilesClipboardData,
    createClipboardItemFromOsSnapshot,
    createClipboardItemFromSpec,
} from "../../frontend/shared/clipboard_model.js";
import {
    STANDARD_TRANSFER_TYPES,
    matchesClipboardHints,
    normalizeClipboardActionSpec,
    normalizeClipboardPasteResult,
} from "../../frontend/shared/data_transfer.js";

test("STANDARD_TRANSFER_TYPES includes stratomicon/nom-blocks and text/plain", () => {
    assert.ok(STANDARD_TRANSFER_TYPES.includes("stratomicon/nom-blocks"));
    assert.ok(STANDARD_TRANSFER_TYPES.includes("stratomicon/nom-entities"));
    assert.ok(STANDARD_TRANSFER_TYPES.includes("stratomicon/system-fs-entries"));
    assert.ok(STANDARD_TRANSFER_TYPES.includes("stratomicon/vault-files"));
    assert.ok(STANDARD_TRANSFER_TYPES.includes("text/plain"));
});

test("typed clipboard classes validate payloads, derive hints, and project clean OS text", () => {
    const vaultFiles = VaultFilesClipboardData.fromRaw({
        entries: [
            { entityId: "abc1234567", isDir: false, name: "Note.nom", relativePath: "docs/Note.nom" },
            { isDir: false, mimeType: "image/png", name: "photo.png", relativePath: "assets/photo.png" },
        ],
    });
    assert.ok(vaultFiles instanceof VaultFilesClipboardData);
    assert.equal(vaultFiles.getItemCount(), 2);
    assert.equal(vaultFiles.allAudio, false);
    assert.equal(vaultFiles.allNom, false);
    assert.equal(vaultFiles.allImages, false);
    assert.equal(vaultFiles.allVideos, false);
    assert.equal(vaultFiles.toOsText(), "docs/Note.nom\nassets/photo.png");
    assert.deepEqual(vaultFiles.toHints(), {
        allAudio: false,
        allImages: false,
        allNom: false,
        allVideos: false,
        hasEntityIds: true,
        hasFiles: true,
        hasFolders: false,
        itemCount: 2,
    });

    const imageOnly = VaultFilesClipboardData.fromRaw([
        { isDir: false, name: "diagram.webp", relativePath: "images/diagram.webp" },
    ]);
    assert.ok(imageOnly);
    assert.equal(imageOnly.allAudio, false);
    assert.equal(imageOnly.allImages, true);
    assert.equal(imageOnly.allVideos, false);
    assert.equal(imageOnly.toPreview().icon, "image");

    const videoOnly = VaultFilesClipboardData.fromRaw([
        { isDir: false, mimeType: "video/mp4", name: "demo.mp4", relativePath: "videos/demo.mp4" },
    ]);
    assert.ok(videoOnly);
    assert.equal(videoOnly.allAudio, false);
    assert.equal(videoOnly.allImages, false);
    assert.equal(videoOnly.allVideos, true);
    assert.equal(videoOnly.toHints().allVideos, true);
    assert.equal(videoOnly.toPreview().icon, "video");

    const wmvVideoOnly = VaultFilesClipboardData.fromRaw([
        { isDir: false, name: "legacy.wmv", relativePath: "videos/legacy.wmv" },
    ]);
    assert.ok(wmvVideoOnly);
    assert.equal(wmvVideoOnly.allAudio, false);
    assert.equal(wmvVideoOnly.allImages, false);
    assert.equal(wmvVideoOnly.allVideos, true);
    assert.equal(wmvVideoOnly.toHints().allVideos, true);
    assert.equal(wmvVideoOnly.toPreview().icon, "video");

    for (const fileName of ["legacy.avi", "disc.mpg", "disc.mpeg", "mobile.3gp", "stream.rm"]) {
        const singleVideo = VaultFilesClipboardData.fromRaw([
            { isDir: false, name: fileName, relativePath: `videos/${fileName}` },
        ]);
        assert.ok(singleVideo, `expected VaultFilesClipboardData for ${fileName}`);
        assert.equal(singleVideo.allVideos, true);
        assert.equal(singleVideo.toHints().allVideos, true);
        assert.equal(singleVideo.toPreview().icon, "video");
    }

    const legacyVideos = VaultFilesClipboardData.fromRaw([
        { isDir: false, name: "legacy.avi", relativePath: "videos/legacy.avi" },
        { isDir: false, name: "disc.mpg", relativePath: "videos/disc.mpg" },
        { isDir: false, name: "disc.mpeg", relativePath: "videos/disc.mpeg" },
        { isDir: false, name: "mobile.3gp", relativePath: "videos/mobile.3gp" },
        { isDir: false, name: "stream.rm", relativePath: "videos/stream.rm" },
    ]);
    assert.ok(legacyVideos);
    assert.equal(legacyVideos.allVideos, true);
    assert.equal(legacyVideos.toHints().allVideos, true);
    assert.equal(legacyVideos.toPreview().icon, "files");

    const rmByMimeOnly = VaultFilesClipboardData.fromRaw([
        {
            isDir: false,
            mimeType: "application/vnd.rn-realmedia",
            name: "stream",
            relativePath: "videos/stream",
        },
    ]);
    assert.ok(rmByMimeOnly);
    assert.equal(rmByMimeOnly.allVideos, true);

    const audioOnly = VaultFilesClipboardData.fromRaw([
        { isDir: false, mimeType: "audio/mpeg", name: "theme.mp3", relativePath: "audio/theme.mp3" },
    ]);
    assert.ok(audioOnly);
    assert.equal(audioOnly.allAudio, true);
    assert.equal(audioOnly.allImages, false);
    assert.equal(audioOnly.allVideos, false);
    assert.equal(audioOnly.toHints().allAudio, true);
    assert.equal(audioOnly.toPreview().icon, "music");

    const systemVideo = SystemFsEntriesClipboardData.fromRaw([
        { isDir: false, mimeType: "video/webm", name: "clip.webm", path: "/tmp/clip.webm" },
    ]);
    assert.ok(systemVideo);
    assert.equal(systemVideo.allAudio, false);
    assert.equal(systemVideo.allVideos, true);
    assert.equal(systemVideo.toPreview().icon, "video");

    const systemAudio = SystemFsEntriesClipboardData.fromRaw([
        { isDir: false, mimeType: "audio/flac", name: "track.flac", path: "/tmp/track.flac" },
    ]);
    assert.ok(systemAudio);
    assert.equal(systemAudio.allAudio, true);
    assert.equal(systemAudio.toHints().allAudio, true);
    assert.equal(systemAudio.toPreview().icon, "music");

    const entities = NomEntitiesClipboardData.fromRaw([
        { directive: "document", entityId: "1234567890", relativePath: "Notes.nom", title: "Notes" },
    ]);
    assert.ok(entities instanceof NomEntitiesClipboardData);
    assert.equal(entities.toOsText(), "[[1234567890|Notes]]");

    const blocks = NomBlocksClipboardData.fromRaw({
        blocks: [{ directive: "text", id: "blk-1", members: [] }],
        rawNom: "text blk-1 2026-12-28T00:00:00Z {\n}\n",
        sourceEntityDirective: "document",
        sourceEntityId: "1234567890",
        textFallback: "Hello block",
    });
    assert.ok(blocks instanceof NomBlocksClipboardData);
    assert.equal(blocks.toOsText(), "Hello block");
    assert.equal(blocks.toHints().firstDirective, "text");

    const custom = CustomPluginClipboardData.fromRaw(
        "plugin:app-table/row",
        { cells: ["A", "B"] },
        "A\tB"
    );
    assert.ok(custom instanceof CustomPluginClipboardData);
    assert.equal(custom.toOsText(), "A\tB");

    assert.equal(TextClipboardData.fromRaw("bad\0text"), null);
    assert.equal(CustomPluginClipboardData.fromRaw("invalid/type", { ok: true }), null);
});

test("ClipboardItem separates privacy-safe toInfo from payload and isolates samePluginMeta", () => {
    const built = createClipboardItemFromSpec(
        {
            dataByType: {
                "stratomicon/nom-entities": [
                    { directive: "document", entityId: "abc1234567", relativePath: "Alpha.nom", title: "Alpha" },
                ],
                "stratomicon/vault-files": {
                    entries: [
                        { entityId: "abc1234567", isDir: false, name: "Alpha.nom", relativePath: "Alpha.nom" },
                    ],
                },
            },
            effect: "cut",
            samePluginMeta: { internalToken: "secret-only-for-owner" },
            types: ["stratomicon/vault-files", "stratomicon/nom-entities"],
        },
        {
            createdAtMs: 1_700_000_000_000,
            id: "clip-1",
            revision: 1,
            sourcePluginId: "app-docs",
            sourceWindowId: "win-1",
            vaultEpoch: 3,
        }
    );
    assert.equal(built.ok, true);
    const item = built.value;
    assert.ok(item instanceof ClipboardItem);
    assert.equal(item.isVaultScoped(), true);
    assert.equal(item.effect, "cut");
    assert.equal(item.toOsText(), "Alpha.nom");

    const info = item.toInfo();
    assert.equal(info.hasContent, true);
    assert.equal(info.effect, "cut");
    assert.equal("payload" in info, false);
    assert.equal("dataByType" in info, false);
    assert.equal("samePluginMeta" in info, false);

    const sameOwnerPayload = item.toPayload("app-docs");
    assert.deepEqual(sameOwnerPayload.samePluginMeta, { internalToken: "secret-only-for-owner" });
    const otherPluginPayload = item.toPayload("ext-files");
    assert.equal(otherPluginPayload.samePluginMeta, null);
});

test("createClipboardItemFromOsSnapshot hydrates file lists and text cleanly", () => {
    const fileItem = createClipboardItemFromOsSnapshot(
        {
            byteLength: 32,
            fingerprint: "abc",
            itemCount: 2,
            kind: "files",
            paths: ["/tmp/photo.png", "/tmp/diagram.jpg"],
            text: null,
        },
        { id: "clip-os-1", revision: 2 }
    );
    assert.ok(fileItem instanceof ClipboardItem);
    assert.deepEqual(fileItem.types, ["stratomicon/system-fs-entries", "text/plain"]);
    assert.equal(fileItem.sourceOrigin, "os");
    assert.equal(fileItem.hints.allImages, true);
    assert.equal(fileItem.toOsText(), "/tmp/photo.png\n/tmp/diagram.jpg");
    assert.ok(fileItem.get("stratomicon/system-fs-entries") instanceof SystemFsEntriesClipboardData);

    const textItem = createClipboardItemFromOsSnapshot(
        {
            byteLength: 5,
            fingerprint: "def",
            itemCount: 1,
            kind: "text",
            paths: null,
            text: "Hello",
        },
        { id: "clip-os-2", revision: 3 }
    );
    assert.ok(textItem);
    assert.deepEqual(textItem.types, ["text/plain"]);
    assert.equal(textItem.toOsText(), "Hello");

    assert.equal(
        createClipboardItemFromOsSnapshot(
            { byteLength: 0, fingerprint: "000", itemCount: 0, kind: "empty", paths: null, text: null },
            { id: "clip-os-3", revision: 4 }
        ),
        null
    );
});

test("normalizeClipboardActionSpec, matchesClipboardHints, and normalizeClipboardPasteResult enforce contracts", () => {
    const valid = normalizeClipboardActionSpec(
        {
            accepts: ["stratomicon/vault-files", "stratomicon/system-fs-entries"],
            icon: "image",
            id: "insert-image-block",
            label: "Insert image block",
            priority: 120,
            surfaces: ["nom-editor"],
            whenHints: { allImages: true },
        },
        "app-media"
    );
    assert.equal(valid.ok, true);
    assert.equal(valid.value.actionId, "app-media:insert-image-block");
    assert.equal(matchesClipboardHints(valid.value.whenHints, { allImages: true, itemCount: 1 }), true);
    assert.equal(matchesClipboardHints(valid.value.whenHints, { allImages: false }), false);

    assert.equal(normalizeClipboardActionSpec({ id: "BAD ID", label: "x", accepts: ["text/plain"], surfaces: ["global"] }, "ext").ok, false);
    assert.deepEqual(normalizeClipboardPasteResult(true, "cut"), {
        accepted: true,
        consumeCut: true,
        effect: "cut",
        message: null,
    });
    assert.deepEqual(normalizeClipboardPasteResult({ accepted: true, consumeCut: false }, "cut"), {
        accepted: true,
        consumeCut: false,
        effect: "cut",
        message: null,
    });
    assert.deepEqual(normalizeClipboardPasteResult(false, "copy"), {
        accepted: false,
        consumeCut: false,
        effect: "none",
        message: null,
    });
});

test("clipboard_model rejects traversal, BiDi, control chars, and oversized paths while hashing browser snapshots safely", async () => {
    const { readClipboardSnapshotWithFallback } = await import("../../frontend/shared/clipboard.js");
    const { sanitizeExternalSurfaceContext } = await import("../../frontend/shared/data_transfer.js");

    // Traversal, leading slash, backslash, BiDi override, NUL, and >4096 paths must be stripped.
    assert.equal(
        VaultFilesClipboardData.fromRaw({
            entries: [
                { relativePath: "../secret.nom" },
                { relativePath: "notes/../../etc/passwd" },
                { relativePath: "/abs/path.nom" },
                { relativePath: "win\\back.nom" },
                { relativePath: "notes/\u202ebad.nom" },
                { relativePath: "notes/nul\0.nom" },
                { relativePath: "a".repeat(4097) },
            ],
        }),
        null
    );
    const mixedVault = VaultFilesClipboardData.fromRaw({
        entries: [
            { relativePath: "../escape.nom" },
            { entityId: "bad\u202eid", relativePath: "notes/good.nom" },
        ],
    });
    assert.ok(mixedVault);
    assert.equal(mixedVault.entries.length, 1);
    assert.equal(mixedVault.entries[0].relativePath, "notes/good.nom");
    assert.equal(mixedVault.entries[0].entityId, null);

    // SystemFsEntries rejects control and BiDi override characters.
    assert.equal(
        SystemFsEntriesClipboardData.fromRaw(["/tmp/ok\u202e.png", "/tmp/bad\u0007.txt"]),
        null
    );

    // Browser fallback fingerprint must never leak raw clipboard secrets and must distinguish mid-string edits.
    const secretA = "super-secret-password-AAAA-end";
    const secretB = "super-secret-password-BBBB-end";
    const snapA = await readClipboardSnapshotWithFallback({
        globalObject: { navigator: { clipboard: { async readText() { return secretA; } } } },
        transport: null,
    });
    const snapB = await readClipboardSnapshotWithFallback({
        globalObject: { navigator: { clipboard: { async readText() { return secretB; } } } },
        transport: null,
    });
    assert.ok(snapA && snapB);
    assert.equal(snapA.fingerprint.includes("super-secret"), false);
    assert.notEqual(snapA.fingerprint, snapB.fingerprint);

    // sanitizeExternalSurfaceContext strips functions, prototype keys, and non-plain objects.
    const cleanCtx = sanitizeExternalSurfaceContext({
        insertBlocks: () => true,
        insertText: () => true,
        nested: { fn: () => false, keep: 42 },
        paneId: "win-1",
        surface: "nom-editor",
    });
    assert.deepEqual(cleanCtx, { nested: { keep: 42 }, paneId: "win-1", surface: "nom-editor" });
});

test("ClipboardData, SystemFsEntriesClipboardData, and ClipboardItem project validated OS file lists via toOsFiles", () => {
    const textData = TextClipboardData.fromRaw("plain text");
    assert.ok(textData);
    assert.equal(textData.toOsFiles(), null);

    const vaultData = VaultFilesClipboardData.fromRaw([{ relativePath: "notes/alpha.nom" }]);
    assert.ok(vaultData);
    assert.equal(vaultData.toOsFiles(), null);

    const posixFs = SystemFsEntriesClipboardData.fromRaw([
        { isDir: false, path: "/home/alice/docs/one.pdf" },
        { isDir: true, path: "/home/alice/docs/folder" },
    ]);
    assert.ok(posixFs);
    assert.deepEqual(posixFs.toOsFiles(), [
        "/home/alice/docs/one.pdf",
        "/home/alice/docs/folder",
    ]);

    const winFs = SystemFsEntriesClipboardData.fromRaw([
        "C:\\Users\\alice\\photo.png",
        "D:/Projects/-draft.nom",
    ]);
    assert.ok(winFs);
    assert.deepEqual(winFs.toOsFiles(), [
        "C:\\Users\\alice\\photo.png",
        "D:/Projects/-draft.nom",
    ]);

    // Any relative or traversal entry fails closed so partial file lists are never written silently.
    const unsafeFs = SystemFsEntriesClipboardData.fromRaw([
        "/home/alice/ok.txt",
        "relative/bad.txt",
    ]);
    assert.ok(unsafeFs);
    assert.equal(unsafeFs.toOsFiles(), null);

    const traversalFs = SystemFsEntriesClipboardData.fromRaw(["/home/alice/../secret.txt"]);
    assert.ok(traversalFs);
    assert.equal(traversalFs.toOsFiles(), null);

    // Dual-representation ClipboardItem (vault-files + system-fs-entries) projects absolute OS files.
    const dualBuilt = createClipboardItemFromSpec(
        {
            dataByType: {
                "stratomicon/system-fs-entries": {
                    entries: [{ isDir: false, path: "/vault/notes/Alpha.nom" }],
                },
                "stratomicon/vault-files": {
                    entries: [{ isDir: false, relativePath: "notes/Alpha.nom" }],
                },
            },
            effect: "cut",
            types: ["stratomicon/vault-files", "stratomicon/system-fs-entries"],
        },
        { id: "clip-dual", revision: 9, sourcePluginId: "app-docs", vaultEpoch: 1 }
    );
    assert.equal(dualBuilt.ok, true);
    assert.deepEqual(dualBuilt.value.toOsFiles(), ["/vault/notes/Alpha.nom"]);
    assert.equal(dualBuilt.value.toOsText(), "notes/Alpha.nom");
});
