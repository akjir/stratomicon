// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure Layer 1 `.nom` draft AST structural validation and cross-platform filename-as-title helpers.
 */

import { validateNomBareToken, validateNomStringControl } from "./block_ui_helpers.js";
import { isValidBlockId, isValidDirectiveName } from "./nom_ast_helpers.js";
import {
    hasInvalidPathSegmentCharacter,
    isWindowsReservedDeviceName,
} from "./workspace_helpers.js";

const BACKSLASH_PATTERN = /\\/g;
const MAX_ENTITY_FILENAME_TITLE_BYTES = 200;
const TRIM_EDGE_SLASHES_PATTERN = /^\/+|\/+$/g;

/**
 * Builds a renamed relative `.nom` path from `currentRelativePath` and `nextTitle`,
 * preserving the entity's parent folder prefix.
 * @param {string} currentRelativePath Current normalized relative `.nom` path.
 * @param {string} nextTitle Validated or raw target filename stem.
 * @returns {string}
 */
export function buildRenamedRelativePath(currentRelativePath, nextTitle) {
    const trimmedTitle = typeof nextTitle === "string" ? nextTitle.trim() : "";
    const normalizedPath =
        typeof currentRelativePath === "string"
            ? currentRelativePath
                  .replace(BACKSLASH_PATTERN, "/")
                  .replace(TRIM_EDGE_SLASHES_PATTERN, "")
            : "";
    const lastSlash = normalizedPath.lastIndexOf("/");
    const fileName = `${trimmedTitle}.nom`;
    if (lastSlash === -1) {
        return fileName;
    }
    const parentFolder = normalizedPath.slice(0, lastSlash);
    return parentFolder.length > 0 ? `${parentFolder}/${fileName}` : fileName;
}

/**
 * Extracts the display title (filename stem without `.nom`) from a relative vault path.
 * @param {string} relativePath Relative `.nom` path inside the vault.
 * @returns {string}
 */
export function extractTitleFromRelativePath(relativePath) {
    if (typeof relativePath !== "string" || relativePath.length === 0) {
        return "";
    }
    const normalized = relativePath
        .replace(BACKSLASH_PATTERN, "/")
        .replace(TRIM_EDGE_SLASHES_PATTERN, "");
    const lastSlash = normalized.lastIndexOf("/");
    const baseName = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
    if (baseName.toLowerCase().endsWith(".nom")) {
        return baseName.slice(0, -4);
    }
    return baseName;
}

/**
 * Validates a structured draft `NomFile` against Layer 1 structural constraints before persistence.
 * @param {NomFile} file Candidate `.nom` file AST.
 * @returns {{ errors: Array<{ blockId: string | null, field: string, message: string }>, valid: boolean }}
 */
export function validateDraftNomFile(file) {
    /** @type {Array<{ blockId: string | null, field: string, message: string }>} */
    const errors = [];
    if (typeof file !== "object" || file === null || typeof file.entity !== "object" || file.entity === null) {
        return {
            errors: [{ blockId: null, field: "entity", message: "Entity payload is missing." }],
            valid: false,
        };
    }

    if (!isValidDirectiveName(file.entity.directive)) {
        errors.push({
            blockId: null,
            field: "directive",
            message: "Entity directive must be a valid lowercase identifier.",
        });
    }

    validateFieldList(file.entity.fields ?? [], null, errors);

    const seenTopIds = new Set();
    for (const block of file.entity.blocks ?? []) {
        validateBlockNode(block, seenTopIds, errors);
    }

    return {
        errors,
        valid: errors.length === 0,
    };
}

/**
 * Validates an entity's filename-stem title against cross-platform `.nom` filename rules.
 * @param {unknown} rawTitle Candidate `.nom` filename title.
 * @returns {{ message: string | null, trimmed: string, valid: boolean }}
 */
