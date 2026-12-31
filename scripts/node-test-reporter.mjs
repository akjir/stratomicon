// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Compact failure-only Node.js test runner reporter.
 *
 * Emits a single pass summary line on success (eliminating ~100 KB of passing TAP noise)
 * and prints full failing test names, file locations, and error diagnostics on failure.
 */

import path from "node:path";

const LINE_SPLIT_PATTERN = /\r?\n/;
const MAX_DIAGNOSTICS = 64;
const MAX_STDERR_LINES = 128;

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
    let droppedStderrLines = 0;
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
                if (
                    diagnostics.length < MAX_DIAGNOSTICS
                    && typeof data?.message === "string"
                    && data.message.trim().length > 0
                ) {
                    diagnostics.push(data.message.trim());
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
        yield `DIAGNOSTICS:\n${diagnostics.join("\n")}\n\n`;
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
 * @param {unknown} error Failure error payload.
 * @returns {string}
 */
function formatFailureError(error) {
    if (!error || typeof error !== "object") {
        return String(error ?? "Unknown test error");
    }
    const record = /** @type {Record<string, unknown>} */ (error);
    const cause = record.cause && typeof record.cause === "object"
        ? /** @type {Record<string, unknown>} */ (record.cause)
        : record;
    if (typeof cause.stack === "string" && cause.stack.trim().length > 0) {
        return cause.stack.trim();
    }
    if (typeof cause.message === "string" && cause.message.trim().length > 0) {
        return cause.message.trim();
    }
    return String(cause);
}
