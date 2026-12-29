// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure `STRAT-DOC-008` template AST engine: client-side entity instantiation, per-template
 * `default_folder` / `title_pattern` resolution, prompt extraction across entity blocks,
 * non-destructive template application onto existing entities, and entity-to-template conversion.
 */

import {
    cloneHeaderAttributes,
    computeFixedBlockPolicy,
    mergeEntityHeaderAttributes,
    stripFixedAttributeFromBlock,
} from "./fixed_blocks_model.js";
import {
    cloneNomAst,
    collectUsedBlockIds,
    getDirectField,
    getDirectFieldString,
    getEntityTags,
    isValidDirectiveName,
    setDirectField,
    setEntityTags,
} from "./nom_ast_queries.js";
import {
    allocateBase62BlockId,
    findBlockRule,
    findEntityRule,
    scaffoldEntityRequest,
    scaffoldFieldsFromRules,
} from "./nom_schema_scaffold.js";
import {
    MAX_EXPANDED_STRING_BYTES,
    MAX_NESTED_BLOCK_DEPTH,
    MAX_TAG_COUNT,
    MAX_TAG_SCALARS,
    MAX_TEMPLATE_PROMPTS,
    TEMPLATE_METADATA_FIELDS,
    TEMPLATE_PLACEHOLDER_CHIPS,
    computeUtf8ByteLength,
    countUnicodeScalars,
    expandTemplateString,
    extractParentFolder,
    extractStemFromRelativePath,
    sanitizeExpandedSingleLine,
    sanitizeExpandedString,
    scanPromptsInString,
    validateExpandedFolderPath,
    validateTemplateDefaultFolder,
    validateTemplateTitlePattern,
} from "./template_placeholders.js";

const MAX_TEMPLATE_BLOCKS = 512;

export {
    TEMPLATE_METADATA_FIELDS,
    TEMPLATE_PLACEHOLDER_CHIPS,
    expandTemplateString,
    validateTemplateDefaultFolder,
    validateTemplateTitlePattern,
};

/**
 * @typedef {import("./template_placeholders.js").TemplateExpansionContext} TemplateExpansionContext
 * @typedef {import("./template_placeholders.js").TemplatePromptVariable} TemplatePromptVariable
 */

/**
 * Applies a compatible `templateDetail` onto an existing `.nom` entity (`append`, `prepend`, or
 * `replace`), allocating fresh Base62 block and sub-block IDs disjoint from live blocks and active
 * tombstones, optionally expanding placeholders (skipping `code` blocks), optionally merging
 * starter tags, and preserving identity, aliases, and unrecognized fields (`STRAT-DOC-008`,
 * `NOM-SYNC-008`, `NOM-EXT-001`).
 * @param {EntityDetail} targetDetail Loaded existing target entity detail.
 * @param {EntityDetail} templateDetail Loaded source template entity detail.
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @param {{
 *   expandPlaceholders?: boolean,
 *   mergeTags?: boolean,
 *   mode?: "append" | "prepend" | "replace",
 *   now?: Date,
 *   promptValues?: Map<string, string> | Record<string, string> | null,
 *   targetRelativePath?: string | null,
 * }} [options] Application options.
 * @returns {{
 *   addedBlockCount: number,
 *   cursorBlockId: string | null,
 *   file: NomFile,
 *   firstEditableBlockId: string | null,
 *   firstInsertedBlockId: string | null,
 * }}
 */
