// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure `STRAT-DOC-008` template placeholder primitives: single-pass `O(N)` regex-free expansion,
 * `{{prompt:...}}` scanning, date/time/ISO-week formatting, Layer 1 lexical sanitization, and
 * `default_folder` / `title_pattern` validation.
 */

const BIDI_CONTROL_CHARACTERS = new Set([
    "\u061C",
    "\u200E",
    "\u200F",
    "\u202A",
    "\u202B",
    "\u202C",
    "\u202D",
    "\u202E",
    "\u2066",
    "\u2067",
    "\u2068",
    "\u2069",
]);
const BUILTIN_WEEKDAYS = Object.freeze([
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
]);
const FORBIDDEN_PATH_CHARACTERS = new Set(["/", "\\", ":", "*", "?", "\"", "<", ">", "|"]);
const MAX_DATE_OFFSET_DAYS = 3650;
const MAX_DEFAULT_FOLDER_SCALARS = 256;
const MAX_PROMPT_LABEL_SCALARS = 64;
const MAX_TITLE_PATTERN_SCALARS = 200;
const MILLISECONDS_PER_DAY = 86_400_000;
const PROMPT_PREFIX = "prompt:";
const WINDOWS_RESERVED_DEVICE_NAMES = new Set([
    "AUX",
    "COM1",
    "COM2",
    "COM3",
    "COM4",
    "COM5",
    "COM6",
    "COM7",
    "COM8",
    "COM9",
    "CON",
    "LPT1",
    "LPT2",
    "LPT3",
    "LPT4",
    "LPT5",
    "LPT6",
    "LPT7",
    "LPT8",
    "LPT9",
    "NUL",
    "PRN",
]);

export const MAX_EXPANDED_STRING_BYTES = 65_530;
export const MAX_NESTED_BLOCK_DEPTH = 8;
export const MAX_TAG_COUNT = 64;
export const MAX_TAG_SCALARS = 256;
export const MAX_TEMPLATE_PROMPTS = 32;

export const TEMPLATE_METADATA_FIELDS = new Set([
    "default_folder",
    "description",
    "target_entity",
    "template_spec",
    "title_pattern",
]);

export const TEMPLATE_PLACEHOLDER_CHIPS = Object.freeze([
    Object.freeze({ description: "Document filename title", label: "{{title}}", token: "{{title}}" }),
    Object.freeze({ description: "Local date (YYYY-MM-DD)", label: "{{date}}", token: "{{date}}" }),
    Object.freeze({ description: "Local time (HH:MM)", label: "{{time}}", token: "{{time}}" }),
    Object.freeze({ description: "ISO week (YYYY-Www)", label: "{{week}}", token: "{{week}}" }),
    Object.freeze({ description: "Date +7 days", label: "{{date+7d}}", token: "{{date+7d}}" }),
    Object.freeze({ description: "Parent folder path", label: "{{folder}}", token: "{{folder}}" }),
    Object.freeze({
        description: "Interactive prompt variable",
        label: "{{prompt:Name}}",
        token: "{{prompt:Name}}",
    }),
    Object.freeze({
        description: "Initial edit focus block",
        label: "{{cursor}}",
        token: "{{cursor}}",
    }),
]);

/**
 * @typedef {{
 *   folder?: string,
 *   now?: Date,
 *   promptValues?: Map<string, string> | Record<string, string> | null,
 *   templateTitle?: string,
 *   title?: string,
 * }} TemplateExpansionContext
 */

/**
 * @typedef {{
 *   defaultValue: string,
 *   label: string,
 * }} TemplatePromptVariable
 */

/**
 * Computes UTF-8 byte length of `text` in a single allocation-free linear pass.
 * @param {string} text Candidate string.
 * @returns {number}
 */
export function computeUtf8ByteLength(text) {
    let bytes = 0;
    for (let index = 0; index < text.length; index += 1) {
        const codePoint = text.codePointAt(index);
        if (codePoint === undefined) {
            break;
        }
        if (codePoint <= 0x7f) {
            bytes += 1;
        } else if (codePoint <= 0x7ff) {
            bytes += 2;
        } else if (codePoint <= 0xffff) {
            bytes += 3;
        } else {
            bytes += 4;
            index += 1;
        }
    }
    return bytes;
}

