// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure formatting, path normalization, validation, DOM focus, and layout helpers shared across
 * core `app-base` UI controllers.
 */

import { formatDirectiveLabel, getEntityAliases } from "./nom_ast_helpers.js";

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
const FORBIDDEN_VAULT_FILE_CHARACTERS = new Set(["/", "\\", ":", "*", "?", "\"", "<", ">", "|"]);
const INLINE_FOCUS_SCROLL_MARGIN_PX = 16;
const MAX_VAULT_FILE_STEM_BYTES = 200;
const PATH_SEPARATOR_PATTERN = /\\+/g;
const TRIM_SLASH_PATTERN = /^\/+|\/+$/g;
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

/**
 * Composes a normalized vault-relative path for moving `oldRelativePath` into `targetFolderPath`.
 * Preserves the full file name including any hidden extension.
 * @param {string} oldRelativePath Current normalized relative file path.
 * @param {string} targetFolderPath Destination relative folder path (empty string for vault root).
 * @returns {string | null}
 */
export function buildMovedVaultFilePath(oldRelativePath, targetFolderPath) {
    const fileName = extractVaultFileName(oldRelativePath);
    if (fileName.length === 0) {
        return null;
    }
    const normalizedFolder = normalizeVaultRelativePath(targetFolderPath);
    return normalizedFolder.length === 0 ? fileName : `${normalizedFolder}/${fileName}`;
}

/**
 * Composes a normalized vault-relative path for renaming `oldRelativePath` to `nextDisplayName`,
 * preserving both its parent folder and its hidden file extension.
 * @param {string} oldRelativePath Current normalized relative file path.
 * @param {string} nextDisplayName New extension-free file name stem.
 * @returns {string | null}
 */
export function buildRenamedVaultFilePath(oldRelativePath, nextDisplayName) {
    const normalizedOld = normalizeVaultRelativePath(oldRelativePath);
    const fileName = extractVaultFileName(normalizedOld);
    const trimmedStem = typeof nextDisplayName === "string" ? nextDisplayName.trim() : "";
    if (fileName.length === 0 || trimmedStem.length === 0) {
        return null;
    }
    const { extensionSuffix } = splitFileNameStemExtension(fileName);
    const renamedFileName = `${trimmedStem}${extensionSuffix}`;
    const slashIndex = normalizedOld.lastIndexOf("/");
    return slashIndex === -1
        ? renamedFileName
        : `${normalizedOld.slice(0, slashIndex)}/${renamedFileName}`;
}

/**
 * Composes a normalized vault-relative path for renaming `oldFolderPath` to `nextFolderName`
 * inside its existing parent directory.
 * @param {string} oldFolderPath Current normalized relative folder path.
 * @param {string} nextFolderName New single folder name segment.
 * @returns {string | null}
 */
export function buildRenamedVaultFolderPath(oldFolderPath, nextFolderName) {
    const normalizedOld = normalizeVaultRelativePath(oldFolderPath);
    const trimmedName = typeof nextFolderName === "string" ? nextFolderName.trim() : "";
    if (normalizedOld.length === 0 || trimmedName.length === 0) {
        return null;
    }
    const slashIndex = normalizedOld.lastIndexOf("/");
    return slashIndex === -1
        ? trimmedName
        : `${normalizedOld.slice(0, slashIndex)}/${trimmedName}`;
}

/**
 * Removes `folderPath` and every nested descendant path (`folderPath/*`) from `expandedFolders`.
 * @param {Set<string> | null | undefined} expandedFolders Mutable expanded-folder set.
 * @param {unknown} folderPath Vault-relative folder path to collapse.
 * @returns {boolean}
 */
export function collapseFolderSubtree(expandedFolders, folderPath) {
    if (!expandedFolders || expandedFolders.size === 0) {
        return false;
    }
    const normalized = normalizeVaultRelativePath(folderPath);
    if (normalized.length === 0) {
        return false;
    }
    const descendantPrefix = `${normalized}/`;
    let changed = expandedFolders.delete(normalized);
    for (const entry of expandedFolders) {
        if (entry.startsWith(descendantPrefix)) {
            expandedFolders.delete(entry);
            changed = true;
        }
    }
    return changed;
}

/**
 * Extracts all ancestor folder paths for a normalized relative vault file path.
 * @param {unknown} relativePath Relative file path (for example `archive/2026/item.nom`).
 * @returns {Array<string>}
 */
export function collectAncestorFolders(relativePath) {
    const normalized = normalizeVaultRelativePath(relativePath);
    if (normalized.length === 0) {
        return [];
    }
    const segments = normalized.split("/");
    const ancestors = [];
    let prefix = "";
    for (let index = 0; index < segments.length - 1; index += 1) {
        prefix = prefix.length === 0 ? segments[index] : `${prefix}/${segments[index]}`;
        ancestors.push(prefix);
    }
    return ancestors;
}