export function applyTemplateToEntityFile(targetDetail, templateDetail, schema, options = {}) {
    const templateEntity = templateDetail?.file?.entity ?? null;
    const targetEntity = targetDetail?.file?.entity ?? null;
    if (templateEntity === null || targetEntity === null) {
        throw new Error("Both target entity and template entity are required.");
    }
    const targetDirective = resolveTemplateTargetDirective(templateEntity);
    if (targetEntity.directive !== targetDirective) {
        throw new Error(
            `Template targets "${targetDirective}" and is not compatible with "${targetEntity.directive}".`
        );
    }

    const mode =
        options.mode === "prepend" || options.mode === "replace" ? options.mode : "append";
    const targetPolicy = computeFixedBlockPolicy(targetEntity);
    if (targetPolicy.entityFixedAll) {
        throw new Error(
            "Document structure is locked (fixed=all). Switch to Raw .nom mode to change layout."
        );
    }
    const existingCount = Array.isArray(targetEntity.blocks) ? targetEntity.blocks.length : 0;
    if (mode === "replace" && targetPolicy.hasAnyFixedBlock) {
        throw new Error("Cannot replace blocks while the document contains fixed blocks.");
    }
    if (existingCount > 0 && mode !== "replace" && !targetPolicy.hasAllowedGap) {
        throw new Error("No editable insertion position is available due to fixed block constraints.");
    }

    const mergeTags = options.mergeTags !== false;
    const expandPlaceholders = options.expandPlaceholders !== false;
    const effectiveRelativePath =
        typeof options.targetRelativePath === "string" && options.targetRelativePath.length > 0
            ? options.targetRelativePath
            : (targetDetail.relativePath ?? null);
    const nextFile = cloneNomAst(targetDetail.file);
    const usedIds = collectUsedBlockIds(nextFile);
    const expansionContext = buildExpansionContext(
        templateDetail,
        targetDetail.title ||
            extractStemFromRelativePath(effectiveRelativePath) ||
            targetEntity.id,
        effectiveRelativePath,
        options
    );

    const { blocks: clonedBlocks, cursorBlockId } = cloneAndExpandTemplateBlocks(
        templateEntity.blocks ?? [],
        usedIds,
        expansionContext,
        expandPlaceholders
    );

    const existingBlocks = Array.isArray(nextFile.entity.blocks) ? nextFile.entity.blocks : [];
    const targetRule = findEntityRule(schema, targetEntity.directive);
    const maxBlocks =
        Number.isSafeInteger(targetRule?.maxBlocks) &&
        /** @type {number} */ (targetRule.maxBlocks) > 0
            ? /** @type {number} */ (targetRule.maxBlocks)
            : MAX_TEMPLATE_BLOCKS;

    const isFullAdopt = existingBlocks.length === 0 || mode === "replace";
    /** @type {Array<NomBlock>} */
    let combinedBlocks;
    if (mode === "replace") {
        combinedBlocks = clonedBlocks;
    } else if (existingBlocks.length === 0) {
        combinedBlocks = clonedBlocks;
    } else {
        for (const clonedBlock of clonedBlocks) {
            stripFixedAttributeFromBlock(clonedBlock, { edgeOnly: true });
        }
        const insertGap =
            mode === "prepend" ? targetPolicy.minAllowedGap : targetPolicy.maxAllowedGap;
        combinedBlocks = [
            ...existingBlocks.slice(0, insertGap),
            ...clonedBlocks,
            ...existingBlocks.slice(insertGap),
        ];
    }
    if (combinedBlocks.length > maxBlocks) {
        throw new Error(
            `Applying this template would exceed the ${maxBlocks}-block limit (${combinedBlocks.length} blocks).`
        );
    }
    nextFile.entity.blocks = combinedBlocks;
    mergeEntityHeaderAttributes(nextFile.entity, templateEntity.attributes, {
        excludeFixed: !isFullAdopt,
    });

    if (mergeTags) {
        const rawTemplateTags = getEntityTags(templateEntity.fields);
        const incomingTags = expandPlaceholders
            ? expandTemplateTags(rawTemplateTags, expansionContext)
            : sanitizeRawTemplateTags(rawTemplateTags);
        if (incomingTags.length > 0) {
            const existingTags = getEntityTags(nextFile.entity.fields);
            const mergedTags = mergeOrderedTags(existingTags, incomingTags);
            setEntityTags(nextFile.entity, mergedTags);
        }
    }

    const hasProvenance = getDirectField(nextFile.entity.fields, "template") !== null;
    if (!hasProvenance && entitySupportsTemplateProvenance(targetDirective, targetRule)) {
        setDirectField(nextFile.entity.fields, "template", [
            { kind: "bare", value: templateEntity.id },
        ]);
    }

    return {
        addedBlockCount: clonedBlocks.length,
        cursorBlockId,
        file: nextFile,
        firstEditableBlockId: findFirstEditableBlockId(clonedBlocks, targetEntity.directive, schema),
        firstInsertedBlockId: clonedBlocks[0]?.id ?? null,
    };
}

