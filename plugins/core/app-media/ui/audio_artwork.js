// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, bounded, magic-byte-verified embedded cover artwork extractor for `app-media` audio files.
 *
 * Supports ID3v2 (`PIC` v2.2 and `APIC` v2.3/v2.4 with unsynchronisation), FLAC `PICTURE` blocks,
 * Ogg Vorbis/Opus `METADATA_BLOCK_PICTURE`, ISO BMFF/M4A `moov -> udta -> meta -> ilst -> covr`
 * (fast-start and tail `moov`), and RIFF/WAVE `id3 ` chunks. Rejects SVG, `"-->"` URLs, and
 * oversized payloads.
 */

import { MAX_MEDIA_BLOB_FALLBACK_BYTES, decodeBase64ToBytes } from "./media_model.js";
import {
    emitMediaLog,
    measureMediaDurationMs,
    readMediaPerfNow,
} from "./media_playback_diagnostics.js";
import {
    MAX_MEDIA_BASE64_BYTES,
    isSafeRasterArtworkMime,
    isWithinBase64ByteCap,
} from "./media_security.js";

export const MAX_AUDIO_ARTWORK_BYTES = 4 * 1024 * 1024;
export const MAX_AUDIO_ARTWORK_RANGE_READS = 6;
export const MAX_AUDIO_ARTWORK_TAG_SCAN_BYTES = 4 * 1024 * 1024;

const ASCII_DECODE_CHUNK_BYTES = 12_288;
const INITIAL_PROBE_BYTES = 131_072;
const LATIN1_DECODER =
    typeof globalThis.TextDecoder === "function" ? new TextDecoder("latin1") : null;
const MAX_RANGE_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_ITEMS = 512;
const MIN_RASTER_IMAGE_BYTES = 16;
const PICTURE_TYPE_FRONT_COVER = 3;

/**
 * @typedef {{ bytes: Uint8Array, mimeType: "image/gif" | "image/jpeg" | "image/png" | "image/webp" }} ExtractedAudioArtwork
 */

/**
 * Extracts validated embedded raster cover artwork for a vault or system audio file.
 * Uses bounded byte-range reads first and falls back to bounded Base64 (`<= 32 MiB`) only when
 * range transport is unavailable or the initial range probe fails completely.
 * @param {{
 *   file: {
 *     readBase64?: (() => Promise<{ bytesBase64?: string } | null>) | null,
 *     readByteRange?: ((start: number, end: number, options?: { signal?: AbortSignal | null } | null) => Promise<{ bytes: Uint8Array, totalBytes: number | null } | null>) | null,
 *     relativePath: string,
 *     sizeBytes: number,
 *     sourceKind: "vault" | "system",
 *   },
 *   globalObject?: StratomiconGlobalObject,
 *   log?: Readonly<PluginLogApi> | null,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Extraction dependencies.
 * @returns {Promise<ExtractedAudioArtwork | null>}
 */
export async function extractAudioArtworkForFile(options) {
    const { file, globalObject = globalThis, log = null, signal = null, transport = null } = options;
    if (signal?.aborted) {
        return null;
    }

    const startedAtMs = readMediaPerfNow(globalObject);
    const emitArtworkProbeTrace = (artwork, viaRange) => {
        if (signal?.aborted) {
            return;
        }
        emitMediaLog(log, "trace", "media.audio.artwork_probe", {
            duration_ms: measureMediaDurationMs(startedAtMs, globalObject),
            found: artwork !== null,
            sourceKind: file.sourceKind,
            viaRange,
        });
    };

    const rangeReader = resolveFileRangeReader(file, transport, signal);
    if (rangeReader !== null) {
        const rangeOutcome = await extractAudioArtworkWithStatus({
            globalObject,
            readRange: rangeReader,
            signal,
        });
        if (signal?.aborted) {
            return null;
        }
        if (!rangeOutcome.probeFailed) {
            const safeArtwork =
                rangeOutcome.artwork !== null && isSafeRasterArtworkMime(rangeOutcome.artwork.mimeType)
                    ? rangeOutcome.artwork
                    : null;
            emitArtworkProbeTrace(safeArtwork, true);
            return safeArtwork;
        }
    }

    if (
        typeof file.sizeBytes === "number" &&
        Number.isFinite(file.sizeBytes) &&
        file.sizeBytes > MAX_MEDIA_BLOB_FALLBACK_BYTES
    ) {
        emitArtworkProbeTrace(null, false);
        return null;
    }

    const binaryPayload = await readAudioFallbackBase64(file, transport);
    if (signal?.aborted || typeof binaryPayload?.bytesBase64 !== "string") {
        emitArtworkProbeTrace(null, false);
        return null;
    }
    if (!isWithinBase64ByteCap(binaryPayload.bytesBase64, MAX_MEDIA_BASE64_BYTES)) {
        emitArtworkProbeTrace(null, false);
        return null;
    }
    const rawBytes = decodeBase64ToBytes(binaryPayload.bytesBase64, globalObject);
    if (rawBytes === null || rawBytes.length < MIN_RASTER_IMAGE_BYTES) {
        emitArtworkProbeTrace(null, false);
        return null;
    }
    const parsedArtwork = parseEmbeddedAudioArtworkBytes(rawBytes, globalObject);
    const safeArtwork =
        parsedArtwork !== null && isSafeRasterArtworkMime(parsedArtwork.mimeType)
            ? parsedArtwork
            : null;
    emitArtworkProbeTrace(safeArtwork, false);
    return safeArtwork;
}

/**
 * Extracts embedded raster cover artwork from an arbitrary-size audio file via bounded range reads.
 * @param {{
 *   globalObject?: StratomiconGlobalObject,
 *   readRange: (start: number, end: number) => Promise<{ bytes: Uint8Array, totalBytes: number | null } | null>,
 *   signal?: AbortSignal | null,
 * }} options Range reader configuration.
 * @returns {Promise<ExtractedAudioArtwork | null>}
 */
export async function extractAudioArtworkFromReader(options) {
    return (await extractAudioArtworkWithStatus(options)).artwork;
}

