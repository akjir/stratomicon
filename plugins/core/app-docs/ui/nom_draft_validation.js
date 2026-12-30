// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure Layer 1 `.nom` draft AST structural validation and cross-platform filename-as-title helpers.
 */

import { validateNomBareToken, validateNomStringControl } from "./block_ui_helpers.js";
import {
    allocateBase62BlockId,
    cloneNomAst,
    collectUsedBlockIds,
    isValidBlockId,
    isValidDirectiveName,
} from "./nom_ast_helpers.js";
import {
    hasInvalidPathSegmentCharacter,
    isWindowsReservedDeviceName,
} from "./workspace_helpers.js";

const BACKSLASH_PATTERN = /\\/g;
const FORBIDDEN_ATTRIBUTE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_ENTITY_FILENAME_TITLE_BYTES = 200;
const MAX_HEADER_ATTRIBUTES = 16;
const MAX_HEADER_ATTR_KEY_BYTES = 64;
const MAX_HEADER_ATTR_VALUE_BYTES = 64;
const MAX_NOM_BLOCK_NESTING_DEPTH = 16;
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
 * Validates that `children` is an array of structurally well-formed `NomBlock` child members
 * (`field` or nested `sub_block`) within a bounded recursion depth.
 * @param {unknown} children Candidate block children list.
 * @param {number} [depth] Current nesting depth.
 * @returns {boolean}
 */
export function isValidNomBlockChildren(children, depth = 0) {
    if (!Array.isArray(children) || depth > MAX_NOM_BLOCK_NESTING_DEPTH) {
        return false;
    }
    for (const member of children) {
        if (!member || typeof member !== "object") {
            return false;
        }
        if (member.kind === "field") {
            if (!isValidNomFieldShape(member)) {
                return false;
            }
            continue;
        }
        if (member.kind === "sub_block") {
            if (
                typeof member.id !== "string" ||
                typeof member.directive !== "string" ||
                (member.attributes !== undefined && !isEmptyHeaderAttributes(member.attributes)) ||
                !isValidNomBlockChildren(member.children, depth + 1)
            ) {
                return false;
            }
            continue;
        }
        return false;
    }
    return true;
}

/**
 * Validates and clones an untrusted `NomFile` payload received from an entity view callback against
 * `expectedFile`, rejecting malformed AST structures and forged entity IDs or directives while
 * pinning canonical `nomVersion`, `entity.id`, and `entity.directive`.
 * @param {NomFile} expectedFile Trusted host entity file currently open in the pane.
 * @param {unknown} updatedFile Untrusted incoming file payload.
 * @returns {NomFile | null}
 */
export function sanitizeIncomingEntityFile(expectedFile, updatedFile) {
    if (
        !expectedFile ||
        typeof expectedFile !== "object" ||
        !expectedFile.entity ||
        typeof expectedFile.entity !== "object" ||
        !updatedFile ||
        typeof updatedFile !== "object"
    ) {
        return null;
    }
    const candidate = /** @type {Record<string, any>} */ (updatedFile);
    const candidateEntity = candidate.entity;
    if (
        !candidateEntity ||
        typeof candidateEntity !== "object" ||
        !Array.isArray(candidateEntity.blocks) ||
        !Array.isArray(candidateEntity.fields)
    ) {
        return null;
    }
    if (
        typeof candidateEntity.id === "string" &&
        candidateEntity.id.length > 0 &&
        candidateEntity.id !== expectedFile.entity.id
    ) {
        return null;
    }
    if (
        typeof candidateEntity.directive === "string" &&
        candidateEntity.directive.length > 0 &&
        candidateEntity.directive !== expectedFile.entity.directive
    ) {
        return null;
    }
    if (
        candidateEntity.attributes !== undefined &&
        !isValidHeaderAttributesShape(candidateEntity.attributes)
    ) {
        return null;
    }
    for (const field of candidateEntity.fields) {
        if (!isValidNomFieldShape(field)) {
            return null;
        }
    }
    for (const block of candidateEntity.blocks) {
        if (
            !block ||
            typeof block !== "object" ||
            typeof block.id !== "string" ||
            typeof block.directive !== "string" ||
            (block.attributes !== undefined && !isValidHeaderAttributesShape(block.attributes)) ||
            !isValidNomBlockChildren(block.children)
        ) {
            return null;
        }
    }
    const sanitizedDeleted = Array.isArray(candidate.deleted)
        ? cloneNomAst(candidate.deleted)
        : cloneNomAst(expectedFile.deleted ?? []);
    const sanitizedBlocks = /** @type {Array<NomBlock>} */ (cloneNomAst(candidateEntity.blocks));
    cleanBlockTreeHeaderAttributes(sanitizedBlocks);
    const sanitizedEntity = {
        ...cloneNomAst(expectedFile.entity),
        blocks: sanitizedBlocks,
        directive: expectedFile.entity.directive,
        fields: cloneNomAst(candidateEntity.fields),
        id: expectedFile.entity.id,
    };
    if (candidateEntity.attributes !== undefined) {
        const sanitizedAttributes = sanitizeHeaderAttributesObject(candidateEntity.attributes);
        if (sanitizedAttributes !== null) {
            sanitizedEntity.attributes = sanitizedAttributes;
        } else {
            delete sanitizedEntity.attributes;
        }
    } else {
        delete sanitizedEntity.attributes;
    }
    return /** @type {NomFile} */ ({
        deleted: sanitizedDeleted,
        entity: sanitizedEntity,
        nomVersion: expectedFile.nomVersion,
    });
}