/**
 * Converts an existing `.nom` entity into a `CreateEntityRequest` for a reusable `template` entity.
 * Strips document-only fields (`doc_spec`, `template`, `aliases`), sets `template_spec` and
 * `target_entity`, copies tags, and clones blocks (and nested sub-blocks) with fresh Base62 IDs
 * (optionally clearing prose bodies, property values, and checked list task states).
 * @param {EntityDetail} sourceDetail Existing entity detail to convert.
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @param {{
 *   clearContent?: boolean,
 *   defaultFolder?: string,
 *   description?: string,
 *   relativePath: string,
 *   title: string,
 *   titlePattern?: string,
 * }} options Conversion options.
 * @returns {CreateEntityRequest}
 */
export function buildTemplateFromEntity(sourceDetail, schema, options) {
    const sourceEntity = sourceDetail?.file?.entity ?? null;
    if (sourceEntity === null) {
        throw new Error("Source entity is required to create a template.");
    }
    const request = scaffoldEntityRequest(schema, "template", options.title, options.relativePath);
    const targetDirective =
        sourceEntity.directive === "template"
            ? resolveTemplateTargetDirective(sourceEntity)
            : isValidDirectiveName(sourceEntity.directive)
              ? sourceEntity.directive
              : "document";
    setDirectField(request.fields, "target_entity", [{ kind: "bare", value: targetDirective }]);

    const trimmedDescription = String(options.description ?? "").trim();
    if (trimmedDescription.length > 0) {
        setDirectField(request.fields, "description", [
            { kind: "quoted", value: trimmedDescription },
        ]);
    }

    const sourceTags = getEntityTags(sourceEntity.fields);
    if (sourceTags.length > 0) {
        setDirectField(
            request.fields,
            "tags",
            sourceTags.slice(0, MAX_TAG_COUNT).map((tag) => ({ kind: "quoted", value: tag }))
        );
    }

    const folderCheck = validateTemplateDefaultFolder(options.defaultFolder ?? "");
    if (!folderCheck.valid) {
        throw new Error(folderCheck.message ?? "Invalid default folder path.");
    }
    if (folderCheck.normalized.length > 0) {
        setDirectField(request.fields, "default_folder", [
            { kind: "quoted", value: folderCheck.normalized },
        ]);
    }

    const patternCheck = validateTemplateTitlePattern(options.titlePattern ?? "");
    if (!patternCheck.valid) {
        throw new Error(patternCheck.message ?? "Invalid starter title pattern.");
    }
    if (patternCheck.trimmed.length > 0) {
        setDirectField(request.fields, "title_pattern", [
            { kind: "quoted", value: patternCheck.trimmed },
        ]);
    }

    const allocatedIds = new Set();
    const clearContent = Boolean(options.clearContent);
    /** @type {Array<NomBlock>} */
    const blocks = [];
    for (const sourceBlock of sourceEntity.blocks ?? []) {
        const cloned = cloneNomAst(sourceBlock);
        reassignBlockTreeIds(cloned, allocatedIds, 0);
        if (clearContent) {
            clearCoreBlockContentForTemplate(cloned);
        }
        blocks.push(cloned);
    }
    request.blocks = blocks;
    const sourceAttributes = cloneHeaderAttributes(sourceEntity.attributes);
    if (sourceAttributes !== null) {
        request.attributes = sourceAttributes;
    }
    return request;
}