/**
 * Counts Unicode scalar values (code points) in `text`.
 * @param {string} text Input string.
 * @returns {number}
 */
export function countUnicodeScalars(text) {
    let count = 0;
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
            const next = text.charCodeAt(index + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                index += 1;
            }
        }
        count += 1;
    }
    return count;
}

/**
 * Expands `STRAT-DOC-008` built-in and `{{prompt:...}}` placeholders in `rawText` using a single-pass
 * `O(N)` linear scan without regular expressions. Supports `\{{...}}` escaping, preserves unrecognized
 * tokens verbatim, and reports whether `{{cursor}}` was encountered.
 * @param {string} rawText Input template string.
 * @param {TemplateExpansionContext} [context] Expansion context.
 * @returns {{ hasCursor: boolean, value: string }}
 */
export function expandTemplateString(rawText, context = {}) {
    const source = typeof rawText === "string" ? rawText : "";
    if (source.length === 0 || !source.includes("{{")) {
        return { hasCursor: false, value: source };
    }

    const now =
        context.now instanceof Date && !Number.isNaN(context.now.getTime())
            ? context.now
            : new Date();
    const promptLookup = normalizePromptLookup(context.promptValues);
    let output = "";
    let hasCursor = false;
    let cursor = 0;

    while (cursor < source.length) {
        const nextOpen = source.indexOf("{{", cursor);
        if (nextOpen === -1) {
            output += source.slice(cursor);
            break;
        }
        if (nextOpen > cursor && source[nextOpen - 1] === "\\") {
            const escapedClose = source.indexOf("}}", nextOpen + 2);
            const escapedNested = source.indexOf("{{", nextOpen + 2);
            if (escapedClose !== -1 && (escapedNested === -1 || escapedNested > escapedClose)) {
                output += source.slice(cursor, nextOpen - 1);
                output += source.slice(nextOpen, escapedClose + 2);
                cursor = escapedClose + 2;
                continue;
            }
        }
        output += source.slice(cursor, nextOpen);
        const closeIndex = source.indexOf("}}", nextOpen + 2);
        if (closeIndex === -1) {
            output += source.slice(nextOpen);
            break;
        }
        const nestedOpen = source.indexOf("{{", nextOpen + 2);
        if (nestedOpen !== -1 && nestedOpen < closeIndex) {
            output += source.slice(nextOpen, nestedOpen);
            cursor = nestedOpen;
            continue;
        }
        const expression = source.slice(nextOpen + 2, closeIndex);
        const resolved = resolvePlaceholderExpression(expression, {
            folder: typeof context.folder === "string" ? context.folder : "",
            now,
            promptLookup,
            templateTitle: typeof context.templateTitle === "string" ? context.templateTitle : "",
            title: typeof context.title === "string" ? context.title : "",
        });
        if (resolved.matched) {
            if (resolved.isCursor) {
                hasCursor = true;
            }
            output += resolved.value;
        } else {
            output += source.slice(nextOpen, closeIndex + 2);
        }
        cursor = closeIndex + 2;
    }

    return { hasCursor, value: output };
}

/**
 * Extracts normalized parent folder path from a vault-relative file path (`""` at vault root).
 * @param {string | null | undefined} relativePath Vault-relative path.
 * @returns {string}
 */
export function extractParentFolder(relativePath) {
    const normalized = normalizeRelativeFolderRaw(relativePath);
    if (normalized.length === 0) {
        return "";
    }
    const lastSlash = normalized.lastIndexOf("/");
    return lastSlash === -1 ? "" : normalized.slice(0, lastSlash);
}

/**
 * Extracts filename stem (without trailing `.nom`) from a vault-relative file path.
 * @param {string | null | undefined} relativePath Vault-relative path.
 * @returns {string}
 */