/**
 * Reconciles a restored `.nom` snapshot (`candidateFile`) against active `NOM-SYNC-008` `deleted`
 * tombstones on `currentOnDiskFile`, retaining all active tombstone records and allocating fresh
 * Base62 IDs for any restored Top-Level Block colliding with an active tombstone.
 * @param {NomFile} candidateFile Pre-mutation or origin snapshot to restore.
 * @param {NomFile | null | undefined} currentOnDiskFile Latest persisted on-disk `.nom` file AST.
 * @returns {NomFile}
 */
export function sanitizeRestoredFileAgainstTombstones(candidateFile, currentOnDiskFile) {
    const restored = cloneNomAst(candidateFile);
    if (!restored || typeof restored !== "object") {
        return restored;
    }
    /** @type {Map<string, DeletedBlockRecord>} */
    const tombstonesById = new Map();
    const recordTombstones = (records) => {
        if (!Array.isArray(records)) {
            return;
        }
        for (const record of records) {
            if (typeof record?.blockId !== "string" || record.blockId.length === 0) {
                continue;
            }
            const clonedRecord = cloneNomAst(record);
            const existing = tombstonesById.get(record.blockId);
            if (
                !existing ||
                (typeof clonedRecord.deletedAt === "string" &&
                    (typeof existing.deletedAt !== "string" ||
                        clonedRecord.deletedAt >= existing.deletedAt))
            ) {
                tombstonesById.set(record.blockId, clonedRecord);
            }
        }
    };
    recordTombstones(restored.deleted);
    recordTombstones(currentOnDiskFile?.deleted);
    restored.deleted = Array.from(tombstonesById.values());

    if (
        tombstonesById.size === 0 ||
        !restored.entity ||
        !Array.isArray(restored.entity.blocks)
    ) {
        return restored;
    }
    const reservedIds = collectUsedBlockIds(restored);
    for (const usedId of collectUsedBlockIds(currentOnDiskFile)) {
        reservedIds.add(usedId);
    }
    for (const tombstoneId of tombstonesById.keys()) {
        reservedIds.add(tombstoneId);
    }
    for (const block of restored.entity.blocks) {
        if (typeof block?.id === "string" && tombstonesById.has(block.id)) {
            const freshId = allocateBase62BlockId(restored, reservedIds);
            reservedIds.add(freshId);
            block.id = freshId;
            block.modified = null;
        }
    }
    return restored;
}

/**
 * Strips empty Top-Level Block `attributes` maps and removes any `attributes` property from
 * Nested Sub-Blocks so sanitized drafts match `NOM Base 1.0.0` wire DTO contracts cleanly.
 * @param {Array<NomBlock>} blocks Cloned Top-Level Block array.
 */
function cleanBlockTreeHeaderAttributes(blocks) {
    for (const block of blocks) {
        if (block.attributes !== undefined) {
            const cleaned = sanitizeHeaderAttributesObject(block.attributes);
            if (cleaned !== null) {
                block.attributes = cleaned;
            } else {
                delete block.attributes;
            }
        }
        cleanNestedSubBlockAttributes(block.children, 0);
    }
}