/**
 * Extracts unique `{{prompt:<label>[|<default>]}}` variables from a template in deterministic
 * declaration order (`default_folder`, optional `title_pattern`, `tags`, blocks/sub-blocks),
 * skipping escaped `\{{...}}` tokens and entire verbatim `code` blocks (`STRAT-DOC-005`).
 * @param {EntityDetail | NomEntity | null | undefined} templateSource Loaded template detail or entity.
 * @param {{ includeTitlePattern?: boolean }} [options] Optional scan scope overrides.
 * @returns {Array<TemplatePromptVariable>}
 */
export function extractTemplatePrompts(templateSource, options = {}) {
    const templateEntity = resolveTemplateEntityNode(templateSource);
    if (templateEntity === null) {
        return [];
    }
    const includeTitlePattern = options.includeTitlePattern !== false;
    /** @type {Map<string, TemplatePromptVariable>} */
    const collected = new Map();

    const defaultFolder = getDirectFieldString(templateEntity.fields, "default_folder", "");
    if (defaultFolder.length > 0) {
        scanPromptsInString(defaultFolder, collected);
    }
    if (includeTitlePattern) {
        const titlePattern = getDirectFieldString(templateEntity.fields, "title_pattern", "");
        if (titlePattern.length > 0) {
            scanPromptsInString(titlePattern, collected);
        }
    }
    for (const tag of getEntityTags(templateEntity.fields)) {
        scanPromptsInString(tag, collected);
    }
    for (const block of templateEntity.blocks ?? []) {
        scanPromptsInBlock(block, 0, collected);
    }
    return [...collected.values()];
}

/**
 * Extracts summary metadata for a template entity or summary (`targetEntity`, `description`,
 * `defaultFolder`, `titlePattern`, `tags`).
 * @param {EntityDetail | EntitySummary | NomEntity | null | undefined} source Template detail, summary, or AST.
 * @returns {{ defaultFolder: string, description: string, tags: Array<string>, targetEntity: string, titlePattern: string }}
 */
export function getTemplateFieldMetadata(source) {
    const fields = resolveFieldsFromSource(source);
    const rawTarget = getDirectFieldString(fields, "target_entity", "document");
    return {
        defaultFolder: getDirectFieldString(fields, "default_folder", ""),
        description: getDirectFieldString(fields, "description", ""),
        tags: getEntityTags(fields),
        targetEntity: isValidDirectiveName(rawTarget) ? rawTarget : "document",
        titlePattern: getDirectFieldString(fields, "title_pattern", ""),
    };
}

/**
 * Builds a `CreateEntityRequest` by instantiating `templateDetail` purely on the client side
 * (`STRAT-DOC-008`), allocating fresh Base62 IDs, setting `template`, stripping template metadata,
 * and expanding placeholders.
 * @param {EntityDetail} templateDetail Loaded `.nom` template entity detail.
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @param {string} newTitle Filename-stem title for the new entity.
 * @param {string | null} [relativePath] Optional explicit relative vault `.nom` path.
 * @param {{ now?: Date, promptValues?: Map<string, string> | Record<string, string> | null }} [options] Optional expansion inputs.
 * @returns {CreateEntityRequest}
 */
export function instantiateTemplateRequest(
    templateDetail,
    schema,
    newTitle,
    relativePath = null,
    options = {}
) {
    return instantiateTemplateWithMeta(templateDetail, schema, newTitle, relativePath, options)
        .request;
}

/**
 * Instantiates `templateDetail` into `{ cursorBlockId, request }` per `STRAT-DOC-008`.
 * @param {EntityDetail} templateDetail Loaded `.nom` template entity detail.
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @param {string} newTitle Filename-stem title for the new entity.
 * @param {string | null} [relativePath] Optional explicit relative vault `.nom` path.
 * @param {{ now?: Date, promptValues?: Map<string, string> | Record<string, string> | null }} [options] Optional expansion inputs.
 * @returns {{ cursorBlockId: string | null, request: CreateEntityRequest }}
 */
