// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Compact failure-only Node.js test runner reporter.
 *
 * Emits a single pass summary line on success (eliminating ~100 KB of passing TAP noise)
 * and prints full failing test names, file locations, and error diagnostics on failure.
 */

import path from "node:path";
import { inspect } from "node:util";

const INSPECT_OPTIONS = Object.freeze({
    breakLength: 100,
    colors: false,
    compact: true,
    depth: 2,
    maxStringLength: 500,
});
const LINE_SPLIT_PATTERN = /\r?\n/;
const MAX_DIAGNOSTICS = 64;
const MAX_STDERR_LINES = 128;
const MAX_STDOUT_LINES = 128;

/**
 * Async generator reporter consumed by `node --test --test-reporter=./scripts/node-test-reporter.mjs`.
 * @param {AsyncIterable<{ data: any, type: string }>} source Node test event stream.
 */
export default async function* compactFailureReporter(source) {
    const startMs = Date.now();
    const verboseTests = process.env.STRATOMICON_VERBOSE_TESTS === "1";
    const seenFiles = new Set();
    /** @type {Array<{ detail: string, file: string, name: string }>} */
    const failures = [];
    /** @type {string[]} */
    const diagnostics = [];
    /** @type {string[]} */
    const stderrLines = [];
    /** @type {string[]} */
    const stdoutLines = [];
    let droppedDiagnostics = 0;
    let droppedStderrLines = 0;
    let droppedStdoutLines = 0;
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    let cancelled = 0;

    for await (const event of source) {
        const data = event?.data;
        if (data && typeof data.file === "string" && data.file.length > 0) {
            const normalizedFile = path.relative(process.cwd(), path.resolve(data.file)).replace(/\\/g, "/");
            seenFiles.add(normalizedFile);
        }
        switch (event.type) {
            case "test:pass":
                if (data?.skip) {
                    skipped += 1;
                } else if (data?.details?.type !== "suite") {
                    passed += 1;
                }
                break;
            case "test:fail": {
                if (data?.details?.error?.failureType === "subtestsFailed") {
                    break;
                }
                if (data?.details?.error?.failureType === "cancelledByParent") {
                    cancelled += 1;
                    break;
                }
                failed += 1;
                const rawFile = typeof data?.file === "string" ? data.file : "<unknown>";
                const relFile = rawFile.startsWith("<")
                    ? rawFile
                    : path.relative(process.cwd(), rawFile).replace(/\\/g, "/");
                const name = typeof data?.name === "string" ? data.name : "<unnamed>";
                failures.push({
                    detail: formatFailureError(data?.details?.error),
                    file: relFile,
                    name,
                });
                break;
            }
            case "test:diagnostic":
                if (typeof data?.message === "string" && data.message.trim().length > 0) {
                    if (diagnostics.length < MAX_DIAGNOSTICS) {
                        diagnostics.push(data.message.trim());
                    } else {
                        droppedDiagnostics += 1;
                    }
                }
                break;
            case "test:stderr":
                if (typeof data?.message === "string" && data.message.trim().length > 0) {
                    for (const rawLine of data.message.split(LINE_SPLIT_PATTERN)) {
                        const trimmedLine = rawLine.trim();
                        if (trimmedLine.length === 0) {
                            continue;
                        }
                        if (stderrLines.length < MAX_STDERR_LINES) {
                            stderrLines.push(trimmedLine);
                        } else {
                            droppedStderrLines += 1;
                        }
                    }
                }
                break;
            case "test:stdout":
                if (verboseTests && typeof data?.message === "string" && data.message.trim().length > 0) {
                    for (const rawLine of data.message.split(LINE_SPLIT_PATTERN)) {
                        const trimmedLine = rawLine.trim();
                        if (trimmedLine.length === 0) {
                            continue;
                        }
                        if (stdoutLines.length < MAX_STDOUT_LINES) {
                            stdoutLines.push(trimmedLine);
                        } else {
                            droppedStdoutLines += 1;
                        }
                    }
                }
                break;
            default:
                break;
        }
    }

    const hasFailure = failed > 0 || cancelled > 0;
    if (failures.length > 0) {
        for (const item of failures) {
            yield `FAIL ${item.file} :: ${item.name}\n${item.detail}\n\n`;
        }
    }
    if (hasFailure && diagnostics.length > 0) {
        const diagTruncationNote =
            droppedDiagnostics > 0
                ? `\n... (${droppedDiagnostics} additional diagnostic(s) omitted)`
                : "";
        yield `DIAGNOSTICS:\n${diagnostics.join("\n")}${diagTruncationNote}\n\n`;
    }
    if (verboseTests && stdoutLines.length > 0) {
        const stdoutTruncationNote =
            droppedStdoutLines > 0
                ? `\n... (${droppedStdoutLines} additional stdout line(s) omitted)`
                : "";
        yield `STDOUT:\n${stdoutLines.join("\n")}${stdoutTruncationNote}\n\n`;
    }
    if ((hasFailure || verboseTests) && stderrLines.length > 0) {
        const truncationNote =
            droppedStderrLines > 0
                ? `\n... (${droppedStderrLines} additional stderr line(s) omitted)`
                : "";
        yield `STDERR:\n${stderrLines.join("\n")}${truncationNote}\n\n`;
    }

    const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
    const status = hasFailure ? "FAILED" : "PASSED";
    const extra = cancelled > 0 ? `, ${cancelled} cancelled` : "";
    yield `Frontend tests ${status}: ${passed} passed, ${failed} failed, ${skipped} skipped${extra} (${seenFiles.size} file(s), ${elapsedSec}s)\n`;
}

