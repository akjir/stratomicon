// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure binary PDF assembler executing a `plan_pdf_transform` recipe returned by
 * `pdf_toolkit.wasm` against the source PDF bytes.
 *
 * Security invariant: verifies exact output length, strict slice bounds against `sourceBytes`,
 * hex byte-pair integrity, and the `MAX_VAULT_BINARY_BYTES` (`32 MiB`) ceiling before returning.
 */

import { MAX_VAULT_BINARY_BYTES } from "./pdf_model.js";

/**
 * @typedef {{ l: number, o: number, t: "slice" } | { t: "hex", v: string } | { t: "lit", v: string }} PdfTransformPlanPart
 * @typedef {{
 *   objectCount?: number,
 *   outputByteLength: number,
 *   pageCount?: number,
 *   parts: ReadonlyArray<PdfTransformPlanPart>,
 * }} PdfTransformPlan
 */

/**
 * Splices a `plan_pdf_transform` recipe and `sourceBytes` into a complete PDF byte buffer.
 * @param {Uint8Array} sourceBytes Original source PDF binary bytes.
 * @param {PdfTransformPlan} plan Recipe produced by `pdf_toolkit.wasm`.
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function assemblePdfFromPlan(sourceBytes, plan) {
    if (!(sourceBytes instanceof Uint8Array)) {
        throw new Error("Source PDF bytes must be a Uint8Array.");
    }
    if (!plan || typeof plan !== "object") {
        throw new Error("Invalid PDF transform plan.");
    }
    const expectedLength = plan.outputByteLength;
    if (
        typeof expectedLength !== "number" ||
        !Number.isSafeInteger(expectedLength) ||
        expectedLength <= 0 ||
        expectedLength > MAX_VAULT_BINARY_BYTES
    ) {
        throw new Error("PDF transform output size exceeds allowed binary file limits.");
    }
    if (!Array.isArray(plan.parts) || plan.parts.length === 0) {
        throw new Error("PDF transform plan contains no output parts.");
    }

    const output = new Uint8Array(expectedLength);
    let cursor = 0;

    for (let partIndex = 0; partIndex < plan.parts.length; partIndex += 1) {
        const part = plan.parts[partIndex];
        if (!part || typeof part !== "object") {
            throw new Error(`Invalid PDF plan part at index ${partIndex}.`);
        }

        if (part.t === "lit") {
            if (typeof part.v !== "string") {
                throw new Error(`Invalid literal payload at plan part ${partIndex}.`);
            }
            const text = part.v;
            if (cursor + text.length > expectedLength) {
                throw new Error("PDF transform literal overflows declared output byte length.");
            }
            for (let charIndex = 0; charIndex < text.length; charIndex += 1) {
                const code = text.charCodeAt(charIndex);
                if (code > 0x7f) {
                    throw new Error("PDF transform literal contains non-ASCII character.");
                }
                output[cursor] = code;
                cursor += 1;
            }
            continue;
        }

        if (part.t === "hex") {
            if (typeof part.v !== "string" || part.v.length % 2 !== 0) {
                throw new Error(`Invalid hex payload at plan part ${partIndex}.`);
            }
            const byteCount = part.v.length / 2;
            if (cursor + byteCount > expectedLength) {
                throw new Error("PDF transform hex payload overflows declared output byte length.");
            }
            for (let hexOffset = 0; hexOffset < part.v.length; hexOffset += 2) {
                const hi = decodeHexNibble(part.v.charCodeAt(hexOffset));
                const lo = decodeHexNibble(part.v.charCodeAt(hexOffset + 1));
                if (hi < 0 || lo < 0) {
                    throw new Error(`Malformed hex digit at plan part ${partIndex}.`);
                }
                output[cursor] = (hi << 4) | lo;
                cursor += 1;
            }
            continue;
        }

        if (part.t === "slice") {
            const offset = part.o;
            const length = part.l;
            if (
                typeof offset !== "number" ||
                typeof length !== "number" ||
                !Number.isSafeInteger(offset) ||
                !Number.isSafeInteger(length) ||
                offset < 0 ||
                length < 0 ||
                offset + length > sourceBytes.byteLength
            ) {
                throw new Error(`PDF transform slice out of source bounds at part ${partIndex}.`);
            }
            if (cursor + length > expectedLength) {
                throw new Error("PDF transform slice overflows declared output byte length.");
            }
            if (length > 0) {
                output.set(sourceBytes.subarray(offset, offset + length), cursor);
                cursor += length;
            }
            continue;
        }

        throw new Error(`Unsupported PDF plan part type at index ${partIndex}.`);
    }

    if (cursor !== expectedLength) {
        throw new Error(
            `Assembled PDF size (${cursor} B) does not match plan length (${expectedLength} B).`
        );
    }

    return output;
}

/**
 * Decodes one ASCII hexadecimal character code into `0..=15` or `-1`.
 * @param {number} code UTF-16 code unit.
 * @returns {number}
 */
function decodeHexNibble(code) {
    if (code >= 0x30 && code <= 0x39) {
        return code - 0x30;
    }
    if (code >= 0x41 && code <= 0x46) {
        return code - 0x41 + 10;
    }
    if (code >= 0x61 && code <= 0x66) {
        return code - 0x61 + 10;
    }
    return -1;
}