export function instantiateTemplateWithMeta(
    templateDetail,
    schema,
    newTitle,
    relativePath = null,
    options = {}
) {
    const templateEntity = templateDetail.file.entity;
    const targetDirective = resolveTemplateTargetDirective(templateEntity);
    const targetRule = findEntityRule(schema, targetDirective);
    const fields = scaffoldFieldsFromRules(targetRule?.fields ?? []);

    if (entitySupportsTemplateProvenance(targetDirective, targetRule)) {
        setDirectField(fields, "template", [{ kind: "bare", value: templateEntity.id }]);
    }

    const expansionContext = buildExpansionContext(templateDetail, newTitle, relativePath, options);
    const expandedTags = expandTemplateTags(getEntityTags(templateEntity.fields), expansionContext);
    if (expandedTags.length > 0) {
        setDirectField(
            fields,
            "tags",
            expandedTags.map((tag) => ({ kind: "quoted", value: tag }))
        );
    }

    const allocatedIds = new Set();
    const { blocks, cursorBlockId } = cloneAndExpandTemplateBlocks(
        templateEntity.blocks ?? [],
        allocatedIds,
        expansionContext
    );

    const templateAttributes = cloneHeaderAttributes(templateEntity.attributes);
    /** @type {CreateEntityRequest} */
    const request = {
        blocks,
        directive: targetDirective,
        fields,
        relativePath,
        title: newTitle,
    };
    if (templateAttributes !== null) {
        request.attributes = templateAttributes;
    }

    return {
        cursorBlockId,
        request,
    };
}

/**
 * Resolves and expands a template's optional `default_folder` and `title_pattern` metadata fields.
 * @param {EntityDetail | EntitySummary | NomEntity | null | undefined} source Template source.
 * @param {TemplateExpansionContext} [context] Date and prompt substitution values.
 * @returns {{
 *   defaultFolder: string,
 *   rawDefaultFolder: string,
 *   rawTitlePattern: string,
 *   targetEntity: string,
 *   titlePattern: string,
 * }}
 */
export function resolveTemplateDefaults(source, context = {}) {
    const meta = getTemplateFieldMetadata(source);
    const templateTitle = resolveTemplateDisplayTitle(source);
    const expansionContext = {
        folder: "",
        now: context.now,
        promptValues: context.promptValues ?? null,
        templateTitle,
        title: typeof context.title === "string" ? context.title : "",
    };

    const expandedFolderRaw =
        meta.defaultFolder.length > 0
            ? expandTemplateString(meta.defaultFolder, expansionContext).value
            : "";
    const validatedFolder = validateExpandedFolderPath(expandedFolderRaw);
    const defaultFolder = validatedFolder.valid ? validatedFolder.normalized : "";

    const expandedTitleRaw =
        meta.titlePattern.length > 0
            ? expandTemplateString(meta.titlePattern, {
                  ...expansionContext,
                  folder: defaultFolder,
              }).value.trim()
            : "";

    return {
        defaultFolder,
        rawDefaultFolder: meta.defaultFolder,
        rawTitlePattern: meta.titlePattern,
        targetEntity: meta.targetEntity,
        titlePattern: expandedTitleRaw,
    };
}

/**
 * Builds the `TemplateExpansionContext` for instantiating or applying `templateDetail`.
 * @param {EntityDetail} templateDetail Source template detail.
 * @param {string} title Target entity filename-stem title.
 * @param {string | null} relativePath Target entity vault-relative path.
 * @param {{ now?: Date, promptValues?: Map<string, string> | Record<string, string> | null }} options Caller options.
 * @returns {TemplateExpansionContext}
 */
function buildExpansionContext(templateDetail, title, relativePath, options) {
    return {
        folder: extractParentFolder(relativePath),
        now: options.now instanceof Date ? options.now : new Date(),
        promptValues: options.promptValues ?? null,
        templateTitle: resolveTemplateDisplayTitle(templateDetail),
        title: typeof title === "string" ? title : "",
    };
}

/**
 * Clears mutable prose/data values inside core `STRAT-DOC` blocks for structure-only templates
 * while preserving headings, property keys, list items, and unknown plugin blocks.
 * @param {NomBlock} block Cloned mutable block node.
 */