/**
 * Formats an error object from `node:test` failure details concisely without truncating causes.
 * Includes `failureType`/`code` tags and a bounded `util.inspect` fallback for non-Error payloads.
 * @param {unknown} error Failure error payload.
 * @returns {string}
 */
function formatFailureError(error) {
    if (!error || typeof error !== "object") {
        return String(error ?? "Unknown test error");
    }
    const record = /** @type {Record<string, unknown>} */ (error);
    const causeValue = "cause" in record && record.cause !== undefined ? record.cause : record;
    const causeRecord =
        causeValue && typeof causeValue === "object"
            ? /** @type {Record<string, unknown>} */ (causeValue)
            : null;
    const metadataTags = [];
    const failureType =
        typeof record.failureType === "string" && record.failureType.length > 0
            ? record.failureType
            : typeof causeRecord?.failureType === "string" && causeRecord.failureType.length > 0
                ? causeRecord.failureType
                : "";
    const errorCode =
        typeof record.code === "string" && record.code.length > 0
            ? record.code
            : typeof causeRecord?.code === "string" && causeRecord.code.length > 0
                ? causeRecord.code
                : "";
    if (failureType.length > 0) {
        metadataTags.push(`failureType=${failureType}`);
    }
    if (errorCode.length > 0) {
        metadataTags.push(`code=${errorCode}`);
    }
    const prefix = metadataTags.length > 0 ? `[${metadataTags.join(", ")}] ` : "";

    if (causeRecord && typeof causeRecord.stack === "string" && causeRecord.stack.trim().length > 0) {
        return `${prefix}${causeRecord.stack.trim()}`;
    }
    if (causeRecord && typeof causeRecord.message === "string" && causeRecord.message.trim().length > 0) {
        return `${prefix}${causeRecord.message.trim()}`;
    }
    if (typeof record.stack === "string" && record.stack.trim().length > 0) {
        return `${prefix}${record.stack.trim()}`;
    }
    if (typeof record.message === "string" && record.message.trim().length > 0) {
        return `${prefix}${record.message.trim()}`;
    }
    if (typeof causeValue === "string") {
        return `${prefix}${causeValue}`;
    }
    return `${prefix}${inspect(causeValue, INSPECT_OPTIONS)}`;
}