export function validateEntityFilenameTitle(rawTitle) {
    if (typeof rawTitle !== "string") {
        return {
            message: "File name must not be empty.",
            trimmed: "",
            valid: false,
        };
    }
    const trimmed = rawTitle.trim();
    if (trimmed.length === 0) {
        return {
            message: "File name must not be empty.",
            trimmed: "",
            valid: false,
        };
    }
    if (trimmed.length > MAX_ENTITY_FILENAME_TITLE_BYTES) {
        return {
            message: "File name is too long.",
            trimmed,
            valid: false,
        };
    }
    if (trimmed.startsWith(".")) {
        return {
            message: "File name must not start with a dot.",
            trimmed,
            valid: false,
        };
    }
    if (trimmed.endsWith(".")) {
        return {
            message: "File name must not end with a dot.",
            trimmed,
            valid: false,
        };
    }
    if (hasInvalidPathSegmentCharacter(trimmed)) {
        return {
            message: "File name contains invalid filename characters.",
            trimmed,
            valid: false,
        };
    }
    if (isWindowsReservedDeviceName(trimmed)) {
        return {
            message: "File name uses a reserved system name.",
            trimmed,
            valid: false,
        };
    }
    if (computeUtf8ByteLength(trimmed) > MAX_ENTITY_FILENAME_TITLE_BYTES) {
        return {
            message: "File name is too long.",
            trimmed,
            valid: false,
        };
    }
    return {
        message: null,
        trimmed,
        valid: true,
    };
}

/**
 * Computes UTF-8 byte length of `text` in a single allocation-free linear scan.
 * @param {string} text Candidate string.
 * @returns {number}
 */
function computeUtf8ByteLength(text) {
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
 * Validates one `NomBlock` node and its direct children for Layer 1 well-formedness.
 * @param {NomBlock} block Block AST node.
 * @param {Set<string>} seenSiblingIds Sibling block ID set for duplicate checks.
 * @param {Array<{ blockId: string | null, field: string, message: string }>} errors Output error list.
 */
function validateBlockNode(block, seenSiblingIds, errors) {
    const blockId = String(block?.id ?? "");
    if (!isValidBlockId(blockId)) {
        errors.push({
            blockId: blockId || null,
            field: "id",
            message: `Block ID "${blockId}" is not a valid NOM Base block identifier.`,
        });
    } else if (seenSiblingIds.has(blockId)) {
        errors.push({
            blockId,
            field: "id",
            message: `Duplicate sibling block ID "${blockId}".`,
        });
    } else {
        seenSiblingIds.add(blockId);
    }

    if (!isValidDirectiveName(block?.directive)) {
        errors.push({
            blockId: blockId || null,
            field: "directive",
            message: `Block "${blockId}" directive must be a lowercase identifier.`,
        });
    }

    const childSiblingIds = new Set();
    for (const member of block?.children ?? []) {
        if (member?.kind === "field") {
            validateSingleField(member, blockId || null, errors);
        } else if (member?.kind === "sub_block") {
            validateBlockNode(member, childSiblingIds, errors);
        }
    }
}

/**
 * Validates an array of direct `NomField` statements.
 * @param {Array<NomField>} fields Direct field statements.
 * @param {string | null} blockId Enclosing block ID or `null` for root entity fields.
 * @param {Array<{ blockId: string | null, field: string, message: string }>} errors Output error list.
 */
function validateFieldList(fields, blockId, errors) {
    for (const field of fields) {
        validateSingleField(field, blockId, errors);
    }
}

/**
 * Validates a single Layer 1 `NomField` statement (identifier name, non-empty arguments,
 * and `NOM Base 1.0.0` lexical validity for both `quoted` and `bare` tokens).
 * @param {NomField} field Direct field statement.
 * @param {string | null} blockId Enclosing block ID or `null` for root entity fields.
 * @param {Array<{ blockId: string | null, field: string, message: string }>} errors Output error list.
 */
function validateSingleField(field, blockId, errors) {
    const fieldName = String(field?.name ?? "");
    if (!isValidDirectiveName(fieldName)) {
        errors.push({
            blockId,
            field: fieldName || "field",
            message: `Field name "${fieldName}" must be a lowercase identifier.`,
        });
    }
    if (!Array.isArray(field?.arguments) || field.arguments.length === 0) {
        errors.push({
            blockId,
            field: fieldName || "field",
            message: `Field "${fieldName}" must include at least one argument.`,
        });
        return;
    }
    for (const token of field.arguments) {
        if (token?.kind === "quoted") {
            const validation = validateNomStringControl(token.value);
            if (!validation.ok) {
                errors.push({
                    blockId,
                    field: fieldName || "field",
                    message: `Field "${fieldName}": ${validation.message}`,
                });
            }
            continue;
        }
        if (token?.kind === "bare") {
            const validation = validateNomBareToken(token.value);
            if (!validation.ok) {
                errors.push({
                    blockId,
                    field: fieldName || "field",
                    message: `Field "${fieldName}": ${validation.message}`,
                });
            }
            continue;
        }
        errors.push({
            blockId,
            field: fieldName || "field",
            message: `Field "${fieldName}" contains an invalid argument token.`,
        });
    }
}
