// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Public facade re-exporting pure `NOM Base 1.0.0` AST query/mutation helpers and
 * `ActiveSchema` introspection/scaffolding utilities for `app-base`.
 */

export {
    MAX_ENTITY_ALIASES,
    MAX_ENTITY_ALIAS_SCALARS,
    cloneNomAst,
    collectUsedBlockIds,
    formatDirectiveLabel,
    formatNamespacedDirectiveLabel,
    getBlockDirectFields,
    getBlockField,
    getBlockFieldBool,
    getBlockFieldInt,
    getBlockFieldString,
    getBlockFieldsByName,
    getBlockSubBlocks,
    getDirectField,
    getDirectFieldString,
    getEntityAliases,
    getEntityTags,
    isValidBlockId,
    isValidDirectiveName,
    isValidEntityId,
    nomAstEqual,
    parseNodeAddress,
    removeBlockDirectField,
    removeDirectField,
    setBlockDirectField,
    setDirectField,
    setEntityAliases,
    setEntityTags,
} from "./nom_ast_queries.js";
export {
    allocateBase62BlockId,
    defaultArgTokenForSlot,
    findBlockRule,
    findBlockRuleForEntityNode,
    findBlockRulesForEntity,
    findBlockRulesForEntityNode,
    findEntityRule,
    findSubBlockRule,
    findSubBlockRulesForParent,
    scaffoldBlockFromRule,
    scaffoldEntityRequest,
    scaffoldFieldsFromRules,
} from "./nom_schema_scaffold.js";
export {
    TEMPLATE_METADATA_FIELDS,
    TEMPLATE_PLACEHOLDER_CHIPS,
    applyTemplateToEntityFile,
    buildTemplateFromEntity,
    expandTemplateString,
    extractTemplatePrompts,
    getTemplateFieldMetadata,
    instantiateTemplateRequest,
    instantiateTemplateWithMeta,
    resolveTemplateDefaults,
    validateTemplateDefaultFolder,
    validateTemplateTitlePattern,
} from "./template_engine.js";