export function extractStemFromRelativePath(relativePath) {
    const normalized = normalizeRelativeFolderRaw(relativePath);
    if (normalized.length === 0) {
        return "";
    }
    const lastSlash = normalized.lastIndexOf("/");
    const baseName = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
    return baseName.toLowerCase().endsWith(".nom") ? baseName.slice(0, -4) : baseName;
}

/**
 * Strips forbidden Layer-1 control characters from an expanded single-line string (such as a tag).
 * @param {string} value Expanded text.
 * @returns {string}
 */
export function sanitizeExpandedSingleLine(value) {
    let output = "";
    for (let index = 0; index < value.length; index += 1) {
        const character = value[index];
        const code = value.charCodeAt(index);
        if (isDisallowedSingleLineChar(character, code)) {
            continue;
        }
        output += character;
    }
    return output;
}

/**
 * Strips forbidden Layer-1 control/BiDi/BOM characters while preserving valid `\n` and `\t` in block text.
 * @param {string} value Expanded block string.
 * @returns {string}
 */
export function sanitizeExpandedString(value) {
    let needsSanitize = false;
    for (let index = 0; index < value.length; index += 1) {
        if (isDisallowedMultilineChar(value[index], value.charCodeAt(index))) {
            needsSanitize = true;
            break;
        }
    }
    if (!needsSanitize) {
        return value;
    }
    let output = "";
    for (let index = 0; index < value.length; index += 1) {
        const character = value[index];
        if (isDisallowedMultilineChar(character, value.charCodeAt(index))) {
            continue;
        }
        output += character;
    }
    return output;
}

/**
 * Single-pass scanner recording unique `{{prompt:...}}` expressions from `source` into `collected`.
 * @param {string} source Candidate template string.
 * @param {Map<string, TemplatePromptVariable>} collected Deduplicated prompt map.
 */
export function scanPromptsInString(source, collected) {
    if (source.length === 0 || !source.includes("{{") || collected.size >= MAX_TEMPLATE_PROMPTS) {
        return;
    }
    let cursor = 0;
    while (cursor < source.length && collected.size < MAX_TEMPLATE_PROMPTS) {
        const nextOpen = source.indexOf("{{", cursor);
        if (nextOpen === -1) {
            break;
        }
        if (nextOpen > cursor && source[nextOpen - 1] === "\\") {
            const escapedClose = source.indexOf("}}", nextOpen + 2);
            const escapedNested = source.indexOf("{{", nextOpen + 2);
            if (escapedClose !== -1 && (escapedNested === -1 || escapedNested > escapedClose)) {
                cursor = escapedClose + 2;
                continue;
            }
        }
        const closeIndex = source.indexOf("}}", nextOpen + 2);
        if (closeIndex === -1) {
            break;
        }
        const nestedOpen = source.indexOf("{{", nextOpen + 2);
        if (nestedOpen !== -1 && nestedOpen < closeIndex) {
            cursor = nestedOpen;
            continue;
        }
        const prompt = parsePromptExpression(source.slice(nextOpen + 2, closeIndex));
        if (prompt !== null) {
            const existing = collected.get(prompt.label);
            if (!existing) {
                collected.set(prompt.label, prompt);
            } else if (existing.defaultValue.length === 0 && prompt.defaultValue.length > 0) {
                existing.defaultValue = prompt.defaultValue;
            }
        }
        cursor = closeIndex + 2;
    }
}

/**
 * Strictly validates an already-expanded vault-relative folder path (zero placeholders permitted).
 * @param {string} rawFolder Expanded folder path.
 * @returns {{ normalized: string, valid: boolean }}
 */
export function validateExpandedFolderPath(rawFolder) {
    const normalized = normalizeRelativeFolderRaw(rawFolder);
    if (normalized.length === 0) {
        return { normalized: "", valid: true };
    }
    if (
        countUnicodeScalars(normalized) > MAX_DEFAULT_FOLDER_SCALARS ||
        hasControlOrBidiCharacter(normalized)
    ) {
        return { normalized: "", valid: false };
    }
    const cleanSegments = [];
    for (const rawSegment of normalized.split("/")) {
        const segment = rawSegment.trim();
        if (
            segment.length === 0 ||
            segment === "." ||
            segment === ".." ||
            segment.startsWith(".") ||
            segment.endsWith(".") ||
            hasForbiddenPathCharacter(segment) ||
            isWindowsReservedName(segment)
        ) {
            return { normalized: "", valid: false };
        }
        cleanSegments.push(segment);
    }
    return { normalized: cleanSegments.join("/"), valid: true };
}