/**
 * Synchronously parses embedded raster artwork from an in-memory audio container buffer.
 * @param {Uint8Array} bytes Complete or header-prefix audio file bytes.
 * @param {StratomiconGlobalObject} [globalObject] Global scope providing `atob`.
 * @returns {ExtractedAudioArtwork | null}
 */
export function parseEmbeddedAudioArtworkBytes(bytes, globalObject = globalThis) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 12) {
        return null;
    }
    if (matchesAscii(bytes, 0, "ID3")) {
        return parseId3v2Artwork(bytes);
    }
    if (matchesAscii(bytes, 0, "fLaC")) {
        return parseFlacArtwork(bytes);
    }
    if (matchesAscii(bytes, 0, "OggS")) {
        return parseOggArtworkState(bytes, globalObject).artwork;
    }
    if (looksLikeIsoBmffHeader(bytes)) {
        return parseIsoBmffArtworkFromBuffer(bytes);
    }
    if (matchesAscii(bytes, 0, "RIFF") && matchesAscii(bytes, 8, "WAVE")) {
        return parseWavId3Artwork(bytes);
    }
    return null;
}

/**
 * Verifies leading magic bytes and byte ceiling for safe raster image formats only
 * (`image/jpeg`, `image/png`, `image/webp`, `image/gif`). Rejects SVG, active content, and text.
 * @param {Uint8Array} bytes Candidate image payload bytes.
 * @returns {"image/gif" | "image/jpeg" | "image/png" | "image/webp" | null}
 */
export function sniffSafeRasterMime(bytes) {
    if (
        !(bytes instanceof Uint8Array) ||
        bytes.length < MIN_RASTER_IMAGE_BYTES ||
        bytes.length > MAX_AUDIO_ARTWORK_BYTES
    ) {
        return null;
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return "image/jpeg";
    }
    if (
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47 &&
        bytes[4] === 0x0d &&
        bytes[5] === 0x0a &&
        bytes[6] === 0x1a &&
        bytes[7] === 0x0a
    ) {
        return "image/png";
    }
    if (matchesAscii(bytes, 0, "RIFF") && matchesAscii(bytes, 8, "WEBP")) {
        return "image/webp";
    }
    if (matchesAscii(bytes, 0, "GIF87a") || matchesAscii(bytes, 0, "GIF89a")) {
        return "image/gif";
    }
    return null;
}

/**
 * Appends contiguous chunks onto `prefixBytes` until `targetLength` bytes are buffered.
 * @param {Uint8Array} prefixBytes Leading buffered bytes starting at offset `0`.
 * @param {number} targetLength Desired prefix byte length.
 * @param {number | null} totalBytes Known total resource byte size.
 * @param {(start: number, length: number) => Promise<{ bytes: Uint8Array, totalBytes: number | null } | null>} readChunk Bounded range reader.
 * @returns {Promise<Uint8Array>}
 */
async function ensurePrefixBytes(prefixBytes, targetLength, totalBytes, readChunk) {
    const cappedTarget =
        totalBytes !== null
            ? Math.min(targetLength, totalBytes, MAX_AUDIO_ARTWORK_TAG_SCAN_BYTES)
            : Math.min(targetLength, MAX_AUDIO_ARTWORK_TAG_SCAN_BYTES);
    if (prefixBytes.length >= cappedTarget) {
        return prefixBytes;
    }
    /** @type {Array<Uint8Array>} */
    const segments = [prefixBytes];
    let currentLength = prefixBytes.length;
    while (currentLength < cappedTarget) {
        const next = await readChunk(currentLength, cappedTarget - currentLength);
        if (next === null || next.bytes.length === 0) {
            break;
        }
        segments.push(next.bytes);
        currentLength += next.bytes.length;
        if (next.totalBytes !== null && currentLength >= next.totalBytes) {
            break;
        }
    }
    return mergeByteSegments(segments, currentLength);
}

/**
 * Runs bounded range-based artwork extraction and reports whether the initial probe failed.
 * @param {{
 *   globalObject?: StratomiconGlobalObject,
 *   readRange: (start: number, end: number) => Promise<{ bytes: Uint8Array, totalBytes: number | null } | null>,
 *   signal?: AbortSignal | null,
 * }} options Range reader configuration.
 * @returns {Promise<{ artwork: ExtractedAudioArtwork | null, probeFailed: boolean }>}
 */
async function extractAudioArtworkWithStatus(options) {
    const { globalObject = globalThis, readRange, signal = null } = options;
    if (signal?.aborted || typeof readRange !== "function") {
        return { artwork: null, probeFailed: true };
    }

    const budget = { bytesRead: 0, reads: 0 };
    const readChunk = async (start, length) => {
        if (
            signal?.aborted ||
            budget.reads >= MAX_AUDIO_ARTWORK_RANGE_READS ||
            budget.bytesRead >= MAX_AUDIO_ARTWORK_TAG_SCAN_BYTES ||
            !Number.isSafeInteger(start) ||
            start < 0 ||
            !Number.isSafeInteger(length) ||
            length <= 0
        ) {
            return null;
        }
        const boundedLength = Math.min(
            length,
            MAX_RANGE_CHUNK_BYTES,
            MAX_AUDIO_ARTWORK_TAG_SCAN_BYTES - budget.bytesRead
        );
        if (boundedLength <= 0) {
            return null;
        }
        budget.reads += 1;
        const result = await readRange(start, start + boundedLength - 1);
        if (signal?.aborted || !result || !(result.bytes instanceof Uint8Array)) {
            return null;
        }
        budget.bytesRead += result.bytes.length;
        return result;
    };

    const headResult = await readChunk(0, INITIAL_PROBE_BYTES);
    if (headResult === null) {
        return { artwork: null, probeFailed: true };
    }
    if (headResult.bytes.length < 12) {
        return { artwork: null, probeFailed: false };
    }
    const headBytes = headResult.bytes;
    const totalBytes = headResult.totalBytes;

    if (matchesAscii(headBytes, 0, "ID3")) {
        const tagSize = readSynchsafe32(headBytes, 6);
        if (tagSize === null) {
            return { artwork: null, probeFailed: false };
        }
        const neededTotal = Math.min(10 + tagSize, MAX_AUDIO_ARTWORK_TAG_SCAN_BYTES);
        const tagBytes = await ensurePrefixBytes(headBytes, neededTotal, totalBytes, readChunk);
        return { artwork: parseId3v2Artwork(tagBytes), probeFailed: false };
    }
    if (matchesAscii(headBytes, 0, "fLaC")) {
        return {
            artwork: await extractFlacArtworkRange(headBytes, totalBytes, readChunk),
            probeFailed: false,
        };
    }
    if (matchesAscii(headBytes, 0, "OggS")) {
        return {
            artwork: await extractOggArtworkRange(headBytes, totalBytes, readChunk, globalObject),
            probeFailed: false,
        };
    }
    if (looksLikeIsoBmffHeader(headBytes)) {
        return {
            artwork: await extractIsoBmffArtworkRange(headBytes, totalBytes, readChunk),
            probeFailed: false,
        };
    }
    if (matchesAscii(headBytes, 0, "RIFF") && matchesAscii(headBytes, 8, "WAVE")) {
        return {
            artwork: await extractWavArtworkRange(headBytes, totalBytes, readChunk),
            probeFailed: false,
        };
    }
    return { artwork: null, probeFailed: false };
}