function clearCoreBlockContentForTemplate(block) {
    if (!block || !Array.isArray(block.children)) {
        return;
    }
    if (block.directive === "text" || block.directive === "callout" || block.directive === "code") {
        for (const member of block.children) {
            if (member?.kind === "field" && member.name === "body" && member.arguments?.[0]) {
                member.arguments[0] = { kind: "quoted", value: "" };
            }
        }
        return;
    }
    if (block.directive === "properties") {
        for (const member of block.children) {
            if (member?.kind === "field" && member.arguments?.[0]) {
                member.arguments[0] = { kind: "quoted", value: "" };
            }
        }
        return;
    }
    if (block.directive === "list") {
        for (const member of block.children) {
            if (
                member?.kind === "field" &&
                member.name === "item" &&
                member.arguments?.[1]?.kind === "bare" &&
                member.arguments[1].value === "checked"
            ) {
                member.arguments[1] = { kind: "bare", value: "unchecked" };
            }
        }
    }
}

/**
 * Clones every Top-Level Block in `sourceBlocks`, allocating fresh Base62 IDs across top-level and
 * nested sub-blocks disjoint from `usedIds` and optionally expanding placeholders across non-code blocks.
 * @param {Array<NomBlock>} sourceBlocks Source template blocks.
 * @param {Set<string>} usedIds Mutable set of reserved block IDs.
 * @param {TemplateExpansionContext} context Expansion context.
 * @param {boolean} [expandPlaceholders] Whether to expand `{{...}}` tokens (default `true`).
 * @returns {{ blocks: Array<NomBlock>, cursorBlockId: string | null }}
 */
function cloneAndExpandTemplateBlocks(sourceBlocks, usedIds, context, expandPlaceholders = true) {
    /** @type {Array<NomBlock>} */
    const blocks = [];
    /** @type {string | null} */
    let cursorBlockId = null;

    for (const sourceBlock of sourceBlocks) {
        const cloned = cloneNomAst(sourceBlock);
        reassignBlockTreeIds(cloned, usedIds, 0);
        if (expandPlaceholders) {
            const blockHadCursor = expandPlaceholdersInBlock(cloned, 0, context);
            if (blockHadCursor && cursorBlockId === null) {
                cursorBlockId = cloned.id;
            }
        }
        blocks.push(cloned);
    }
    return { blocks, cursorBlockId };
}

/**
 * Finds the first block ID in `blocks` that supports visual inline editing (skipping zero-field
 * `divider` blocks and blocks without a compiled `BlockRule` in `schema`).
 * @param {Array<NomBlock>} blocks Cloned template blocks.
 * @param {string} targetDirective Target entity directive.
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @returns {string | null}
 */
function findFirstEditableBlockId(blocks, targetDirective, schema) {
    for (const block of blocks) {
        if (!block || typeof block.id !== "string" || block.directive === "divider") {
            continue;
        }
        if (schema && findBlockRule(schema, targetDirective, block.directive) === null) {
            continue;
        }
        return block.id;
    }
    return null;
}

/**
 * Returns true when `targetDirective` or its active `EntityRule` accepts direct field `template <entity_id>`.
 * @param {string} targetDirective Target entity directive.
 * @param {EntityRule | null} targetRule Compiled target entity rule.
 * @returns {boolean}
 */
function entitySupportsTemplateProvenance(targetDirective, targetRule) {
    if (targetDirective === "document") {
        return true;
    }
    return (targetRule?.fields ?? []).some(
        (fieldRule) =>
            fieldRule?.name === "template" &&
            fieldRule.fixedArgs?.[0]?.primitiveType === "entity_id"
    );
}

/**
 * Recursively expands placeholders across `QuotedString` field arguments in `block`, skipping
 * entire verbatim `code` blocks (`STRAT-DOC-005`).
 * @param {NomBlock} block Mutable block AST node.
 * @param {number} depth Current nesting depth.
 * @param {TemplateExpansionContext} context Expansion context.
 * @returns {boolean} True when `{{cursor}}` was found in this block or a descendant.
 */
