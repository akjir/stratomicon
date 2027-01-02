// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit tests for `plugins/core/app-media/ui/audio_artwork.js` covering ID3v2.2/v2.3/v2.4
 * (including unsynchronisation and Front Cover preference), FLAC `PICTURE`, Ogg Vorbis/Opus
 * `METADATA_BLOCK_PICTURE`, ISO BMFF/M4A `covr` (fast-start and tail `moov`), WAV `id3 ` chunks,
 * raster magic-byte verification, SVG / external-URL (`-->`) rejection, and bounded range reads.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    MAX_AUDIO_ARTWORK_BYTES,
    extractAudioArtworkForFile,
    extractAudioArtworkFromReader,
    parseEmbeddedAudioArtworkBytes,
    sniffSafeRasterMime,
} from "../../plugins/core/app-media/ui/audio_artwork.js";

const ENCODER = new TextEncoder();

const SAMPLE_JPEG = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
    0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0xff, 0xd9,
]);

const SAMPLE_PNG = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);

const SAMPLE_WEBP = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x18, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    0x0c, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

const SAMPLE_GIF = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00,
    0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x3b,
]);

const SAMPLE_SVG = ENCODER.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

function concatBytes(...parts) {
    let total = 0;
    for (const part of parts) {
        total += part.length;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

function encodeSynchsafe32(value) {
    return new Uint8Array([
        (value >>> 21) & 0x7f,
        (value >>> 14) & 0x7f,
        (value >>> 7) & 0x7f,
        value & 0x7f,
    ]);
}

function u32Be(value) {
    return new Uint8Array([
        (value >>> 24) & 0xff,
        (value >>> 16) & 0xff,
        (value >>> 8) & 0xff,
        value & 0xff,
    ]);
}

function u32Le(value) {
    return new Uint8Array([
        value & 0xff,
        (value >>> 8) & 0xff,
        (value >>> 16) & 0xff,
        (value >>> 24) & 0xff,
    ]);
}

function buildApicFrame(version, { description = "", encoding = 0, mime = "image/png", pictureType = 3, payload }) {
    const mimeBytes = concatBytes(ENCODER.encode(mime), new Uint8Array([0]));
    let descBytes;
    if (encoding === 1 || encoding === 2) {
        const chars = [];
        for (let i = 0; i < description.length; i += 1) {
            const code = description.charCodeAt(i);
            chars.push((code >>> 8) & 0xff, code & 0xff);
        }
        chars.push(0, 0);
        descBytes = new Uint8Array(chars);
    } else {
        descBytes = concatBytes(ENCODER.encode(description), new Uint8Array([0]));
    }
    const body = concatBytes(
        new Uint8Array([encoding]),
        mimeBytes,
        new Uint8Array([pictureType]),
        descBytes,
        payload
    );
    const sizeBytes = version === 4 ? encodeSynchsafe32(body.length) : u32Be(body.length);
    return concatBytes(ENCODER.encode("APIC"), sizeBytes, new Uint8Array([0, 0]), body);
}

function buildId3v2Tag(version, frames, flags = 0) {
    const body = concatBytes(...frames);
    return concatBytes(
        ENCODER.encode("ID3"),
        new Uint8Array([version, 0, flags]),
        encodeSynchsafe32(body.length),
        body
    );
}

function buildFlacPicturePayload({ mime = "image/jpeg", pictureType = 3, payload }) {
    const mimeBytes = ENCODER.encode(mime);
    const descBytes = ENCODER.encode("cover");
    return concatBytes(
        u32Be(pictureType),
        u32Be(mimeBytes.length),
        mimeBytes,
        u32Be(descBytes.length),
        descBytes,
        new Uint8Array(16),
        u32Be(payload.length),
        payload
    );
}

function buildFlacFile(blocks) {
    const parts = [ENCODER.encode("fLaC")];
    for (let index = 0; index < blocks.length; index += 1) {
        const { payload, type } = blocks[index];
        const isLast = index === blocks.length - 1 ? 0x80 : 0x00;
        const len = payload.length;
        parts.push(
            new Uint8Array([isLast | (type & 0x7f), (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff]),
            payload
        );
    }
    return concatBytes(...parts);
}

function buildOggPage(payload, sequenceNumber, granulePos = 0) {
    const segments = [];
    let remaining = payload.length;
    while (remaining >= 255) {
        segments.push(255);
        remaining -= 255;
    }
    segments.push(remaining);
    const header = concatBytes(
        ENCODER.encode("OggS"),
        new Uint8Array([0, 0]),
        u32Le(granulePos),
        u32Le(0),
        u32Le(1),
        u32Le(sequenceNumber),
        u32Le(0),
        new Uint8Array([segments.length]),
        new Uint8Array(segments)
    );
    return concatBytes(header, payload);
}

function buildIsoBox(type, payload) {
    return concatBytes(u32Be(8 + payload.length), ENCODER.encode(type), payload);
}

function makeMemoryReader(bytes) {
    let readCount = 0;
    let totalBytesRead = 0;
    return {
        getStats: () => ({ readCount, totalBytesRead }),
        async readRange(start, end) {
            readCount += 1;
            const slice = bytes.slice(start, Math.min(bytes.length, end + 1));
            totalBytesRead += slice.length;
            return { bytes: slice, totalBytes: bytes.length };
        },
    };
}

test("sniffSafeRasterMime validates JPEG, PNG, WebP, GIF and rejects SVG or short payloads", () => {
    assert.equal(sniffSafeRasterMime(SAMPLE_JPEG), "image/jpeg");
    assert.equal(sniffSafeRasterMime(SAMPLE_PNG), "image/png");
    assert.equal(sniffSafeRasterMime(SAMPLE_WEBP), "image/webp");
    assert.equal(sniffSafeRasterMime(SAMPLE_GIF), "image/gif");
    assert.equal(sniffSafeRasterMime(SAMPLE_SVG), null);
    assert.equal(sniffSafeRasterMime(new Uint8Array([0xff, 0xd8, 0xff])), null);
});

test("audio_artwork parses ID3v2.3/v2.4 APIC, ID3v2.2 PIC, unsync tags, and prefers Front Cover", () => {
    // 1. ID3v2.3 with Back Cover (4) first and Front Cover (3) second -> selects Front Cover.
    const id3v23 = buildId3v2Tag(3, [
        buildApicFrame(3, { mime: "image/gif", pictureType: 4, payload: SAMPLE_GIF }),
        buildApicFrame(3, {
            description: "Cover",
            encoding: 1,
            mime: "image/png",
            pictureType: 3,
            payload: SAMPLE_PNG,
        }),
    ]);
    const parsed23 = parseEmbeddedAudioArtworkBytes(id3v23);
    assert.equal(parsed23 !== null, true);
    assert.equal(parsed23.mimeType, "image/png");
    assert.deepEqual([...parsed23.bytes], [...SAMPLE_PNG]);

    // 2. ID3v2.4 tag-level unsynchronisation restores 0xFF 0x00 -> 0xFF inside JPEG payload.
    const unsyncedJpeg = [];
    for (const byte of SAMPLE_JPEG) {
        unsyncedJpeg.push(byte);
        if (byte === 0xff) {
            unsyncedJpeg.push(0x00);
        }
    }
    const apicV4 = buildApicFrame(4, {
        encoding: 3,
        mime: "image/jpeg",
        pictureType: 3,
        payload: new Uint8Array(unsyncedJpeg),
    });
    const id3v24Unsync = buildId3v2Tag(4, [apicV4], 0x80);
    const parsed24 = parseEmbeddedAudioArtworkBytes(id3v24Unsync);
    assert.equal(parsed24 !== null, true);
    assert.equal(parsed24.mimeType, "image/jpeg");
    assert.deepEqual([...parsed24.bytes], [...SAMPLE_JPEG]);

    // 3. ID3v2.2 PIC frame with 3-byte image format ("JPG").
    const picBody = concatBytes(
        new Uint8Array([0x00]),
        ENCODER.encode("JPG"),
        new Uint8Array([0x03, 0x00]),
        SAMPLE_JPEG
    );
    const picFrame = concatBytes(
        ENCODER.encode("PIC"),
        new Uint8Array([(picBody.length >>> 16) & 0xff, (picBody.length >>> 8) & 0xff, picBody.length & 0xff]),
        picBody
    );
    const id3v22 = buildId3v2Tag(2, [picFrame]);
    const parsed22 = parseEmbeddedAudioArtworkBytes(id3v22);
    assert.equal(parsed22 !== null, true);
    assert.equal(parsed22.mimeType, "image/jpeg");
    assert.deepEqual([...parsed22.bytes], [...SAMPLE_JPEG]);
});

test("audio_artwork rejects SVG payloads and external URL references (-->) inside ID3 and FLAC", () => {
    const svgId3 = buildId3v2Tag(3, [
        buildApicFrame(3, { mime: "image/svg+xml", pictureType: 3, payload: SAMPLE_SVG }),
    ]);
    assert.equal(parseEmbeddedAudioArtworkBytes(svgId3), null);

    const urlRefId3 = buildId3v2Tag(3, [
        buildApicFrame(3, {
            mime: "-->",
            pictureType: 3,
            payload: ENCODER.encode("https://evil.example/cover.jpg"),
        }),
    ]);
    assert.equal(parseEmbeddedAudioArtworkBytes(urlRefId3), null);

    const flacUrlRef = buildFlacFile([
        { payload: new Uint8Array(34), type: 0 },
        {
            payload: buildFlacPicturePayload({
                mime: "-->",
                payload: ENCODER.encode("https://evil.example/cover.png"),
            }),
            type: 6,
        },
    ]);
    assert.equal(parseEmbeddedAudioArtworkBytes(flacUrlRef), null);
});

test("audio_artwork parses FLAC PICTURE, Ogg Opus/Vorbis METADATA_BLOCK_PICTURE, M4A covr (fast-start + tail moov), and WAV id3 chunk", async () => {
    // 1. FLAC PICTURE block (prefers Front Cover type 3 over type 4).
    const flacBytes = buildFlacFile([
        { payload: new Uint8Array(34), type: 0 },
        { payload: buildFlacPicturePayload({ mime: "image/gif", pictureType: 4, payload: SAMPLE_GIF }), type: 6 },
        { payload: buildFlacPicturePayload({ mime: "image/webp", pictureType: 3, payload: SAMPLE_WEBP }), type: 6 },
    ]);
    const flacArt = parseEmbeddedAudioArtworkBytes(flacBytes);
    assert.equal(flacArt !== null, true);
    assert.equal(flacArt.mimeType, "image/webp");
    assert.deepEqual([...flacArt.bytes], [...SAMPLE_WEBP]);

    // 2. Ogg Opus OpusTags with Base64 METADATA_BLOCK_PICTURE.
    const flacPicB64 = Buffer.from(
        buildFlacPicturePayload({ mime: "image/png", pictureType: 3, payload: SAMPLE_PNG })
    ).toString("base64");
    const commentStr = ENCODER.encode(`METADATA_BLOCK_PICTURE=${flacPicB64}`);
    const vendorStr = ENCODER.encode("stratomicon");
    const opusTagsPacket = concatBytes(
        ENCODER.encode("OpusTags"),
        u32Le(vendorStr.length),
        vendorStr,
        u32Le(1),
        u32Le(commentStr.length),
        commentStr
    );
    const oggBytes = concatBytes(
        buildOggPage(concatBytes(ENCODER.encode("OpusHead"), new Uint8Array(11)), 0),
        buildOggPage(opusTagsPacket, 1)
    );
    const oggArt = parseEmbeddedAudioArtworkBytes(oggBytes);
    assert.equal(oggArt !== null, true);
    assert.equal(oggArt.mimeType, "image/png");
    assert.deepEqual([...oggArt.bytes], [...SAMPLE_PNG]);

    // 3. M4A with tail moov placed after a 200 KiB mdat atom -> extracted via bounded range reader.
    const ftyp = buildIsoBox("ftyp", ENCODER.encode("M4A \x00\x00\x00\x00M4A isom"));
    const mdat = buildIsoBox("mdat", new Uint8Array(200 * 1024));
    const dataPayload = concatBytes(u32Be(13), u32Be(0), SAMPLE_JPEG);
    const covr = buildIsoBox("covr", buildIsoBox("data", dataPayload));
    const ilst = buildIsoBox("ilst", covr);
    const meta = buildIsoBox("meta", concatBytes(new Uint8Array(4), ilst));
    const moov = buildIsoBox("moov", buildIsoBox("udta", meta));
    const tailM4a = concatBytes(ftyp, mdat, moov);

    const m4aReader = makeMemoryReader(tailM4a);
    const m4aArt = await extractAudioArtworkFromReader({
        readRange: m4aReader.readRange,
    });
    assert.equal(m4aArt !== null, true);
    assert.equal(m4aArt.mimeType, "image/jpeg");
    assert.deepEqual([...m4aArt.bytes], [...SAMPLE_JPEG]);
    assert.equal(m4aReader.getStats().readCount <= 4, true);

    // 4. WAV RIFF with trailing `id3 ` chunk after audio `data` chunk.
    const fmtChunk = concatBytes(ENCODER.encode("fmt "), u32Le(16), new Uint8Array(16));
    const dataChunk = concatBytes(ENCODER.encode("data"), u32Le(160 * 1024), new Uint8Array(160 * 1024));
    const wavId3Payload = buildId3v2Tag(3, [
        buildApicFrame(3, { mime: "image/gif", pictureType: 3, payload: SAMPLE_GIF }),
    ]);
    const id3Chunk = concatBytes(
        ENCODER.encode("id3 "),
        u32Le(wavId3Payload.length),
        wavId3Payload,
        wavId3Payload.length % 2 === 1 ? new Uint8Array([0]) : new Uint8Array(0)
    );
    const riffBody = concatBytes(ENCODER.encode("WAVE"), fmtChunk, dataChunk, id3Chunk);
    const wavBytes = concatBytes(ENCODER.encode("RIFF"), u32Le(riffBody.length), riffBody);

    const wavReader = makeMemoryReader(wavBytes);
    const wavArt = await extractAudioArtworkFromReader({
        readRange: wavReader.readRange,
    });
    assert.equal(wavArt !== null, true);
    assert.equal(wavArt.mimeType, "image/gif");
    assert.deepEqual([...wavArt.bytes], [...SAMPLE_GIF]);
});

test("audio_artwork enforces MAX_AUDIO_ARTWORK_BYTES ceiling on oversized embedded payloads", () => {
    const oversized = new Uint8Array(MAX_AUDIO_ARTWORK_BYTES + 32);
    oversized.set(SAMPLE_PNG, 0);
    const flacOversized = buildFlacFile([
        { payload: new Uint8Array(34), type: 0 },
        { payload: buildFlacPicturePayload({ mime: "image/png", pictureType: 3, payload: oversized }), type: 6 },
    ]);
    assert.equal(parseEmbeddedAudioArtworkBytes(flacOversized), null);
});

test("extractAudioArtworkForFile falls back to Base64 only when range probe fails, not when audio lacks cover art", async () => {
    const id3WithArt = buildId3v2Tag(3, [
        buildApicFrame(3, { mime: "image/png", pictureType: 3, payload: SAMPLE_PNG }),
    ]);
    const id3Base64 = Buffer.from(id3WithArt).toString("base64");

    // 1. When initial range probe returns null, falls back cleanly to bounded Base64 read.
    let base64Reads = 0;
    const recovered = await extractAudioArtworkForFile({
        file: { relativePath: "audio/cover.mp3", sizeBytes: id3WithArt.length, sourceKind: "vault" },
        transport: {
            async readVaultFileBase64() {
                base64Reads += 1;
                return { bytesBase64: id3Base64 };
            },
            async readVaultFileRange() {
                return null;
            },
        },
    });
    assert.equal(base64Reads, 1);
    assert.equal(recovered !== null && recovered.mimeType === "image/png", true);

    // 2. When range probe succeeds on a file without embedded artwork, skips Base64 fallback entirely.
    let skippedBase64Reads = 0;
    const plainMp3 = new Uint8Array(64);
    const none = await extractAudioArtworkForFile({
        file: { relativePath: "audio/plain.mp3", sizeBytes: plainMp3.length, sourceKind: "vault" },
        transport: {
            async readVaultFileBase64() {
                skippedBase64Reads += 1;
                return { bytesBase64: id3Base64 };
            },
            async readVaultFileRange() {
                return { bytes: plainMp3, totalBytes: plainMp3.length };
            },
        },
    });
    assert.equal(none, null);
    assert.equal(skippedBase64Reads, 0, "must not read full Base64 after successful range probe");
});

test("extractAudioArtworkForFile enforces pre-decode Base64 cap even when sizeBytes is 0 and emits media.audio.artwork_probe trace", async () => {
    const oversizedBase64 = "A".repeat(45_000_000);
    let atobCalled = 0;
    /** @type {Array<{ event: string, fields: Record<string, unknown> }>} */
    const traceLogs = [];
    const logSpy = {
        trace(event, fields) {
            traceLogs.push({ event, fields: fields ?? {} });
        },
    };

    const blocked = await extractAudioArtworkForFile({
        file: { relativePath: "audio/huge-unreported.mp3", sizeBytes: 0, sourceKind: "vault" },
        globalObject: /** @type {any} */ ({
            atob(input) {
                atobCalled += 1;
                return globalThis.atob(input);
            },
            performance: { now: () => 123 },
        }),
        log: /** @type {any} */ (logSpy),
        transport: {
            async readVaultFileBase64() {
                return { bytesBase64: oversizedBase64 };
            },
            async readVaultFileRange() {
                return null;
            },
        },
    });
    assert.equal(blocked, null);
    assert.equal(atobCalled, 0, "oversized Base64 must be rejected BEFORE calling atob even when sizeBytes is 0");

    const probeTrace = traceLogs.find((entry) => entry.event === "media.audio.artwork_probe");
    assert.equal(probeTrace !== undefined, true, "must emit media.audio.artwork_probe trace");
    assert.equal(typeof probeTrace.fields.duration_ms, "number");
    assert.equal(probeTrace.fields.found, false);
    assert.equal(JSON.stringify(probeTrace).includes("huge-unreported"), false);
});