/**
 * Validates an unexpanded or expanded `default_folder` field value stored on a `template` entity.
 * Allows valid `{{...}}` placeholder tokens inside segments while rejecting traversal, empty segments,
 * controls, BiDi characters, Windows reserved names, and forbidden OS characters outside placeholders.
 * @param {unknown} rawFolder Candidate `default_folder` value.
 * @returns {{ message: string | null, normalized: string, valid: boolean }}
 */
export function validateTemplateDefaultFolder(rawFolder) {
    if (typeof rawFolder !== "string") {
        return { message: null, normalized: "", valid: true };
    }
    const normalized = normalizeRelativeFolderRaw(rawFolder);
    if (normalized.length === 0) {
        return { message: null, normalized: "", valid: true };
    }
    if (countUnicodeScalars(normalized) > MAX_DEFAULT_FOLDER_SCALARS) {
        return {
            message: `Default folder must be at most ${MAX_DEFAULT_FOLDER_SCALARS} characters.`,
            normalized,
            valid: false,
        };
    }
    if (hasControlOrBidiCharacter(normalized)) {
        return {
            message: "Default folder contains invalid control characters.",
            normalized,
            valid: false,
        };
    }
    const cleanSegments = [];
    for (const rawSegment of normalized.split("/")) {
        const segment = rawSegment.trim();
        if (segment.length === 0) {
            return {
                message: "Default folder must not contain empty path segments.",
                normalized,
                valid: false,
            };
        }
        if (segment === "." || segment === "..") {
            return {
                message: "Default folder must not contain '.' or '..' segments.",
                normalized,
                valid: false,
            };
        }
        if (segment.startsWith(".") || segment.endsWith(".")) {
            return {
                message: "Default folder segments must not start or end with a dot.",
                normalized,
                valid: false,
            };
        }
        const literalPart = stripPlaceholderTokens(segment);
        if (hasForbiddenPathCharacter(literalPart)) {
            return {
                message: "Default folder contains invalid path characters.",
                normalized,
                valid: false,
            };
        }
        if (literalPart === segment && isWindowsReservedName(segment)) {
            return {
                message: "Default folder uses a reserved system name.",
                normalized,
                valid: false,
            };
        }
        cleanSegments.push(segment);
    }
    return { message: null, normalized: cleanSegments.join("/"), valid: true };
}

/**
 * Validates an unexpanded `title_pattern` field stored on a `template` entity (`<= 200` scalars,
 * zero control/BiDi characters, no path separators outside placeholders).
 * @param {unknown} rawPattern Candidate `title_pattern` string.
 * @returns {{ message: string | null, trimmed: string, valid: boolean }}
 */
export function validateTemplateTitlePattern(rawPattern) {
    if (typeof rawPattern !== "string") {
        return { message: null, trimmed: "", valid: true };
    }
    const trimmed = rawPattern.trim();
    if (trimmed.length === 0) {
        return { message: null, trimmed: "", valid: true };
    }
    if (countUnicodeScalars(trimmed) > MAX_TITLE_PATTERN_SCALARS) {
        return {
            message: `Title pattern must be at most ${MAX_TITLE_PATTERN_SCALARS} characters.`,
            trimmed,
            valid: false,
        };
    }
    if (hasControlOrBidiCharacter(trimmed)) {
        return {
            message: "Title pattern contains invalid control characters.",
            trimmed,
            valid: false,
        };
    }
    const literalPart = stripPlaceholderTokens(trimmed);
    if (hasForbiddenPathCharacter(literalPart)) {
        return {
            message: "Title pattern contains invalid filename characters.",
            trimmed,
            valid: false,
        };
    }
    return { message: null, trimmed, valid: true };
}

/**
 * Formats a `Date` as local `YYYY-MM-DD`.
 * @param {Date} date Local date instance.
 * @returns {string}
 */