/**
 * Computes one-based cursor line/column and total line count in a single pass over `text`.
 * @param {string} text Source text.
 * @param {number} rawOffset Caret offset.
 * @returns {{ column: number, line: number, lineCount: number }}
 */
export function computeCursorAndLineCount(text, rawOffset) {
    const source = typeof text === "string" ? text : "";
    const offset = Number.isFinite(rawOffset)
        ? Math.max(0, Math.min(source.length, Math.floor(rawOffset)))
        : 0;
    let line = 1;
    let lastNewlineIndex = -1;
    let searchFrom = 0;
    while (searchFrom < offset) {
        const newlineIndex = source.indexOf("\n", searchFrom);
        if (newlineIndex === -1 || newlineIndex >= offset) {
            break;
        }
        line += 1;
        lastNewlineIndex = newlineIndex;
        searchFrom = newlineIndex + 1;
    }
    let lineCount = line;
    let tailSearch = offset;
    while (tailSearch < source.length) {
        const newlineIndex = source.indexOf("\n", tailSearch);
        if (newlineIndex === -1) {
            break;
        }
        lineCount += 1;
        tailSearch = newlineIndex + 1;
    }
    return {
        column: offset - lastNewlineIndex,
        line,
        lineCount,
    };
}

/**
 * Computes one-based line and column indices for a cursor offset inside `text`.
 * @param {string} text Source text.
 * @param {number} rawOffset Caret offset.
 * @returns {{ column: number, line: number }}
 */
export function computeCursorLineColumn(text, rawOffset) {
    const offset = Number.isFinite(rawOffset)
        ? Math.max(0, Math.min(text.length, Math.floor(rawOffset)))
        : 0;
    let line = 1;
    let lastNewlineIndex = -1;
    let searchFrom = 0;
    while (searchFrom < offset) {
        const newlineIndex = text.indexOf("\n", searchFrom);
        if (newlineIndex === -1 || newlineIndex >= offset) {
            break;
        }
        line += 1;
        lastNewlineIndex = newlineIndex;
        searchFrom = newlineIndex + 1;
    }
    return {
        column: offset - lastNewlineIndex,
        line,
    };
}

/**
 * Computes the exact UTF-8 byte length of `text` without allocating a `Uint8Array`, matching
 * `TextEncoder` for ASCII, BMP, valid surrogate pairs (`4` bytes), and lone surrogates (`3` bytes).
 * @param {string} text Input string.
 * @returns {number}
 */