/**
 * Extracts FLAC `PICTURE` metadata block artwork using bounded header expansion when needed.
 * @param {Uint8Array} headBytes Initial leading bytes starting at offset `0`.
 * @param {number | null} totalBytes Optional file byte size.
 * @param {(start: number, length: number) => Promise<{ bytes: Uint8Array, totalBytes: number | null } | null>} readChunk Bounded range reader.
 * @returns {Promise<ExtractedAudioArtwork | null>}
 */
async function extractFlacArtworkRange(headBytes, totalBytes, readChunk) {
    let buffer = headBytes;
    let offset = 4;
    /** @type {ExtractedAudioArtwork | null} */
    let fallbackArtwork = null;

    for (let blockIndex = 0; blockIndex < MAX_SCAN_ITEMS; blockIndex += 1) {
        if (offset + 4 > buffer.length) {
            const expanded = await ensurePrefixBytes(buffer, offset + 4, totalBytes, readChunk);
            if (expanded.length < offset + 4) {
                break;
            }
            buffer = expanded;
        }
        const headerByte = buffer[offset];
        const isLast = (headerByte & 0x80) !== 0;
        const blockType = headerByte & 0x7f;
        const blockLength =
            (buffer[offset + 1] << 16) | (buffer[offset + 2] << 8) | buffer[offset + 3];
        const payloadStart = offset + 4;
        const payloadEnd = payloadStart + blockLength;

        if (blockType === 6 && blockLength > 0 && blockLength <= MAX_AUDIO_ARTWORK_BYTES + 4096) {
            const blockBytes =
                payloadEnd <= buffer.length
                    ? buffer.subarray(payloadStart, payloadEnd)
                    : await readExactRange(payloadStart, blockLength, readChunk);
            const parsed = blockBytes !== null ? parseFlacPictureBlock(blockBytes) : null;
            if (parsed !== null) {
                if (parsed.pictureType === PICTURE_TYPE_FRONT_COVER) {
                    return parsed.artwork;
                }
                fallbackArtwork ??= parsed.artwork;
            }
        }
        if (isLast || payloadEnd <= offset || payloadEnd > MAX_AUDIO_ARTWORK_TAG_SCAN_BYTES) {
            break;
        }
        offset = payloadEnd;
    }
    return fallbackArtwork;
}

/**
 * Extracts ISO BMFF / M4A `covr` artwork, supporting both fast-start and tail `moov` boxes.
 * @param {Uint8Array} headBytes Initial leading bytes starting at offset `0`.
 * @param {number | null} totalBytes Optional file byte size.
 * @param {(start: number, length: number) => Promise<{ bytes: Uint8Array, totalBytes: number | null } | null>} readChunk Bounded range reader.
 * @returns {Promise<ExtractedAudioArtwork | null>}
 */
async function extractIsoBmffArtworkRange(headBytes, totalBytes, readChunk) {
    const fileLimit = totalBytes ?? headBytes.length;
    let offset = 0;

    for (let boxIndex = 0; boxIndex < MAX_SCAN_ITEMS; boxIndex += 1) {
        if (offset + 8 > fileLimit) {
            break;
        }
        let headerSlice = null;
        if (offset + 16 <= headBytes.length) {
            headerSlice = headBytes.subarray(offset, offset + 16);
        } else if (offset + 8 <= headBytes.length && offset + 16 > fileLimit) {
            headerSlice = headBytes.subarray(offset, Math.min(headBytes.length, fileLimit));
        } else {
            headerSlice = (await readChunk(offset, 16))?.bytes ?? null;
        }
        if (headerSlice === null || headerSlice.length < 8) {
            break;
        }
        const box = readIsoBoxHeader(headerSlice, 0, fileLimit - offset);
        if (box === null) {
            break;
        }
        const payloadStart = offset + box.headerLength;
        const payloadLength = box.size - box.headerLength;
        if (box.type === "moov") {
            if (payloadLength <= 0 || payloadLength > MAX_AUDIO_ARTWORK_TAG_SCAN_BYTES) {
                return null;
            }
            const moovPayload =
                payloadStart + payloadLength <= headBytes.length
                    ? headBytes.subarray(payloadStart, payloadStart + payloadLength)
                    : await readExactRange(payloadStart, payloadLength, readChunk);
            return moovPayload !== null ? parseMoovCoverArtwork(moovPayload) : null;
        }
        if (box.size <= 0) {
            break;
        }
        offset += box.size;
    }
    return null;
}

/**
 * Extracts Ogg Vorbis/Opus `METADATA_BLOCK_PICTURE`, expanding leading bytes if comments span pages.
 * @param {Uint8Array} headBytes Initial leading bytes starting at offset `0`.
 * @param {number | null} totalBytes Optional file byte size.
 * @param {(start: number, length: number) => Promise<{ bytes: Uint8Array, totalBytes: number | null } | null>} readChunk Bounded range reader.
 * @param {StratomiconGlobalObject} globalObject Global scope providing `atob`.
 * @returns {Promise<ExtractedAudioArtwork | null>}
 */