function formatLocalDate(date) {
    return `${padFourDigits(date.getFullYear())}-${padTwoDigits(date.getMonth() + 1)}-${padTwoDigits(date.getDate())}`;
}

/**
 * Formats a `Date` shifted by `offsetDays` local calendar days as `YYYY-MM-DD`.
 * @param {Date} date Local base date.
 * @param {number} offsetDays Signed integer day offset.
 * @returns {string}
 */
function formatLocalDateWithOffset(date, offsetDays) {
    const shifted = new Date(date.getFullYear(), date.getMonth(), date.getDate() + offsetDays);
    return formatLocalDate(shifted);
}

/**
 * Formats a `Date`'s local calendar date as ISO-8601 week identifier `YYYY-Www`.
 * @param {Date} date Local date instance.
 * @returns {string}
 */
function formatLocalIsoWeek(date) {
    const utcCalendarDate = new Date(
        Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
    );
    const isoDay = utcCalendarDate.getUTCDay() || 7;
    utcCalendarDate.setUTCDate(utcCalendarDate.getUTCDate() + 4 - isoDay);
    const isoYear = utcCalendarDate.getUTCFullYear();
    const yearStart = new Date(Date.UTC(isoYear, 0, 1));
    const dayOfYear =
        Math.floor((utcCalendarDate.getTime() - yearStart.getTime()) / MILLISECONDS_PER_DAY) + 1;
    const weekNumber = Math.ceil(dayOfYear / 7);
    return `${padFourDigits(isoYear)}-W${padTwoDigits(weekNumber)}`;
}

/**
 * Formats a `Date` as local 24-hour `HH:MM`.
 * @param {Date} date Local date instance.
 * @returns {string}
 */
function formatLocalTime(date) {
    return `${padTwoDigits(date.getHours())}:${padTwoDigits(date.getMinutes())}`;
}

/**
 * Formats a `Date` as strict `NOM-TYPE-001` UTC timestamp `YYYY-MM-DDTHH:MM:SSZ`.
 * @param {Date} date Date instance.
 * @returns {string}
 */
function formatUtcTimestamp(date) {
    return `${padFourDigits(date.getUTCFullYear())}-${padTwoDigits(date.getUTCMonth() + 1)}-${padTwoDigits(date.getUTCDate())}T${padTwoDigits(date.getUTCHours())}:${padTwoDigits(date.getUTCMinutes())}:${padTwoDigits(date.getUTCSeconds())}Z`;
}

/**
 * Returns true when `text` contains any Layer-1-invalid control, BOM, or BiDi override character.
 * @param {string} text Candidate string.
 * @returns {boolean}
 */
function hasControlOrBidiCharacter(text) {
    for (let index = 0; index < text.length; index += 1) {
        if (isDisallowedSingleLineChar(text[index], text.charCodeAt(index))) {
            return true;
        }
    }
    return false;
}

/**
 * Returns true when `segment` contains forbidden cross-platform path characters.
 * @param {string} segment Candidate path segment.
 * @returns {boolean}
 */
function hasForbiddenPathCharacter(segment) {
    for (let index = 0; index < segment.length; index += 1) {
        if (FORBIDDEN_PATH_CHARACTERS.has(segment[index])) {
            return true;
        }
    }
    return false;
}

/**
 * Returns true when a character is disallowed inside multiline `.nom` block strings.
 * @param {string} character Single UTF-16 code unit string.
 * @param {number} code Code unit value.
 * @returns {boolean}
 */
function isDisallowedMultilineChar(character, code) {
    return (
        (code < 0x20 && code !== 0x09 && code !== 0x0a) ||
        code === 0x7f ||
        (code >= 0x80 && code <= 0x9f) ||
        code === 0xfeff ||
        BIDI_CONTROL_CHARACTERS.has(character)
    );
}

/**
 * Returns true when a character is disallowed inside single-line `.nom` strings, tags, or paths.
 * @param {string} character Single UTF-16 code unit string.
 * @param {number} code Code unit value.
 * @returns {boolean}
 */