export function computeUtf8ByteLength(text) {
    if (typeof text !== "string" || text.length === 0) {
        return 0;
    }
    let bytes = 0;
    const length = text.length;
    for (let index = 0; index < length; index += 1) {
        const code = text.charCodeAt(index);
        if (code <= 0x7f) {
            bytes += 1;
        } else if (code <= 0x7ff) {
            bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff) {
            if (index + 1 < length) {
                const next = text.charCodeAt(index + 1);
                if (next >= 0xdc00 && next <= 0xdfff) {
                    bytes += 4;
                    index += 1;
                    continue;
                }
            }
            bytes += 3;
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

/**
 * Expands every ancestor folder of `relativePath` inside `expandedFolders`.
 * @param {Set<string> | null | undefined} expandedFolders Mutable expanded-folder set.
 * @param {unknown} relativePath Vault-relative file or folder path.
 * @returns {boolean}
 */
export function expandAncestorFolders(expandedFolders, relativePath) {
    if (!expandedFolders) {
        return false;
    }
    let changed = false;
    for (const folderPath of collectAncestorFolders(relativePath)) {
        if (!expandedFolders.has(folderPath)) {
            expandedFolders.add(folderPath);
            changed = true;
        }
    }
    return changed;
}

/**
 * Expands `folderPath` and every ancestor folder leading to it inside `expandedFolders`.
 * @param {Set<string> | null | undefined} expandedFolders Mutable expanded-folder set.
 * @param {unknown} folderPath Vault-relative folder path to expand.
 * @returns {boolean}
 */
export function expandFolderWithAncestors(expandedFolders, folderPath) {
    if (!expandedFolders) {
        return false;
    }
    const normalized = normalizeVaultRelativePath(folderPath);
    if (normalized.length === 0) {
        return false;
    }
    let changed = expandAncestorFolders(expandedFolders, normalized);
    if (!expandedFolders.has(normalized)) {
        expandedFolders.add(normalized);
        changed = true;
    }
    return changed;
}

/**
 * Extracts the base file name after the final `/` separator from a relative vault path.
 * @param {unknown} rawPath Candidate vault-relative file path.
 * @returns {string}
 */
export function extractVaultFileName(rawPath) {
    const normalized = normalizeVaultRelativePath(rawPath);
    if (normalized.length === 0) {
        return "";
    }
    const slashIndex = normalized.lastIndexOf("/");
    return slashIndex === -1 ? normalized : normalized.slice(slashIndex + 1);
}

/**
 * Filters and ranks vault entities for the Quick Switcher modal (matching titles, aliases, IDs, paths, and directives).
 * @param {Array<EntitySummary>} entities All indexed entity summaries.
 * @param {string} rawQuery Search string typed by the user.
 * @param {number} limit Maximum results returned.
 * @returns {Array<EntitySummary>}
 */
export function filterQuickSwitcherEntities(entities, rawQuery, limit) {
    const needle = String(rawQuery ?? "").trim().toLowerCase();
    const matches = [];
    for (const summary of entities ?? []) {
        const title = String(summary.titlePlain || summary.id).toLowerCase();
        if (needle.length === 0) {
            matches.push({ score: 0, summary, title });
            continue;
        }
        const aliases = getEntityAliases(summary.fields);
        const identifier = String(summary.id ?? "").toLowerCase();
        const directive = String(summary.directive ?? "").toLowerCase();
        const relativePath = String(summary.relativePath ?? "").toLowerCase();
        const { score } = scoreQuickSwitcherEntity(
            needle,
            title,
            aliases,
            identifier,
            relativePath,
            directive
        );
        if (score >= 0) {
            matches.push({ score, summary, title });
        }
    }
    matches.sort((left, right) => left.score - right.score || left.title.localeCompare(right.title));
    return matches.slice(0, limit).map((entry) => entry.summary);
}

/**
 * Filters and ranks all vault files (`.nom` entities, invalid `.nom`, and non-`.nom` files)
 * for the Quick Switcher dialog using prefix, substring, alias, and fuzzy subsequence ranking.
 * @param {Array<EntitySummary>} entities Indexed entity summaries.
 * @param {Array<VaultFileEntry>} vaultFiles All discovered vault file entries.
 * @param {string} rawQuery Search string typed by the user.
 * @param {number} limit Maximum candidates returned.
 * @returns {Array<{ badgeText: string | null, directive: string | null, displayName: string, entityId: string | null, isInvalidNom: boolean, kind: "entity" | "vault_file", matchedAlias: string | null, relativePath: string }>}
 */
export function filterQuickSwitcherItems(entities, vaultFiles, rawQuery, limit) {
    const needle = String(rawQuery ?? "").trim().toLowerCase();
    const indexedPaths = new Set();
    /** @type {Array<{ item: { badgeText: string | null, directive: string | null, displayName: string, entityId: string | null, isInvalidNom: boolean, kind: "entity" | "vault_file", matchedAlias: string | null, relativePath: string }, score: number, sortKey: string }>} */
    const scored = [];

    for (const summary of entities ?? []) {
        const normalizedPath = normalizeVaultRelativePath(summary.relativePath);
        indexedPaths.add(normalizedPath.toLowerCase());
        const displayName = summary.titlePlain || summary.id;
        const { matchedAlias, score } =
            needle.length === 0
                ? { matchedAlias: null, score: 0 }
                : scoreQuickSwitcherEntity(
                      needle,
                      displayName.toLowerCase(),
                      getEntityAliases(summary.fields),
                      String(summary.id ?? "").toLowerCase(),
                      normalizedPath.toLowerCase(),
                      String(summary.directive ?? "").toLowerCase()
                  );
        if (score >= 0) {
            scored.push({
                item: {
                    badgeText: null,
                    directive: summary.directive ?? "document",
                    displayName,
                    entityId: summary.id,
                    isInvalidNom: false,
                    kind: "entity",
                    matchedAlias,
                    relativePath: normalizedPath,
                },
                score,
                sortKey: displayName.toLowerCase(),
            });
        }
    }

    for (const file of vaultFiles ?? []) {
        if (!file || file.isSidecar) {
            continue;
        }
        const normalizedPath = normalizeVaultRelativePath(file.relativePath);
        if (normalizedPath.length === 0 || indexedPaths.has(normalizedPath.toLowerCase())) {
            continue;
        }
        const fileName = extractVaultFileName(normalizedPath);
        const { displayName, extensionSuffix } = splitFileNameStemExtension(fileName);
        const isInvalidNom = Boolean(file.isNom && !file.entityId);
        const extBadge = extensionSuffix.startsWith(".")
            ? extensionSuffix.slice(1).toUpperCase().slice(0, 8)
            : "FILE";
        const badgeText = isInvalidNom ? "ERR" : extBadge;
        const score = scoreQuickSwitcherFields(needle, [
            (displayName || fileName).toLowerCase(),
            fileName.toLowerCase(),
            normalizedPath.toLowerCase(),
            badgeText.toLowerCase(),
        ]);
        if (score >= 0) {
            scored.push({
                item: {
                    badgeText,
                    directive: null,
                    displayName: displayName || fileName,
                    entityId: null,
                    isInvalidNom,
                    kind: "vault_file",
                    matchedAlias: null,
                    relativePath: normalizedPath,
                },
                score: score + 1,
                sortKey: (displayName || fileName).toLowerCase(),
            });
        }
    }

    scored.sort(
        (left, right) =>
            left.score - right.score ||
            left.sortKey.localeCompare(right.sortKey) ||
            left.item.relativePath.localeCompare(right.item.relativePath)
    );
    return scored.slice(0, limit).map((entry) => entry.item);
}

/**
 * Scores one indexed entity across title (slot 0), aliases (slot 1), ID (slot 2), path (slot 3),
 * and directive (slot 4), returning the best score and winning alias when an alias drove the match.
 * @param {string} needle Lowercased trimmed query string.
 * @param {string} titleLower Lowercased filename-stem title.
 * @param {Array<string>} aliases Ordered entity alias strings.
 * @param {string} idLower Lowercased entity ID.
 * @param {string} pathLower Lowercased relative vault path.
 * @param {string} directiveLower Lowercased entity directive.
 * @returns {{ matchedAlias: string | null, score: number }}
 */
function scoreQuickSwitcherEntity(needle, titleLower, aliases, idLower, pathLower, directiveLower) {
    if (needle.length === 0) {
        return { matchedAlias: null, score: 0 };
    }
    const titleScore = scoreSingleQuickSwitcherField(needle, titleLower, 0);
    if (titleScore === 0) {
        return { matchedAlias: null, score: 0 };
    }
    let bestAliasScore = -1;
    /** @type {string | null} */
    let bestAlias = null;
    for (const alias of aliases) {
        const aliasScore = scoreSingleQuickSwitcherField(needle, alias.toLowerCase(), 1);
        if (aliasScore !== -1 && (bestAliasScore === -1 || aliasScore < bestAliasScore)) {
            bestAliasScore = aliasScore;
            bestAlias = alias;
        }
    }
    const idScore = scoreSingleQuickSwitcherField(needle, idLower, 2);
    const pathScore = scoreSingleQuickSwitcherField(needle, pathLower, 3);
    const directiveScore = scoreSingleQuickSwitcherField(needle, directiveLower, 4);

    let bestScore = titleScore;
    if (bestAliasScore !== -1 && (bestScore === -1 || bestAliasScore < bestScore)) {
        bestScore = bestAliasScore;
    }
    if (idScore !== -1 && (bestScore === -1 || idScore < bestScore)) {
        bestScore = idScore;
    }
    if (pathScore !== -1 && (bestScore === -1 || pathScore < bestScore)) {
        bestScore = pathScore;
    }
    if (directiveScore !== -1 && (bestScore === -1 || directiveScore < bestScore)) {
        bestScore = directiveScore;
    }
    const matchedAlias =
        bestAlias !== null && (titleScore === -1 || bestAliasScore < titleScore)
            ? bestAlias
            : null;
    return { matchedAlias, score: bestScore };
}

/**
 * Scores a list of lowercased candidate fields against `needle` (`0` = best, `-1` = no match).
 * @param {string} needle Lowercased trimmed query string.
 * @param {Array<string>} fields Candidate lowercased fields in priority order.
 * @returns {number}
 */
function scoreQuickSwitcherFields(needle, fields) {
    if (needle.length === 0) {
        return 0;
    }
    let best = -1;
    for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
        const fieldScore = scoreSingleQuickSwitcherField(needle, fields[fieldIndex], fieldIndex);
        if (fieldScore !== -1 && (best === -1 || fieldScore < best)) {
            best = fieldScore;
        }
    }
    return best;
}

/**
 * Scores one lowercased candidate field against `needle` at priority slot `fieldIndex` (`-1` = no match).
 * @param {string} needle Lowercased trimmed query string.
 * @param {string} text Lowercased field text.
 * @param {number} fieldIndex Priority slot weight (`0` = highest).
 * @returns {number}
 */
function scoreSingleQuickSwitcherField(needle, text, fieldIndex) {
    if (!text) {
        return -1;
    }
    if (text === needle) {
        return fieldIndex * 10;
    }
    if (text.startsWith(needle)) {
        return 100 + fieldIndex * 10;
    }
    const subIndex = text.indexOf(needle);
    if (subIndex !== -1) {
        const boundaryBonus = subIndex > 0 && /[\s/_-]/.test(text[subIndex - 1]) ? 0 : 20;
        return 200 + boundaryBonus + fieldIndex * 10 + Math.min(subIndex, 40);
    }
    const fuzzyGap = matchSubsequenceGap(needle, text);
    if (fuzzyGap !== -1) {
        return 400 + fieldIndex * 10 + Math.min(fuzzyGap, 80);
    }
    return -1;
}

function matchSubsequenceGap(needle, haystack) {
    let needleIdx = 0;
    let firstMatch = -1;
    let lastMatch = -1;
    for (let hayIdx = 0; hayIdx < haystack.length && needleIdx < needle.length; hayIdx += 1) {
        if (haystack[hayIdx] === needle[needleIdx]) {
            if (firstMatch === -1) {
                firstMatch = hayIdx;
            }
            lastMatch = hayIdx;
            needleIdx += 1;
        }
    }
    if (needleIdx < needle.length) {
        return -1;
    }
    return lastMatch - firstMatch - needle.length + 1;
}

/**
 * Focuses `targetElement` and moves the caret to the end when supported.
 * @param {HTMLElement | HTMLInputElement | HTMLTextAreaElement | null | undefined} targetElement Focus target.
 * @param {{ preventScroll?: boolean }} [options] Optional focus behavior flags.
 */
export function focusAndPlaceCaret(targetElement, options = {}) {
    if (targetElement === null || targetElement === undefined) {
        return;
    }
    if (typeof targetElement.focus === "function") {
        if (options.preventScroll) {
            try {
                targetElement.focus({ preventScroll: true });
            } catch {
                targetElement.focus();
            }
        } else {
            targetElement.focus();
        }
    }
    const textControl = /** @type {HTMLInputElement | HTMLTextAreaElement} */ (targetElement);
    if (
        typeof textControl.setSelectionRange === "function" &&
        typeof textControl.value === "string"
    ) {
        const length = textControl.value.length;
        textControl.setSelectionRange(length, length);
    }
}

/**
 * Focuses `targetElement` and selects its full text value when supported.
 * @param {HTMLElement | HTMLInputElement | HTMLTextAreaElement | null | undefined} targetElement Focus target.
 */
export function focusAndSelectText(targetElement) {
    if (targetElement === null || targetElement === undefined) {
        return;
    }
    if (typeof targetElement.focus === "function") {
        targetElement.focus();
    }
    const textControl = /** @type {HTMLInputElement | HTMLTextAreaElement} */ (targetElement);
    if (typeof textControl.select === "function") {
        textControl.select();
        return;
    }
    if (
        typeof textControl.setSelectionRange === "function" &&
        typeof textControl.value === "string"
    ) {
        textControl.setSelectionRange(0, textControl.value.length);
    }
}

/**
 * Focuses an inline editor control without browser scroll-jumping, nudging `scrollContainer`
 * minimally only when `targetElement` falls outside the visible vertical viewport bounds.
 * @param {HTMLElement | HTMLInputElement | HTMLTextAreaElement | null | undefined} targetElement Focus target.
 * @param {HTMLElement | null | undefined} scrollContainer Enclosing `.workspace-scroll` container.
 */
export function focusInlineTargetPreservingScroll(targetElement, scrollContainer) {
    if (targetElement === null || targetElement === undefined) {
        return;
    }
    focusAndPlaceCaret(targetElement, { preventScroll: true });
    if (
        scrollContainer === null ||
        scrollContainer === undefined ||
        !Number.isFinite(scrollContainer.scrollTop) ||
        typeof targetElement.getBoundingClientRect !== "function" ||
        typeof scrollContainer.getBoundingClientRect !== "function"
    ) {
        return;
    }
    const targetRect = targetElement.getBoundingClientRect();
    const containerRect = scrollContainer.getBoundingClientRect();
    if (
        !Number.isFinite(targetRect?.top) ||
        !Number.isFinite(targetRect?.bottom) ||
        !Number.isFinite(targetRect?.height) ||
        targetRect.height <= 0 ||
        !Number.isFinite(containerRect?.top) ||
        !Number.isFinite(containerRect?.bottom) ||
        !Number.isFinite(containerRect?.height) ||
        containerRect.height <= 0
    ) {
        return;
    }
    const verticalMargin = Math.min(
        INLINE_FOCUS_SCROLL_MARGIN_PX,
        Math.floor(containerRect.height / 4)
    );
    const visibleTop = containerRect.top + verticalMargin;
    const visibleBottom = containerRect.bottom - verticalMargin;
    if (targetRect.bottom > visibleBottom) {
        const overflowBottom = Math.ceil(targetRect.bottom - visibleBottom);
        const maxDownShift = Math.max(0, Math.floor(targetRect.top - visibleTop));
        const shift = targetRect.top > visibleTop ? Math.min(overflowBottom, maxDownShift) : 0;
        if (shift > 0) {
            scrollContainer.scrollTop += shift;
        }
    } else if (targetRect.top < visibleTop) {
        const overflowTop = Math.ceil(visibleTop - targetRect.top);
        scrollContainer.scrollTop = Math.max(0, scrollContainer.scrollTop - overflowTop);
    }
}

/**
 * Formats a UTF-8 byte count string for the Raw `.nom` status chip.
 * @param {string} text Raw source text.
 * @returns {string}
 */
export function formatByteCount(text) {
    const bytes = computeUtf8ByteLength(text);
    if (bytes >= 1024) {
        return `${(bytes / 1024).toFixed(1)} KiB`;
    }
    return `${bytes} B`;
}

/**
 * Formats an unknown error into a concise Sentence-case user notice.
 * @param {unknown} error Caught rejection or error.
 * @returns {string}
 */
export function formatErrorMessage(error) {
    if (error instanceof Error && error.message.length > 0) {
        return error.message;
    }
    return "Operation failed.";
}

/**
 * Returns true when `segment` contains forbidden cross-platform filename, control, or BiDi characters.
 * @param {string} segment Candidate trimmed filename or folder segment.
 * @returns {boolean}
 */
export function hasInvalidPathSegmentCharacter(segment) {
    for (let index = 0; index < segment.length; index += 1) {
        const character = segment[index];
        const code = segment.charCodeAt(index);
        if (
            FORBIDDEN_VAULT_FILE_CHARACTERS.has(character) ||
            BIDI_CONTROL_CHARACTERS.has(character) ||
            code < 0x20 ||
            code === 0x7f ||
            (code >= 0x80 && code <= 0x9f)
        ) {
            return true;
        }
    }
    return false;
}

/**
 * Returns true when `relativePath` equals `folderPath` or resides directly or deeply inside it.
 * @param {unknown} relativePath Candidate vault-relative file or folder path.
 * @param {unknown} folderPath Normalized relative folder path.
 * @returns {boolean}
 */
export function isPathInsideFolder(relativePath, folderPath) {
    const normalizedPath = normalizeVaultRelativePath(relativePath);
    const normalizedFolder = normalizeVaultRelativePath(folderPath);
    if (normalizedPath.length === 0 || normalizedFolder.length === 0) {
        return false;
    }
    return (
        normalizedPath === normalizedFolder ||
        normalizedPath.startsWith(`${normalizedFolder}/`)
    );
}

/**
 * Returns true when `segment` matches a Windows reserved DOS device name (with or without extension).
 * @param {string} segment Candidate trimmed filename or folder segment.
 * @returns {boolean}
 */
export function isWindowsReservedDeviceName(segment) {
    const dotIndex = segment.indexOf(".");
    const baseName = dotIndex === -1 ? segment : segment.slice(0, dotIndex);
    return WINDOWS_RESERVED_DEVICE_NAMES.has(baseName.trimEnd().toUpperCase());
}

/**
 * Normalizes path separators and trims leading or trailing slashes from a relative vault path.
 * @param {unknown} rawPath Candidate vault-relative path.
 * @returns {string}
 */
export function normalizeVaultRelativePath(rawPath) {
    if (typeof rawPath !== "string") {
        return "";
    }
    return rawPath.trim().replace(PATH_SEPARATOR_PATTERN, "/").replace(TRIM_SLASH_PATTERN, "");
}

/**
 * Extracts the parent folder path for a normalized relative file path (or `""` for root files).
 * @param {unknown} relativePath Relative vault file path.
 * @returns {string}
 */
export function parentFolderPath(relativePath) {
    const normalized = normalizeVaultRelativePath(relativePath);
    const slashIndex = normalized.lastIndexOf("/");
    return slashIndex === -1 ? "" : normalized.slice(0, slashIndex);
}

/**
 * Populates the new-entity selector from active `STRAT-RULESET` entity rules and indexed `.nom` templates.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLSelectElement} selectElement Target select element.
 * @param {ActiveSchema | null | undefined} activeSchema Active compiled ruleset schema.
 * @param {Array<EntitySummary>} entities Indexed entity summaries.
 */
export function populateEntityCreateSelect(documentObject, selectElement, activeSchema, entities) {
    const previous = selectElement.value;
    const fragment = documentObject.createDocumentFragment();
    /** @type {Set<string>} */
    const validValues = new Set();

    const sortedEntityRules = sortEntityRulesForCreateMenu(activeSchema?.entityRules ?? []);
    for (const rule of sortedEntityRules) {
        const optionValue = `entity:${rule.directive}`;
        const option = documentObject.createElement("option");
        option.value = optionValue;
        option.textContent = `New ${formatDirectiveLabel(rule.directive).toLowerCase()}`;
        fragment.appendChild(option);
        validValues.add(optionValue);
    }

    for (const summary of entities ?? []) {
        if (summary.directive !== "template") {
            continue;
        }
        const optionValue = `template:${summary.id}`;
        const option = documentObject.createElement("option");
        option.value = optionValue;
        option.textContent = `Template: ${summary.titlePlain || summary.id}`;
        fragment.appendChild(option);
        validValues.add(optionValue);
    }

    selectElement.replaceChildren(fragment);
    if (previous && validValues.has(previous)) {
        selectElement.value = previous;
    }
}

/**
 * Reads the currently selected text from an input/textarea or the active DOM selection.
 * @param {Document | null | undefined} documentObject Active DOM document.
 * @param {StratomiconGlobalObject | null | undefined} globalObject Host window/global object.
 * @param {EventTarget | Node | null | undefined} [targetNode] Optional focused or clicked node.
 * @returns {string}
 */
export function readSelectedText(documentObject, globalObject, targetNode = null) {
    const candidate = /** @type {HTMLInputElement | HTMLTextAreaElement | null} */ (
        targetNode ?? documentObject?.activeElement ?? null
    );
    if (
        candidate &&
        (candidate.tagName === "INPUT" || candidate.tagName === "TEXTAREA") &&
        typeof candidate.value === "string" &&
        Number.isSafeInteger(candidate.selectionStart) &&
        Number.isSafeInteger(candidate.selectionEnd) &&
        candidate.selectionEnd > candidate.selectionStart
    ) {
        return candidate.value.slice(candidate.selectionStart, candidate.selectionEnd);
    }
    const selection =
        typeof documentObject?.getSelection === "function"
            ? documentObject.getSelection()
            : typeof documentObject?.defaultView?.getSelection === "function"
              ? documentObject.defaultView.getSelection()
              : typeof globalObject?.getSelection === "function"
                ? globalObject.getSelection()
                : typeof globalThis.getSelection === "function"
                  ? globalThis.getSelection()
                  : null;
    if (selection && !selection.isCollapsed) {
        return String(selection.toString());
    }
    return "";
}

/**
 * Rewrites `relativePath` from `oldFolderPath` to `newFolderPath`, enforcing `/` boundaries.
 * Returns `null` when `relativePath` does not equal or reside inside `oldFolderPath`.
 * @param {unknown} relativePath Candidate vault-relative file or folder path.
 * @param {unknown} oldFolderPath Previous normalized relative folder path.
 * @param {unknown} newFolderPath Updated normalized relative folder path.
 * @returns {string | null}
 */
export function rewriteFolderPrefix(relativePath, oldFolderPath, newFolderPath) {
    const normalizedPath = normalizeVaultRelativePath(relativePath);
    const normalizedOld = normalizeVaultRelativePath(oldFolderPath);
    const normalizedNew = normalizeVaultRelativePath(newFolderPath);
    if (
        normalizedPath.length === 0 ||
        normalizedOld.length === 0 ||
        normalizedNew.length === 0
    ) {
        return null;
    }
    if (normalizedPath === normalizedOld) {
        return normalizedNew;
    }
    const prefix = `${normalizedOld}/`;
    if (normalizedPath.startsWith(prefix)) {
        return `${normalizedNew}/${normalizedPath.slice(prefix.length)}`;
    }
    return null;
}

/**
 * Splits a base file name into its extension-free display stem and hidden extension suffix.
 * Matches `stratomicon-library::split_file_name_stem_extension`: dotfiles and trailing-dot names
 * keep their full text as `displayName` with an empty `extensionSuffix`.
 * @param {unknown} rawFileName Base file name (for example `report.pdf` or `Welcome.nom`).
 * @returns {{ displayName: string, extensionSuffix: string }}
 */
export function splitFileNameStemExtension(rawFileName) {
    const fileName = typeof rawFileName === "string" ? rawFileName : "";
    const dotIndex = fileName.lastIndexOf(".");
    if (dotIndex <= 0 || dotIndex + 1 >= fileName.length) {
        return {
            displayName: fileName,
            extensionSuffix: "",
        };
    }
    return {
        displayName: fileName.slice(0, dotIndex),
        extensionSuffix: fileName.slice(dotIndex),
    };
}

/**
 * Toggles full-height flex fill mode on the workspace scroll container for raw editors.
 * @param {Record<string, HTMLElement>} viewportElements Viewport DOM references.
 * @param {boolean} shouldFill Whether the active view should expand to the bottom window gap.
 */
export function syncWorkspaceScrollFill(viewportElements, shouldFill) {
    viewportElements.workspaceScroll?.classList?.toggle(
        "workspace-scroll-fill",
        Boolean(shouldFill)
    );
}

/**
 * Updates action label, mode dataset, and Raw `aria-pressed` / locked state on workspace mode controls.
 * Shows `"Edit"` while in Display mode and `"Display"` while in Edit mode.
 * @param {Record<string, any>} viewportElements Viewport DOM references.
 * @param {boolean} editMode Whether Edit mode is active (`false` for Display mode).
 * @param {boolean} rawMode Whether Raw `.nom` source mode is active.
 * @param {boolean} [rawLocked] Whether Raw mode cannot be deactivated because a `.nom` error persists.
 */
export function updateModeButtons(viewportElements, editMode, rawMode, rawLocked = false) {
    const isEdit = Boolean(editMode);
    const isRaw = Boolean(rawMode);
    const isLocked = Boolean(rawLocked);
    const toggleButton = viewportElements.modeToggleButton;
    toggleButton.textContent = isEdit ? "Display" : "Edit";
    toggleButton.dataset.mode = isEdit ? "edit" : "display";
    toggleButton.setAttribute(
        "aria-label",
        isEdit ? "Switch to Display mode" : "Switch to Edit mode"
    );
    toggleButton.title = isEdit ? "Switch to Display mode" : "Switch to Edit mode";
    const rawButton = viewportElements.modeRawButton;
    rawButton.setAttribute("aria-pressed", String(isRaw));
    rawButton.disabled = isLocked;
    rawButton.setAttribute("aria-disabled", String(isLocked));
    rawButton.classList?.toggle("mode-raw-locked", isLocked);
    rawButton.title = isLocked
        ? "Raw mode is locked while .nom syntax errors exist"
        : "Toggle raw .nom source";
}

/**
 * Validates an extension-free file name stem for sidepanel inline renaming.
 * @param {unknown} rawStem Candidate file name stem entered by the user.
 * @returns {{ message: string | null, trimmed: string, valid: boolean }}
 */
export function validateVaultFileNameStem(rawStem) {
    return validateVaultPathSegment(
        rawStem,
        "File name",
        "File name contains invalid filename characters."
    );
}

/**
 * Validates a single vault folder name for sidepanel inline renaming.
 * @param {unknown} rawName Candidate folder name entered by the user.
 * @returns {{ message: string | null, trimmed: string, valid: boolean }}
 */
export function validateVaultFolderName(rawName) {
    return validateVaultPathSegment(
        rawName,
        "Folder name",
        "Folder name contains invalid folder characters."
    );
}

/**
 * Orders entity rules cleanly for creation selectors (`document` first, `template` second, then ASCII order).
 * @param {Array<EntityRule>} entityRules Active compiled entity rules.
 * @returns {Array<EntityRule>}
 */
function sortEntityRulesForCreateMenu(entityRules) {
    return [...entityRules].sort((left, right) => {
        const leftWeight = left.directive === "document" ? 0 : left.directive === "template" ? 1 : 2;
        const rightWeight =
            right.directive === "document" ? 0 : right.directive === "template" ? 1 : 2;
        if (leftWeight !== rightWeight) {
            return leftWeight - rightWeight;
        }
        return left.directive.localeCompare(right.directive);
    });
}

/**
 * Validates one vault file stem or folder name segment against cross-platform filesystem constraints.
 * @param {unknown} rawSegment Candidate user-entered segment text.
 * @param {string} label Human-readable subject prefix (`"File name"` or `"Folder name"`).
 * @param {string} invalidCharactersMessage Error notice used when forbidden characters are present.
 * @returns {{ message: string | null, trimmed: string, valid: boolean }}
 */
function validateVaultPathSegment(rawSegment, label, invalidCharactersMessage) {
    const trimmed = typeof rawSegment === "string" ? rawSegment.trim() : "";
    if (trimmed.length === 0) {
        return { message: `${label} must not be empty.`, trimmed, valid: false };
    }
    if (trimmed === "." || trimmed === ".." || trimmed.startsWith(".")) {
        return { message: `${label} must not start with a dot.`, trimmed, valid: false };
    }
    if (trimmed.endsWith(".")) {
        return { message: `${label} must not end with a dot.`, trimmed, valid: false };
    }
    if (hasInvalidPathSegmentCharacter(trimmed)) {
        return { message: invalidCharactersMessage, trimmed, valid: false };
    }
    if (isWindowsReservedDeviceName(trimmed)) {
        return { message: `${label} uses a reserved system name.`, trimmed, valid: false };
    }
    if (computeUtf8ByteLength(trimmed) > MAX_VAULT_FILE_STEM_BYTES) {
        return { message: `${label} is too long.`, trimmed, valid: false };
    }
    return { message: null, trimmed, valid: true };
}