async function extractOggArtworkRange(headBytes, totalBytes, readChunk, globalObject) {
    const initialParsed = parseOggArtworkState(headBytes, globalObject);
    if (initialParsed.artwork !== null || initialParsed.complete) {
        return initialParsed.artwork;
    }
    const expanded = await ensurePrefixBytes(
        headBytes,
        Math.min(MAX_AUDIO_ARTWORK_TAG_SCAN_BYTES, INITIAL_PROBE_BYTES * 8),
        totalBytes,
        readChunk
    );
    return parseOggArtworkState(expanded, globalObject).artwork;
}

/**
 * Extracts ID3v2 artwork stored inside a RIFF/WAVE `id3 ` or `ID3 ` chunk (including trailing chunks).
 * @param {Uint8Array} headBytes Initial leading bytes starting at offset `0`.
 * @param {number | null} totalBytes Optional file byte size.
 * @param {(start: number, length: number) => Promise<{ bytes: Uint8Array, totalBytes: number | null } | null>} readChunk Bounded range reader.
 * @returns {Promise<ExtractedAudioArtwork | null>}
 */
async function extractWavArtworkRange(headBytes, totalBytes, readChunk) {
    const fileLimit = totalBytes ?? headBytes.length;
    let offset = 12;

    for (let chunkIndex = 0; chunkIndex < MAX_SCAN_ITEMS; chunkIndex += 1) {
        if (offset + 8 > fileLimit) {
            break;
        }
        const headerSlice =
            offset + 8 <= headBytes.length
                ? headBytes.subarray(offset, offset + 8)
                : (await readChunk(offset, 8))?.bytes ?? null;
        if (headerSlice === null || headerSlice.length < 8) {
            break;
        }
        const chunkSize = readUint32Le(headerSlice, 4);
        const payloadStart = offset + 8;
        const isId3Chunk =
            matchesAscii(headerSlice, 0, "id3 ") || matchesAscii(headerSlice, 0, "ID3 ");
        if (isId3Chunk && chunkSize >= 10 && chunkSize <= MAX_AUDIO_ARTWORK_TAG_SCAN_BYTES) {
            const payload =
                payloadStart + chunkSize <= headBytes.length
                    ? headBytes.subarray(payloadStart, payloadStart + chunkSize)
                    : await readExactRange(payloadStart, chunkSize, readChunk);
            return payload !== null && matchesAscii(payload, 0, "ID3")
                ? parseId3v2Artwork(payload)
                : null;
        }
        const nextOffset = payloadStart + chunkSize + (chunkSize % 2);
        if (nextOffset <= offset || nextOffset > fileLimit) {
            break;
        }
        offset = nextOffset;
    }
    return null;
}

/**
 * Finds the first direct child ISO BMFF box matching `targetType` inside `containerBytes`.
 * @param {Uint8Array} containerBytes Parent box payload bytes.
 * @param {string} targetType 4-character ASCII box type.
 * @returns {Uint8Array | null}
 */
function findIsoChildBox(containerBytes, targetType) {
    let offset = 0;
    for (let boxIndex = 0; boxIndex < MAX_SCAN_ITEMS; boxIndex += 1) {
        const box = readIsoBoxHeader(containerBytes, offset, containerBytes.length - offset);
        if (box === null) {
            return null;
        }
        if (box.type === targetType) {
            return containerBytes.subarray(offset + box.headerLength, offset + box.size);
        }
        offset += box.size;
    }
    return null;
}

/**
 * Finds the end of a NUL-terminated string encoded in ISO-8859-1/UTF-8 (`0`/`3`) or UTF-16 (`1`/`2`).
 * @param {Uint8Array} bytes Source buffer.
 * @param {number} start Search start offset.
 * @param {number} encoding ID3v2 text encoding byte.
 * @returns {number}
 */
function findTerminatedTextEnd(bytes, start, encoding) {
    if (encoding === 1 || encoding === 2) {
        for (let index = start; index + 1 < bytes.length; index += 2) {
            if (bytes[index] === 0 && bytes[index + 1] === 0) {
                return index + 2;
            }
        }
        return -1;
    }
    for (let index = start; index < bytes.length; index += 1) {
        if (bytes[index] === 0) {
            return index + 1;
        }
    }
    return -1;
}

/**
 * Returns true when `bytes` begins with a plausible ISO BMFF `ftyp` box header.
 * @param {Uint8Array} bytes Candidate leading container bytes.
 * @returns {boolean}
 */
function looksLikeIsoBmffHeader(bytes) {
    if (bytes.length < 12) {
        return false;
    }
    const boxSize = readUint32Be(bytes, 0);
    return matchesAscii(bytes, 4, "ftyp") && (boxSize === 1 || boxSize >= 12);
}

/**
 * Compares an ASCII literal string against `bytes` starting at `offset`.
 * @param {Uint8Array} bytes Source buffer.
 * @param {number} offset Start byte offset.
 * @param {string} ascii Expected ASCII characters.
 * @returns {boolean}
 */
function matchesAscii(bytes, offset, ascii) {
    if (offset < 0 || offset + ascii.length > bytes.length) {
        return false;
    }
    for (let index = 0; index < ascii.length; index += 1) {
        if (bytes[offset + index] !== ascii.charCodeAt(index)) {
            return false;
        }
    }
    return true;
}

/**
 * Merges ordered `Uint8Array` slices into one contiguous `Uint8Array` of `totalLength`.
 * @param {ReadonlyArray<Uint8Array>} segments Ordered byte chunks.
 * @param {number} totalLength Total combined length.
 * @returns {Uint8Array}
 */
function mergeByteSegments(segments, totalLength) {
    if (segments.length === 1 && segments[0].length === totalLength) {
        return segments[0];
    }
    const merged = new Uint8Array(totalLength);
    let offset = 0;
    for (const segment of segments) {
        merged.set(segment, offset);
        offset += segment.length;
    }
    return merged;
}

/**
 * Synchronously parses FLAC metadata blocks from an in-memory buffer.
 * @param {Uint8Array} bytes FLAC bytes beginning with `fLaC`.
 * @returns {ExtractedAudioArtwork | null}
 */