/**
 * Recursively deletes any `attributes` property on Nested Sub-Blocks within bounded depth.
 * @param {Array<NomBlockMember>} members Cloned block child members.
 * @param {number} depth Current nesting depth.
 */
function cleanNestedSubBlockAttributes(members, depth) {
    if (!Array.isArray(members) || depth > MAX_NOM_BLOCK_NESTING_DEPTH) {
        return;
    }
    for (const member of members) {
        if (member?.kind === "sub_block") {
            delete /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (member))
                .attributes;
            cleanNestedSubBlockAttributes(member.children, depth + 1);
        }
    }
}

/**
 * Returns true when `value` represents absent or empty header attributes (required on Nested Sub-Blocks).
 * @param {unknown} value Candidate nested block attributes value.
 * @returns {boolean}
 */
function isEmptyHeaderAttributes(value) {
    if (value === undefined || value === null) {
        return true;
    }
    if (typeof value !== "object" || Array.isArray(value)) {
        return false;
    }
    return Object.keys(value).length === 0;
}

/**
 * Returns true when `key` satisfies `NOM-LEX-003` `<attr-key>` syntax (`<lower-seg>` or
 * `<lower-seg>::<lower-seg>`, `1..=64` ASCII bytes).
 * @param {string} key Candidate header attribute key.
 * @returns {boolean}
 */
function isValidHeaderAttrKey(key) {
    if (key.length === 0 || key.length > MAX_HEADER_ATTR_KEY_BYTES) {
        return false;
    }
    const separatorIndex = key.indexOf("::");
    if (separatorIndex === -1) {
        return isValidLowerSegment(key);
    }
    return (
        isValidLowerSegment(key.slice(0, separatorIndex)) &&
        isValidLowerSegment(key.slice(separatorIndex + 2))
    );
}

/**
 * Returns true when `value` satisfies `NOM-LEX-003` `<attr-value>` syntax (`[0-9A-Za-z._-]{1,64}`).
 * @param {string} value Candidate header attribute value.
 * @returns {boolean}
 */
function isValidHeaderAttrValue(value) {
    if (value.length === 0 || value.length > MAX_HEADER_ATTR_VALUE_BYTES) {
        return false;
    }
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        const isAllowed =
            (code >= 0x30 && code <= 0x39) ||
            (code >= 0x41 && code <= 0x5a) ||
            (code >= 0x61 && code <= 0x7a) ||
            code === 0x2e ||
            code === 0x5f ||
            code === 0x2d;
        if (!isAllowed) {
            return false;
        }
    }
    return true;
}

/**
 * Returns true when `segment` matches `[a-z][a-z0-9_-]*` in pure ASCII.
 * @param {string} segment Candidate identifier segment.
 * @returns {boolean}
 */
function isValidLowerSegment(segment) {
    if (segment.length === 0) {
        return false;
    }
    const first = segment.charCodeAt(0);
    if (first < 0x61 || first > 0x7a) {
        return false;
    }
    for (let index = 1; index < segment.length; index += 1) {
        const code = segment.charCodeAt(index);
        const isAllowed =
            (code >= 0x61 && code <= 0x7a) ||
            (code >= 0x30 && code <= 0x39) ||
            code === 0x5f ||
            code === 0x2d;
        if (!isAllowed) {
            return false;
        }
    }
    return true;
}

/**
 * Validates that `value` is a bounded plain object mapping safe attribute keys to strings.
 * @param {unknown} value Candidate header attributes map.
 * @returns {boolean}
 */
function isValidHeaderAttributesShape(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }
    const entries = Object.entries(value);
    if (entries.length > MAX_HEADER_ATTRIBUTES) {
        return false;
    }
    for (const [key, entryValue] of entries) {
        if (
            key.length === 0 ||
            FORBIDDEN_ATTRIBUTE_KEYS.has(key) ||
            typeof entryValue !== "string"
        ) {
            return false;
        }
    }
    return true;
}

/**
 * Copies validated header attributes into a clean plain object, returning `null` when empty.
 * @param {Record<string, string>} attributes Validated attributes map.
 * @returns {Record<string, string> | null}
 */
function sanitizeHeaderAttributesObject(attributes) {
    const entries = Object.entries(attributes);
    if (entries.length === 0) {
        return null;
    }
    /** @type {Record<string, string>} */
    const clean = {};
    let count = 0;
    for (const [key, value] of entries) {
        if (!FORBIDDEN_ATTRIBUTE_KEYS.has(key)) {
            Object.defineProperty(clean, key, {
                configurable: true,
                enumerable: true,
                value,
                writable: true,
            });
            count += 1;
        }
    }
    return count > 0 ? clean : null;
}