function expandPlaceholdersInBlock(block, depth, context) {
    if (
        !block ||
        !Array.isArray(block.children) ||
        depth > MAX_NESTED_BLOCK_DEPTH ||
        block.directive === "code"
    ) {
        return false;
    }
    let foundCursor = false;

    for (const member of block.children) {
        if (member?.kind === "field") {
            for (const token of member.arguments ?? []) {
                if (token?.kind !== "quoted" || typeof token.value !== "string") {
                    continue;
                }
                const expanded = expandTemplateString(token.value, context);
                if (expanded.hasCursor) {
                    foundCursor = true;
                }
                const safeValue = sanitizeExpandedString(expanded.value);
                if (computeUtf8ByteLength(safeValue) > MAX_EXPANDED_STRING_BYTES) {
                    throw new Error(
                        `Expanded field "${member.name}" exceeds the maximum NOM string size.`
                    );
                }
                token.value = safeValue;
            }
            continue;
        }
        if (member?.kind === "sub_block") {
            if (expandPlaceholdersInBlock(member, depth + 1, context)) {
                foundCursor = true;
            }
        }
    }
    return foundCursor;
}

/**
 * Sanitizes and bounds starter template tags without expanding `{{...}}` placeholders.
 * @param {Array<string>} rawTags Template starter tags.
 * @returns {Array<string>}
 */
function sanitizeRawTemplateTags(rawTags) {
    /** @type {Array<string>} */
    const result = [];
    const seen = new Set();
    for (const rawTag of rawTags) {
        if (result.length >= MAX_TAG_COUNT) {
            break;
        }
        const cleaned = sanitizeExpandedSingleLine(String(rawTag ?? "")).trim();
        if (cleaned.length === 0 || countUnicodeScalars(cleaned) > MAX_TAG_SCALARS || seen.has(cleaned)) {
            continue;
        }
        seen.add(cleaned);
        result.push(cleaned);
    }
    return result;
}

/**
 * Expands placeholders inside starter template tags, deduplicating and enforcing `STRAT-DOC-003` bounds.
 * @param {Array<string>} rawTags Template starter tags.
 * @param {TemplateExpansionContext} context Expansion context.
 * @returns {Array<string>}
 */
function expandTemplateTags(rawTags, context) {
    /** @type {Array<string>} */
    const result = [];
    const seen = new Set();
    for (const rawTag of rawTags) {
        if (result.length >= MAX_TAG_COUNT) {
            break;
        }
        const expanded = sanitizeExpandedSingleLine(
            expandTemplateString(rawTag, context).value
        ).trim();
        if (
            expanded.length === 0 ||
            countUnicodeScalars(expanded) > MAX_TAG_SCALARS ||
            seen.has(expanded)
        ) {
            continue;
        }
        seen.add(expanded);
        result.push(expanded);
    }
    return result;
}

/**
 * Merges `incomingTags` onto `existingTags` with exact deduplication up to `MAX_TAG_COUNT`.
 * @param {Array<string>} existingTags Current entity tags.
 * @param {Array<string>} incomingTags Template starter tags.
 * @returns {Array<string>}
 */
function mergeOrderedTags(existingTags, incomingTags) {
    const merged = [];
    const seen = new Set();
    for (const tag of [...existingTags, ...incomingTags]) {
        if (merged.length >= MAX_TAG_COUNT) {
            break;
        }
        const trimmed = String(tag ?? "").trim();
        if (trimmed.length > 0 && !seen.has(trimmed)) {
            seen.add(trimmed);
            merged.push(trimmed);
        }
    }
    return merged;
}

/**
 * Recursively assigns fresh Base62 IDs disjoint from `usedIds` and clears stale `modified`
 * timestamps across a cloned block and its nested `sub_block` descendants (`NOM-SYNC-008`).
 * @param {NomBlock} block Cloned mutable block node.
 * @param {Set<string>} usedIds Reserved block IDs set (mutated in place).
 * @param {number} depth Current nesting depth.
 */