function parseFlacArtwork(bytes) {
    let offset = 4;
    /** @type {ExtractedAudioArtwork | null} */
    let fallbackArtwork = null;
    for (let blockIndex = 0; blockIndex < MAX_SCAN_ITEMS; blockIndex += 1) {
        if (offset + 4 > bytes.length) {
            break;
        }
        const headerByte = bytes[offset];
        const isLast = (headerByte & 0x80) !== 0;
        const blockType = headerByte & 0x7f;
        const blockLength =
            (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
        const payloadStart = offset + 4;
        const payloadEnd = payloadStart + blockLength;
        if (payloadEnd > bytes.length) {
            break;
        }
        if (blockType === 6) {
            const parsed = parseFlacPictureBlock(bytes.subarray(payloadStart, payloadEnd));
            if (parsed !== null) {
                if (parsed.pictureType === PICTURE_TYPE_FRONT_COVER) {
                    return parsed.artwork;
                }
                fallbackArtwork ??= parsed.artwork;
            }
        }
        if (isLast || payloadEnd <= offset) {
            break;
        }
        offset = payloadEnd;
    }
    return fallbackArtwork;
}

/**
 * Parses a FLAC `PICTURE` metadata block payload (also reused by Ogg `METADATA_BLOCK_PICTURE`).
 * @param {Uint8Array} payload Raw FLAC `PICTURE` block bytes.
 * @returns {{ artwork: ExtractedAudioArtwork, pictureType: number } | null}
 */
function parseFlacPictureBlock(payload) {
    if (payload.length < 32) {
        return null;
    }
    const pictureType = readUint32Be(payload, 0);
    const mimeLength = readUint32Be(payload, 4);
    const mimeEnd = 8 + mimeLength;
    if (mimeLength > 256 || mimeEnd + 4 > payload.length) {
        return null;
    }
    const mimeText = readAsciiString(payload, 8, mimeLength).trim().toLowerCase();
    if (mimeText === "-->" || mimeText.includes("svg")) {
        return null;
    }
    const descriptionLength = readUint32Be(payload, mimeEnd);
    const dataLengthOffset = mimeEnd + 4 + descriptionLength + 16;
    if (descriptionLength > 65_536 || dataLengthOffset + 4 > payload.length) {
        return null;
    }
    const dataLength = readUint32Be(payload, dataLengthOffset);
    const dataStart = dataLengthOffset + 4;
    if (
        dataLength < MIN_RASTER_IMAGE_BYTES ||
        dataLength > MAX_AUDIO_ARTWORK_BYTES ||
        dataStart + dataLength > payload.length
    ) {
        return null;
    }
    const imageBytes = payload.slice(dataStart, dataStart + dataLength);
    const mimeType = sniffSafeRasterMime(imageBytes);
    return mimeType !== null ? { artwork: { bytes: imageBytes, mimeType }, pictureType } : null;
}

/**
 * Parses an ID3v2.3/v2.4 `APIC` or ID3v2.2 `PIC` frame payload.
 * @param {Uint8Array} payload Unsynchronisation-decoded frame payload.
 * @param {boolean} isV22 True for ID3v2.2 `PIC` frames (3-byte image format).
 * @returns {{ artwork: ExtractedAudioArtwork, pictureType: number } | null}
 */
function parseId3PictureFrame(payload, isV22) {
    if (payload.length < 8) {
        return null;
    }
    const encoding = payload[0];
    if (encoding > 3) {
        return null;
    }
    let cursor = 1;
    let mimeText = "";
    if (isV22) {
        if (cursor + 3 >= payload.length) {
            return null;
        }
        mimeText = readAsciiString(payload, cursor, 3).trim().toLowerCase();
        cursor += 3;
    } else {
        const mimeEnd = findTerminatedTextEnd(payload, cursor, 0);
        if (mimeEnd < 0 || mimeEnd - cursor > 256) {
            return null;
        }
        mimeText = readAsciiString(payload, cursor, mimeEnd - cursor - 1).trim().toLowerCase();
        cursor = mimeEnd;
    }
    if (mimeText === "-->" || mimeText.includes("svg") || cursor >= payload.length) {
        return null;
    }
    const pictureType = payload[cursor];
    const descriptionEnd = findTerminatedTextEnd(payload, cursor + 1, encoding);
    if (descriptionEnd < 0 || descriptionEnd >= payload.length) {
        return null;
    }
    const imageLength = payload.length - descriptionEnd;
    if (imageLength < MIN_RASTER_IMAGE_BYTES || imageLength > MAX_AUDIO_ARTWORK_BYTES) {
        return null;
    }
    const imageBytes = payload.slice(descriptionEnd);
    const mimeType = sniffSafeRasterMime(imageBytes);
    return mimeType !== null ? { artwork: { bytes: imageBytes, mimeType }, pictureType } : null;
}

/**
 * Parses an ID3v2 (`2.2`, `2.3`, or `2.4`) tag header and extracts the preferred cover picture.
 * @param {Uint8Array} bytes Buffer starting with `"ID3"`.
 * @returns {ExtractedAudioArtwork | null}
 */
function parseId3v2Artwork(bytes) {
    if (bytes.length < 10 || !matchesAscii(bytes, 0, "ID3")) {
        return null;
    }
    const majorVersion = bytes[3];
    if (majorVersion !== 2 && majorVersion !== 3 && majorVersion !== 4) {
        return null;
    }
    const flags = bytes[5];
    const tagSize = readSynchsafe32(bytes, 6);
    if (tagSize === null || tagSize === 0) {
        return null;
    }
    const rawBody = bytes.subarray(10, Math.min(bytes.length, 10 + tagSize));
    const tagUnsync = (flags & 0x80) !== 0;
    const body = tagUnsync && majorVersion < 4 ? undoUnsynchronisation(rawBody) : rawBody;

    let offset = 0;
    if ((flags & 0x40) !== 0 && majorVersion >= 3 && body.length >= 4) {
        const extendedSize = majorVersion === 4 ? readSynchsafe32(body, 0) : readUint32Be(body, 0);
        if (extendedSize !== null && extendedSize > 0) {
            offset += majorVersion === 4 ? extendedSize : 4 + extendedSize;
        }
    }

    const frameHeaderSize = majorVersion === 2 ? 6 : 10;
    /** @type {ExtractedAudioArtwork | null} */
    let fallbackArtwork = null;

    for (let frameIndex = 0; frameIndex < MAX_SCAN_ITEMS; frameIndex += 1) {
        if (offset + frameHeaderSize > body.length || body[offset] === 0) {
            break;
        }
        const frameId = readAsciiString(body, offset, majorVersion === 2 ? 3 : 4);
        const frameSize =
            majorVersion === 2
                ? (body[offset + 3] << 16) | (body[offset + 4] << 8) | body[offset + 5]
                : majorVersion === 4
                  ? readSynchsafe32(body, offset + 4)
                  : readUint32Be(body, offset + 4);
        if (frameSize === null || frameSize <= 0) {
            break;
        }
        const payloadStart = offset + frameHeaderSize;
        const payloadEnd = payloadStart + frameSize;
        if (payloadEnd > body.length) {
            break;
        }
        const isPictureFrame =
            (majorVersion === 2 && frameId === "PIC") || (majorVersion >= 3 && frameId === "APIC");
        if (isPictureFrame) {
            let framePayload = body.subarray(payloadStart, payloadEnd);
            if (majorVersion === 4) {
                const formatFlags = body[offset + 9];
                if ((formatFlags & 0x01) !== 0) {
                    if (framePayload.length < 4) {
                        offset = payloadEnd;
                        continue;
                    }
                    framePayload = framePayload.subarray(4);
                }
                if (tagUnsync || (formatFlags & 0x02) !== 0) {
                    framePayload = undoUnsynchronisation(framePayload);
                }
            }
            const parsed = parseId3PictureFrame(framePayload, majorVersion === 2);
            if (parsed !== null) {
                if (parsed.pictureType === PICTURE_TYPE_FRONT_COVER) {
                    return parsed.artwork;
                }
                fallbackArtwork ??= parsed.artwork;
            }
        }
        offset = payloadEnd;
    }
    return fallbackArtwork;
}

/**
 * Synchronously locates a `moov` box in an in-memory ISO BMFF / M4A buffer and extracts `covr`.
 * @param {Uint8Array} bytes Complete or prefix M4A buffer.
 * @returns {ExtractedAudioArtwork | null}
 */
function parseIsoBmffArtworkFromBuffer(bytes) {
    let offset = 0;
    for (let boxIndex = 0; boxIndex < MAX_SCAN_ITEMS; boxIndex += 1) {
        const box = readIsoBoxHeader(bytes, offset, bytes.length - offset);
        if (box === null) {
            break;
        }
        if (box.type === "moov") {
            return parseMoovCoverArtwork(
                bytes.subarray(offset + box.headerLength, offset + box.size)
            );
        }
        offset += box.size;
    }
    return null;
}

/**
 * Traverses `moov -> udta -> meta -> ilst -> covr -> data` to extract embedded M4A cover art.
 * @param {Uint8Array} moovPayload Payload bytes inside a `moov` box.
 * @returns {ExtractedAudioArtwork | null}
 */
function parseMoovCoverArtwork(moovPayload) {
    const udta = findIsoChildBox(moovPayload, "udta");
    const meta = udta !== null ? findIsoChildBox(udta, "meta") : null;
    const ilst = meta !== null && meta.length > 4 ? findIsoChildBox(meta.subarray(4), "ilst") : null;
    const covr = ilst !== null ? findIsoChildBox(ilst, "covr") : null;
    if (covr === null) {
        return null;
    }
    let offset = 0;
    for (let boxIndex = 0; boxIndex < MAX_SCAN_ITEMS; boxIndex += 1) {
        const box = readIsoBoxHeader(covr, offset, covr.length - offset);
        if (box === null) {
            break;
        }
        if (box.type === "data") {
            const dataPayload = covr.subarray(offset + box.headerLength, offset + box.size);
            if (dataPayload.length >= 8 + MIN_RASTER_IMAGE_BYTES) {
                const imageBytes = dataPayload.slice(8);
                const mimeType = sniffSafeRasterMime(imageBytes);
                if (mimeType !== null) {
                    return { bytes: imageBytes, mimeType };
                }
            }
        }
        offset += box.size;
    }
    return null;
}

/**
 * Reassembles leading Ogg logical packets and extracts Vorbis/Opus `METADATA_BLOCK_PICTURE`.
 * @param {Uint8Array} bytes Ogg container bytes.
 * @param {StratomiconGlobalObject} globalObject Global scope providing `atob`.
 * @returns {{ artwork: ExtractedAudioArtwork | null, complete: boolean }}
 */
function parseOggArtworkState(bytes, globalObject) {
    let offset = 0;
    /** @type {Array<Uint8Array>} */
    let currentPacketSegments = [];
    let currentPacketBytes = 0;
    let packetsCompleted = 0;

    for (let pageIndex = 0; pageIndex < MAX_SCAN_ITEMS; pageIndex += 1) {
        if (offset + 27 > bytes.length || !matchesAscii(bytes, offset, "OggS")) {
            break;
        }
        const segmentCount = bytes[offset + 26];
        const tableStart = offset + 27;
        const bodyStart = tableStart + segmentCount;
        if (bodyStart > bytes.length) {
            return { artwork: null, complete: false };
        }
        let bodyLength = 0;
        for (let segmentIndex = 0; segmentIndex < segmentCount; segmentIndex += 1) {
            bodyLength += bytes[tableStart + segmentIndex];
        }
        if (bodyStart + bodyLength > bytes.length) {
            return { artwork: null, complete: false };
        }
        let segmentCursor = bodyStart;
        for (let segmentIndex = 0; segmentIndex < segmentCount; segmentIndex += 1) {
            const segmentLength = bytes[tableStart + segmentIndex];
            if (segmentLength > 0) {
                currentPacketBytes += segmentLength;
                if (currentPacketBytes <= MAX_AUDIO_ARTWORK_TAG_SCAN_BYTES) {
                    currentPacketSegments.push(
                        bytes.subarray(segmentCursor, segmentCursor + segmentLength)
                    );
                }
                segmentCursor += segmentLength;
            }
            if (segmentLength < 255) {
                const packet =
                    currentPacketBytes <= MAX_AUDIO_ARTWORK_TAG_SCAN_BYTES
                        ? mergeByteSegments(currentPacketSegments, currentPacketBytes)
                        : null;
                currentPacketSegments = [];
                currentPacketBytes = 0;
                packetsCompleted += 1;
                if (packet !== null) {
                    const commentOffset = resolveOggCommentHeaderOffset(packet);
                    if (commentOffset >= 0) {
                        return {
                            artwork: parseVorbisCommentPicture(
                                packet.subarray(commentOffset),
                                globalObject
                            ),
                            complete: true,
                        };
                    }
                }
                if (packetsCompleted >= 3) {
                    return { artwork: null, complete: true };
                }
            }
        }
        offset = bodyStart + bodyLength;
    }
    return { artwork: null, complete: false };
}

/**
 * Parses `METADATA_BLOCK_PICTURE=<base64>` entries from a Vorbis/Opus comment block.
 * @param {Uint8Array} commentBytes Bytes starting at the vendor string length field.
 * @param {StratomiconGlobalObject} globalObject Global scope providing `atob`.
 * @returns {ExtractedAudioArtwork | null}
 */
function parseVorbisCommentPicture(commentBytes, globalObject) {
    if (commentBytes.length < 8) {
        return null;
    }
    const vendorLength = readUint32Le(commentBytes, 0);
    let offset = 4 + vendorLength;
    if (offset + 4 > commentBytes.length) {
        return null;
    }
    const commentCount = Math.min(readUint32Le(commentBytes, offset), MAX_SCAN_ITEMS);
    offset += 4;
    const prefix = "METADATA_BLOCK_PICTURE=";
    const maxBase64Chars = Math.ceil((MAX_AUDIO_ARTWORK_BYTES + 4096) / 3) * 4;
    /** @type {ExtractedAudioArtwork | null} */
    let fallbackArtwork = null;

    for (let index = 0; index < commentCount; index += 1) {
        if (offset + 4 > commentBytes.length) {
            break;
        }
        const entryLength = readUint32Le(commentBytes, offset);
        offset += 4;
        if (offset + entryLength > commentBytes.length) {
            break;
        }
        if (
            entryLength > prefix.length &&
            entryLength <= prefix.length + maxBase64Chars &&
            readAsciiString(commentBytes, offset, prefix.length).toUpperCase() === prefix
        ) {
            const base64Text = readAsciiString(
                commentBytes,
                offset + prefix.length,
                entryLength - prefix.length
            ).trim();
            const decoded = decodeBase64ToBytes(base64Text, globalObject);
            const parsed = decoded !== null ? parseFlacPictureBlock(decoded) : null;
            if (parsed !== null) {
                if (parsed.pictureType === PICTURE_TYPE_FRONT_COVER) {
                    return parsed.artwork;
                }
                fallbackArtwork ??= parsed.artwork;
            }
        }
        offset += entryLength;
    }
    return fallbackArtwork;
}

/**
 * Synchronously locates an `id3 ` or `ID3 ` chunk inside a RIFF/WAVE buffer.
 * @param {Uint8Array} bytes Complete WAV bytes.
 * @returns {ExtractedAudioArtwork | null}
 */
function parseWavId3Artwork(bytes) {
    let offset = 12;
    for (let chunkIndex = 0; chunkIndex < MAX_SCAN_ITEMS; chunkIndex += 1) {
        if (offset + 8 > bytes.length) {
            break;
        }
        const chunkSize = readUint32Le(bytes, offset + 4);
        const payloadStart = offset + 8;
        if (payloadStart + chunkSize > bytes.length) {
            break;
        }
        if (matchesAscii(bytes, offset, "id3 ") || matchesAscii(bytes, offset, "ID3 ")) {
            return parseId3v2Artwork(bytes.subarray(payloadStart, payloadStart + chunkSize));
        }
        const nextOffset = payloadStart + chunkSize + (chunkSize % 2);
        if (nextOffset <= offset) {
            break;
        }
        offset = nextOffset;
    }
    return null;
}

/**
 * Decodes an ASCII/Latin-1 byte slice in linear time without quadratic string concatenation.
 * @param {Uint8Array} bytes Source buffer.
 * @param {number} start Start byte offset.
 * @param {number} length Byte count.
 * @returns {string}
 */
function readAsciiString(bytes, start, length) {
    const end = Math.min(bytes.length, start + Math.max(0, length));
    if (end <= start) {
        return "";
    }
    const slice = bytes.subarray(start, end);
    if (LATIN1_DECODER !== null) {
        return LATIN1_DECODER.decode(slice);
    }
    /** @type {Array<string>} */
    const chunks = [];
    for (let offset = 0; offset < slice.length; offset += ASCII_DECODE_CHUNK_BYTES) {
        const part = slice.subarray(offset, Math.min(offset + ASCII_DECODE_CHUNK_BYTES, slice.length));
        chunks.push(String.fromCharCode.apply(null, /** @type {any} */ (part)));
    }
    return chunks.join("");
}

/**
 * Reads Base64 fallback payload for vault or system files when byte-range transport is unavailable.
 * @param {{ readBase64?: (() => Promise<{ bytesBase64?: string } | null>) | null, relativePath: string, sourceKind: "vault" | "system" }} file File descriptor.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null} transport Active transport.
 * @returns {Promise<{ bytesBase64?: string } | null>}
 */
async function readAudioFallbackBase64(file, transport) {
    try {
        if (file.sourceKind === "system") {
            return typeof file.readBase64 === "function" ? await file.readBase64() : null;
        }
        if (typeof transport?.readVaultFileBase64 === "function") {
            return await transport.readVaultFileBase64(file.relativePath);
        }
        if (typeof transport?.call === "function") {
            return /** @type {any} */ (
                await transport.call("read_vault_file_base64", { relativePath: file.relativePath })
            );
        }
    } catch {
        return null;
    }
    return null;
}

/**
 * Reads exactly `length` bytes starting at `start` using one or more bounded range chunks.
 * @param {number} start Inclusive start byte offset.
 * @param {number} length Exact byte length required.
 * @param {(start: number, length: number) => Promise<{ bytes: Uint8Array, totalBytes: number | null } | null>} readChunk Bounded range reader.
 * @returns {Promise<Uint8Array | null>}
 */
async function readExactRange(start, length, readChunk) {
    if (length <= 0 || length > MAX_AUDIO_ARTWORK_TAG_SCAN_BYTES) {
        return null;
    }
    /** @type {Array<Uint8Array>} */
    const segments = [];
    let collected = 0;
    while (collected < length) {
        const chunk = await readChunk(start + collected, length - collected);
        if (chunk === null || chunk.bytes.length === 0) {
            return null;
        }
        segments.push(chunk.bytes);
        collected += chunk.bytes.length;
    }
    const merged = mergeByteSegments(segments, collected);
    return collected === length ? merged : merged.subarray(0, length);
}

/**
 * Parses an ISO BMFF box header (`32-bit`, `64-bit largesize`, or EOF `size === 0`).
 * @param {Uint8Array} bytes Source buffer.
 * @param {number} offset Box start offset inside `bytes`.
 * @param {number} remainingBytes Remaining bytes available in the parent container.
 * @returns {{ headerLength: number, size: number, type: string } | null}
 */
function readIsoBoxHeader(bytes, offset, remainingBytes) {
    if (offset < 0 || offset + 8 > bytes.length || remainingBytes < 8) {
        return null;
    }
    const rawSize = readUint32Be(bytes, offset);
    const type = readAsciiString(bytes, offset + 4, 4);
    if (rawSize === 0) {
        return { headerLength: 8, size: remainingBytes, type };
    }
    if (rawSize === 1) {
        if (offset + 16 > bytes.length || remainingBytes < 16) {
            return null;
        }
        const largeSize = readUint32Be(bytes, offset + 8) * 4_294_967_296 + readUint32Be(bytes, offset + 12);
        if (!Number.isSafeInteger(largeSize) || largeSize < 16 || largeSize > remainingBytes) {
            return null;
        }
        return { headerLength: 16, size: largeSize, type };
    }
    if (rawSize < 8 || rawSize > remainingBytes) {
        return null;
    }
    return { headerLength: 8, size: rawSize, type };
}

/**
 * Reads a 4-byte ID3v2 synchsafe unsigned integer (`7` bits per byte), rejecting invalid MSBs.
 * @param {Uint8Array} bytes Source buffer.
 * @param {number} offset Start byte offset.
 * @returns {number | null}
 */
function readSynchsafe32(bytes, offset) {
    if (offset + 4 > bytes.length) {
        return null;
    }
    const byte0 = bytes[offset];
    const byte1 = bytes[offset + 1];
    const byte2 = bytes[offset + 2];
    const byte3 = bytes[offset + 3];
    if ((byte0 | byte1 | byte2 | byte3) & 0x80) {
        return null;
    }
    return (byte0 << 21) | (byte1 << 14) | (byte2 << 7) | byte3;
}

/**
 * Reads an unsigned 32-bit big-endian integer from `bytes[offset..offset + 4]`.
 * @param {Uint8Array} bytes Source buffer.
 * @param {number} offset Start offset.
 * @returns {number}
 */
function readUint32Be(bytes, offset) {
    return (
        ((bytes[offset] << 24) |
            (bytes[offset + 1] << 16) |
            (bytes[offset + 2] << 8) |
            bytes[offset + 3]) >>>
        0
    );
}

/**
 * Reads an unsigned 32-bit little-endian integer from `bytes[offset..offset + 4]`.
 * @param {Uint8Array} bytes Source buffer.
 * @param {number} offset Start offset.
 * @returns {number}
 */
function readUint32Le(bytes, offset) {
    return (
        (bytes[offset] |
            (bytes[offset + 1] << 8) |
            (bytes[offset + 2] << 16) |
            (bytes[offset + 3] << 24)) >>>
        0
    );
}

/**
 * Resolves the byte-range reader callback for a vault or system audio descriptor.
 * @param {{ readByteRange?: ((start: number, end: number, options?: { signal?: AbortSignal | null } | null) => Promise<{ bytes: Uint8Array, totalBytes: number | null } | null>) | null, relativePath: string, sourceKind: "vault" | "system" }} file File descriptor.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null} transport Active transport.
 * @param {AbortSignal | null} signal Optional abort signal.
 * @returns {((start: number, end: number) => Promise<{ bytes: Uint8Array, totalBytes: number | null } | null>) | null}
 */
function resolveFileRangeReader(file, transport, signal) {
    if (file.sourceKind === "system") {
        return typeof file.readByteRange === "function"
            ? (start, end) => file.readByteRange(start, end, { signal })
            : null;
    }
    if (typeof transport?.readVaultFileRange === "function" && file.relativePath.length > 0) {
        return (start, end) =>
            transport.readVaultFileRange(file.relativePath, start, end, { signal });
    }
    return null;
}

/**
 * Returns the comment-block byte offset inside a Vorbis (`\x03vorbis`) or Opus (`OpusTags`) packet.
 * @param {Uint8Array} packet Reassembled Ogg logical packet.
 * @returns {number}
 */
function resolveOggCommentHeaderOffset(packet) {
    if (packet.length > 8 && matchesAscii(packet, 0, "OpusTags")) {
        return 8;
    }
    if (packet.length > 7 && packet[0] === 0x03 && matchesAscii(packet, 1, "vorbis")) {
        return 7;
    }
    return -1;
}

/**
 * Reverses ID3v2 unsynchronisation (`0xFF 0x00` -> `0xFF`) in one linear pass.
 * @param {Uint8Array} bytes Unsynchronised payload slice.
 * @returns {Uint8Array}
 */
function undoUnsynchronisation(bytes) {
    const output = new Uint8Array(bytes.length);
    let writeIndex = 0;
    for (let index = 0; index < bytes.length; index += 1) {
        const current = bytes[index];
        output[writeIndex] = current;
        writeIndex += 1;
        if (current === 0xff && index + 1 < bytes.length && bytes[index + 1] === 0x00) {
            index += 1;
        }
    }
    return writeIndex === bytes.length ? output : output.subarray(0, writeIndex);
}