function isDisallowedSingleLineChar(character, code) {
    return (
        code < 0x20 ||
        code === 0x7f ||
        (code >= 0x80 && code <= 0x9f) ||
        code === 0xfeff ||
        BIDI_CONTROL_CHARACTERS.has(character)
    );
}

/**
 * Returns true when `segment` matches a Windows reserved DOS device name.
 * @param {string} segment Candidate path segment.
 * @returns {boolean}
 */
function isWindowsReservedName(segment) {
    const dotIndex = segment.indexOf(".");
    const baseName = dotIndex === -1 ? segment : segment.slice(0, dotIndex);
    return WINDOWS_RESERVED_DEVICE_NAMES.has(baseName.trimEnd().toUpperCase());
}

/**
 * Copies user-supplied prompt values into a prototype-safe `Map<string, string>`.
 * @param {Map<string, string> | Record<string, string> | null | undefined} promptValues Caller values.
 * @returns {Map<string, string>}
 */
function normalizePromptLookup(promptValues) {
    /** @type {Map<string, string>} */
    const lookup = new Map();
    if (promptValues instanceof Map) {
        for (const [key, value] of promptValues.entries()) {
            const label = String(key ?? "").trim();
            if (label.length > 0) {
                lookup.set(label, String(value ?? ""));
            }
        }
        return lookup;
    }
    if (promptValues && typeof promptValues === "object") {
        for (const key of Object.keys(promptValues)) {
            const label = key.trim();
            if (label.length > 0) {
                lookup.set(label, String(promptValues[key] ?? ""));
            }
        }
    }
    return lookup;
}

/**
 * Normalizes path separators and trims outer slashes from a candidate folder path.
 * @param {unknown} rawPath Candidate vault-relative path.
 * @returns {string}
 */
function normalizeRelativeFolderRaw(rawPath) {
    if (typeof rawPath !== "string") {
        return "";
    }
    let normalized = rawPath.trim().replaceAll("\\", "/");
    while (normalized.startsWith("/")) {
        normalized = normalized.slice(1);
    }
    while (normalized.endsWith("/")) {
        normalized = normalized.slice(0, -1);
    }
    return normalized;
}

/**
 * Formats an integer as zero-padded 4-digit string.
 * @param {number} value Non-negative integer.
 * @returns {string}
 */
function padFourDigits(value) {
    return String(value).padStart(4, "0");
}

/**
 * Formats an integer as zero-padded 2-digit string.
 * @param {number} value Non-negative integer.
 * @returns {string}
 */
function padTwoDigits(value) {
    return String(value).padStart(2, "0");
}

/**
 * Parses a relative date offset placeholder (`date+Nd` or `date-Nd`, `1 <= N <= 3650`).
 * @param {string} expression Placeholder inner expression.
 * @returns {number | null} Signed day offset or `null`.
 */
function parseDateOffsetExpression(expression) {
    if (!expression.startsWith("date") || !expression.endsWith("d") || expression.length < 7) {
        return null;
    }
    const signChar = expression[4];
    if (signChar !== "+" && signChar !== "-") {
        return null;
    }
    const digits = expression.slice(5, -1);
    if (digits.length === 0 || digits.length > 4) {
        return null;
    }
    for (let index = 0; index < digits.length; index += 1) {
        const code = digits.charCodeAt(index);
        if (code < 0x30 || code > 0x39) {
            return null;
        }
    }
    const days = Number.parseInt(digits, 10);
    if (!Number.isSafeInteger(days) || days < 1 || days > MAX_DATE_OFFSET_DAYS) {
        return null;
    }
    return signChar === "-" ? -days : days;
}

/**
 * Parses `prompt:<label>` or `prompt:<label>|<default>`, returning `null` when malformed.
 * @param {string} expression Placeholder inner expression.
 * @returns {TemplatePromptVariable | null}
 */
