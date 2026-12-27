// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Public facade re-exporting pure `NOM Base 1.0.0` AST query/mutation helpers and
 * `ActiveSchema` introspection/scaffolding utilities for `app-base`.
 */

export {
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
    setEntityTags,
} from "./nom_ast_queries.js";
export {
    allocateBase62BlockId,
    defaultArgTokenForSlot,
    findBlockRule,
    findBlockRulesForEntity,
    findBlockRulesForEntityNode,
    findEntityRule,
    findSubBlockRule,
    findSubBlockRulesForParent,
    instantiateTemplateRequest,
    scaffoldBlockFromRule,
    scaffoldEntityRequest,
    scaffoldFieldsFromRules,
} from "./nom_schema_scaffold.js";