function reassignBlockTreeIds(block, usedIds, depth) {
    const freshId = allocateBase62BlockId(null, usedIds);
    usedIds.add(freshId);
    block.id = freshId;
    block.modified = null;
    if (!Array.isArray(block.children) || depth >= MAX_NESTED_BLOCK_DEPTH) {
        return;
    }
    for (const member of block.children) {
        if (member?.kind === "sub_block") {
            reassignBlockTreeIds(member, usedIds, depth + 1);
        }
    }
}

/**
 * Resolves the direct `fields` array from an `EntityDetail`, `EntitySummary`, or `NomEntity`.
 * @param {EntityDetail | EntitySummary | NomEntity | null | undefined} source Template source.
 * @returns {Array<NomField>}
 */
function resolveFieldsFromSource(source) {
    if (!source || typeof source !== "object") {
        return [];
    }
    const record = /** @type {Record<string, any>} */ (source);
    if (Array.isArray(record.file?.entity?.fields)) {
        return record.file.entity.fields;
    }
    if (Array.isArray(record.fields)) {
        return record.fields;
    }
    return [];
}

/**
 * Resolves the filename-stem display title of a template source object.
 * @param {EntityDetail | EntitySummary | NomEntity | null | undefined} source Template source.
 * @returns {string}
 */
function resolveTemplateDisplayTitle(source) {
    if (!source || typeof source !== "object") {
        return "";
    }
    const record = /** @type {Record<string, any>} */ (source);
    if (typeof record.title === "string" && record.title.length > 0) {
        return record.title;
    }
    if (typeof record.titlePlain === "string" && record.titlePlain.length > 0) {
        return record.titlePlain;
    }
    if (typeof record.relativePath === "string" && record.relativePath.length > 0) {
        return extractStemFromRelativePath(record.relativePath);
    }
    return String(record.file?.entity?.id ?? record.id ?? "");
}

/**
 * Unwraps a `NomEntity` from either an `EntityDetail` or a bare `NomEntity`.
 * @param {EntityDetail | NomEntity | null | undefined} source Candidate template source.
 * @returns {NomEntity | null}
 */
function resolveTemplateEntityNode(source) {
    if (!source || typeof source !== "object") {
        return null;
    }
    const record = /** @type {Record<string, any>} */ (source);
    if (record.file?.entity && typeof record.file.entity === "object") {
        return record.file.entity;
    }
    if (typeof record.directive === "string" && Array.isArray(record.blocks)) {
        return /** @type {NomEntity} */ (record);
    }
    return null;
}

/**
 * Resolves a template entity's valid `target_entity` directive (falling back to `"document"`).
 * @param {NomEntity} templateEntity Source template AST entity.
 * @returns {string}
 */
function resolveTemplateTargetDirective(templateEntity) {
    const rawTarget = getDirectFieldString(templateEntity.fields, "target_entity", "document");
    return isValidDirectiveName(rawTarget) ? rawTarget : "document";
}

/**
 * Recursively collects `{{prompt:...}}` variables from one block and its sub-blocks (skipping entire `code` blocks).
 * @param {NomBlock} block Block AST node.
 * @param {number} depth Current nesting depth.
 * @param {Map<string, TemplatePromptVariable>} collected Deduplicated prompt map.
 */
function scanPromptsInBlock(block, depth, collected) {
    if (
        !block ||
        !Array.isArray(block.children) ||
        depth > MAX_NESTED_BLOCK_DEPTH ||
        collected.size >= MAX_TEMPLATE_PROMPTS ||
        block.directive === "code"
    ) {
        return;
    }
    for (const member of block.children) {
        if (collected.size >= MAX_TEMPLATE_PROMPTS) {
            break;
        }
        if (member?.kind === "field") {
            for (const token of member.arguments ?? []) {
                if (token?.kind === "quoted" && typeof token.value === "string") {
                    scanPromptsInString(token.value, collected);
                }
            }
            continue;
        }
        if (member?.kind === "sub_block") {
            scanPromptsInBlock(member, depth + 1, collected);
        }
    }
}