function parsePromptExpression(expression) {
    if (!expression.startsWith(PROMPT_PREFIX)) {
        return null;
    }
    const rest = expression.slice(PROMPT_PREFIX.length);
    const pipeIndex = rest.indexOf("|");
    const rawLabel = pipeIndex === -1 ? rest : rest.slice(0, pipeIndex);
    const defaultValue = pipeIndex === -1 ? "" : rest.slice(pipeIndex + 1);
    const label = rawLabel.trim();
    if (
        label.length === 0 ||
        countUnicodeScalars(label) > MAX_PROMPT_LABEL_SCALARS ||
        hasControlOrBidiCharacter(label)
    ) {
        return null;
    }
    return { defaultValue, label };
}

/**
 * Evaluates one inner `{{expression}}` against built-in tokens and `promptLookup`.
 * @param {string} expression Inner placeholder text.
 * @param {{ folder: string, now: Date, promptLookup: Map<string, string>, templateTitle: string, title: string }} context Normalized context.
 * @returns {{ isCursor: boolean, matched: boolean, value: string }}
 */
function resolvePlaceholderExpression(expression, context) {
    if (expression === "cursor") {
        return { isCursor: true, matched: true, value: "" };
    }
    if (expression === "title") {
        return { isCursor: false, matched: true, value: context.title };
    }
    if (expression === "date") {
        return { isCursor: false, matched: true, value: formatLocalDate(context.now) };
    }
    if (expression === "time") {
        return { isCursor: false, matched: true, value: formatLocalTime(context.now) };
    }
    if (expression === "datetime") {
        return {
            isCursor: false,
            matched: true,
            value: `${formatLocalDate(context.now)} ${formatLocalTime(context.now)}`,
        };
    }
    if (expression === "utc") {
        return { isCursor: false, matched: true, value: formatUtcTimestamp(context.now) };
    }
    if (expression === "year") {
        return { isCursor: false, matched: true, value: padFourDigits(context.now.getFullYear()) };
    }
    if (expression === "month") {
        return { isCursor: false, matched: true, value: padTwoDigits(context.now.getMonth() + 1) };
    }
    if (expression === "day") {
        return { isCursor: false, matched: true, value: padTwoDigits(context.now.getDate()) };
    }
    if (expression === "weekday") {
        return { isCursor: false, matched: true, value: BUILTIN_WEEKDAYS[context.now.getDay()] };
    }
    if (expression === "week") {
        return { isCursor: false, matched: true, value: formatLocalIsoWeek(context.now) };
    }
    if (expression === "folder") {
        return { isCursor: false, matched: true, value: context.folder };
    }
    if (expression === "template") {
        return { isCursor: false, matched: true, value: context.templateTitle };
    }

    const dayOffset = parseDateOffsetExpression(expression);
    if (dayOffset !== null) {
        return {
            isCursor: false,
            matched: true,
            value: formatLocalDateWithOffset(context.now, dayOffset),
        };
    }

    const prompt = parsePromptExpression(expression);
    if (prompt !== null) {
        const value = context.promptLookup.has(prompt.label)
            ? (context.promptLookup.get(prompt.label) ?? "")
            : prompt.defaultValue;
        return { isCursor: false, matched: true, value };
    }
    return { isCursor: false, matched: false, value: "" };
}

/**
 * Removes balanced `{{...}}` tokens from `text` so static pattern characters can be validated
 * without flagging placeholder syntax such as `:` in `{{prompt:Client}}`.
 * @param {string} text Candidate pattern segment.
 * @returns {string}
 */
function stripPlaceholderTokens(text) {
    if (!text.includes("{{")) {
        return text;
    }
    let output = "";
    let cursor = 0;
    while (cursor < text.length) {
        const nextOpen = text.indexOf("{{", cursor);
        if (nextOpen === -1) {
            output += text.slice(cursor);
            break;
        }
        const closeIndex = text.indexOf("}}", nextOpen + 2);
        if (closeIndex === -1) {
            output += text.slice(cursor);
            break;
        }
        const nestedOpen = text.indexOf("{{", nextOpen + 2);
        if (nestedOpen !== -1 && nestedOpen < closeIndex) {
            output += text.slice(cursor, nestedOpen);
            cursor = nestedOpen;
            continue;
        }
        output += text.slice(cursor, nextOpen);
        cursor = closeIndex + 2;
    }
    return output;
}