/**
 * Validates `NOM Base 1.0.0` header `attributes` on an Entity, Top-Level Block, or Nested Sub-Block.
 * @param {unknown} attributes Candidate header attributes map.
 * @param {boolean} allowed True for Entity and Top-Level Blocks, false for Nested Sub-Blocks.
 * @param {string | null} blockId Owning block ID or `null` for the root entity.
 * @param {Array<{ blockId: string | null, field: string, message: string }>} errors Output error list.
 */
function validateHeaderAttributes(attributes, allowed, blockId, errors) {
    if (attributes === undefined) {
        return;
    }
    if (!allowed) {
        if (!isEmptyHeaderAttributes(attributes)) {
            errors.push({
                blockId,
                field: "attributes",
                message: "Nested sub-blocks must not define header attributes.",
            });
        }
        return;
    }
    if (attributes === null || typeof attributes !== "object" || Array.isArray(attributes)) {
        errors.push({
            blockId,
            field: "attributes",
            message: "Header attributes must be a plain key-value object.",
        });
        return;
    }
    const entries = Object.entries(attributes);
    if (entries.length > MAX_HEADER_ATTRIBUTES) {
        errors.push({
            blockId,
            field: "attributes",
            message: `Header attributes must not exceed ${MAX_HEADER_ATTRIBUTES} entries.`,
        });
        return;
    }
    for (const [key, value] of entries) {
        if (FORBIDDEN_ATTRIBUTE_KEYS.has(key) || !isValidHeaderAttrKey(key)) {
            errors.push({
                blockId,
                field: "attributes",
                message: `Header attribute key "${key}" is not a valid NOM attribute key.`,
            });
        }
        if (typeof value !== "string" || !isValidHeaderAttrValue(value)) {
            errors.push({
                blockId,
                field: "attributes",
                message: `Header attribute "${key}" must have a valid NOM attribute value.`,
            });
        }
    }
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
            message: "Entity directive must be a valid NOM identifier.",
        });
    }

    validateHeaderAttributes(file.entity.attributes, true, null, errors);
    validateFieldList(file.entity.fields ?? [], null, errors);

    const seenTopIds = new Set();
    for (const block of file.entity.blocks ?? []) {
        validateBlockNode(block, seenTopIds, errors, true);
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
 * Returns true when `field` matches the structural shape of a `NomField` AST node.
 * @param {unknown} field Candidate field node.
 * @returns {boolean}
 */
function isValidNomFieldShape(field) {
    if (!field || typeof field !== "object") {
        return false;
    }
    const record = /** @type {Record<string, any>} */ (field);
    if (typeof record.name !== "string" || !Array.isArray(record.arguments)) {
        return false;
    }
    for (const token of record.arguments) {
        if (
            !token ||
            typeof token !== "object" ||
            (token.kind !== "quoted" && token.kind !== "bare") ||
            typeof token.value !== "string"
        ) {
            return false;
        }
    }
    return true;
}

/**
 * Validates one `NomBlock` node and its direct children for Layer 1 well-formedness.
 * @param {NomBlock} block Block AST node.
 * @param {Set<string>} seenSiblingIds Sibling block ID set for duplicate checks.
 * @param {Array<{ blockId: string | null, field: string, message: string }>} errors Output error list.
 * @param {boolean} [isTopLevel] True for Top-Level Blocks, false for Nested Sub-Blocks.
 */
function validateBlockNode(block, seenSiblingIds, errors, isTopLevel = true) {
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
            message: `Block "${blockId}" directive must be a valid NOM identifier.`,
        });
    }

    validateHeaderAttributes(block?.attributes, isTopLevel, blockId || null, errors);

    const childSiblingIds = new Set();
    for (const member of block?.children ?? []) {
        if (member?.kind === "field") {
            validateSingleField(member, blockId || null, errors);
        } else if (member?.kind === "sub_block") {
            validateBlockNode(member, childSiblingIds, errors, false);
        } else {
            errors.push({
                blockId: blockId || null,
                field: "children",
                message: `Block "${blockId}" contains an invalid child member.`,
            });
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
            message: `Field name "${fieldName}" must be a valid NOM identifier.`,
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
