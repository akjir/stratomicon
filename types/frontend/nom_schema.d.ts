// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Ambient TypeScript contracts for NOM Base 1.0.0 AST nodes, STRAT-RULESET 0.5.0
 * active schemas, validation diagnostics, and indexed entity DTOs.
 */

/** Incoming backlink reference DTO targeting an indexed entity. */
interface BacklinkEntry {
    label: string | null;
    linkKind: "inline" | "field_ref" | string;
    sourceBlockPath: string | null;
    sourceEntityId: string;
    sourceField: string;
    sourceRelativePath: string;
    sourceTitlePlain: string;
}

/** Outgoing interlink or ruleset-typed field reference DTO with live target resolution. */
interface OutgoingLinkEntry {
    label: string | null;
    linkKind: "inline" | "field_ref" | string;
    sourceBlockPath: string | null;
    sourceField: string;
    targetBlockPath: string | null;
    targetEntityId: string;
    targetRelativePath: string | null;
    targetTitlePlain: string | null;
}

/** Tagged lossless Layer 1 `NOM Base 1.0.0` field argument token DTO. */
type NomArgToken =
    | { kind: "bare"; value: string }
    | { kind: "quoted"; value: string };

/** Layer 1 `NOM Base 1.0.0` field statement DTO preserving exact token forms. */
interface NomField {
    arguments: NomArgToken[];
    name: string;
}

/** Ordered member inside a `NomBlock`: either a direct field or a nested sub-block. */
type NomBlockMember =
    | ({ kind: "field" } & NomField)
    | ({ kind: "sub_block" } & NomBlock);

/** Recursive Layer 1 `NOM Base 1.0.0` block DTO (Top-Level Blocks and Nested Sub-Blocks). */
interface NomBlock {
    attributes?: Record<string, string>;
    children: NomBlockMember[];
    directive: string;
    id: string;
    modified: string | null;
}

/** Deleted Top-Level Block tombstone record (`NOM Sync 1.0.0`). */
interface DeletedBlockRecord {
    blockId: string;
    deletedAt: string;
}

/** Layer 1 `NOM Base 1.0.0` root Entity node DTO. */
interface NomEntity {
    attributes?: Record<string, string>;
    blocks: NomBlock[];
    directive: string;
    fields: NomField[];
    id: string;
    modified: string | null;
}

/** Complete Layer 1 `NOM Base 1.0.0` file AST DTO. */
interface NomFile {
    deleted: DeletedBlockRecord[];
    entity: NomEntity;
    nomVersion: string;
}

/** Universal rule-blind filter payload for listing and searching indexed `.nom` entities. */
interface EntityFilter {
    blockDirective?: string | null;
    blockFieldName?: string | null;
    blockFieldValue?: string | null;
    cursor?: string | null;
    directive?: string | null;
    entityFieldName?: string | null;
    entityFieldPrefix?: string | null;
    entityFieldValue?: string | null;
    limit?: number | null;
    offset?: number | null;
    searchQuery?: string | null;
}

/** Paginated slice of indexed `.nom` entity summaries with deterministic continuation metadata. */
interface EntityPage {
    hasMore: boolean;
    items: EntitySummary[];
    limit: number;
    nextCursor: string | null;
    nextOffset: number | null;
    offset: number;
    totalCount: number;
}

/** Request payload for creating any Layer-1-valid `.nom` entity. */
interface CreateEntityRequest {
    attributes?: Record<string, string>;
    blocks?: NomBlock[];
    directive: string;
    fields?: NomField[];
    relativePath?: string | null;
    title: string;
}

/** Indexed `.nom` entity summary row DTO. */
interface EntitySummary {
    blockCount: number;
    directive: string;
    fields: NomField[];
    id: string;
    modified: string;
    relativePath: string;
    titlePlain: string;
}

/** Inclusive finite floating-point range constraint (`STRAT-RULESET 0.5.0`). */
interface FloatRange {
    max: number;
    min: number;
}

/** Inclusive signed 64-bit integer range constraint (`STRAT-RULESET 0.5.0`). */
interface IntRange {
    max: number;
    min: number;
}

/** Inclusive length range constraint (`string` scalars; `ident`/`url` UTF-8 bytes). */
interface LengthRange {
    max: number;
    min: number;
}

/** Tagged validated typed default literal (`STRAT-RULESET-009`). */
type DefaultValue =
    | { type: "bool"; value: boolean }
    | { type: "date"; value: string }
    | { type: "enum"; value: string }
    | { type: "float"; value: number }
    | { type: "ident"; value: string }
    | { type: "int"; value: number }
    | { type: "semver"; value: string }
    | { type: "string"; value: string }
    | { type: "url"; value: string }
    | { type: "utc_timestamp"; value: string };

/** Read-only `STRAT-RULESET 0.5.0` positional or variadic argument slot rule DTO. */
interface ArgSlotRule {
    defaultValue: DefaultValue | null;
    description: string | null;
    enumValues: string[];
    floatRange: FloatRange | null;
    intRange: IntRange | null;
    kind: "fixed" | "rest" | string;
    lengthRange: LengthRange | null;
    maxArgs: number | null;
    minArgs: number | null;
    optional: boolean;
    position: number | null;
    primitiveType: string;
}

/** Explicit `allow_block` or `sub_block` directive cardinality bound DTO. */
interface BlockRefBound {
    directive: string;
    max: number;
    min: number;
}

/** Named `field` rule inside an entity, block, or sub-block rule DTO. */
interface FieldRule {
    description: string | null;
    fixedArgs: ArgSlotRule[];
    maxOccurrences: number;
    minOccurrences: number;
    name: string;
    restArg: ArgSlotRule | null;
}

/** Wildcard `any_field` rule DTO. */
interface WildcardFieldRule {
    description: string | null;
    fixedArgs: ArgSlotRule[];
    maxOccurrences: number;
    minOccurrences: number;
    restArg: ArgSlotRule | null;
    uniqueKeys: boolean;
}

/** Tagged `applies_to` or `parent` directive target selector DTO. */
type TargetSelector =
    | { directives: string[]; kind: "explicit" }
    | { kind: "wildcard" };

/** Metadata for one active compiled `ruleset` file DTO. */
interface RulesetMeta {
    description: string | null;
    entityId: string;
    namespace: string;
    origin: "core" | "external" | string;
    rulesetSpec: string;
    version: string;
}

/** Compiled root `entity_rule` DTO (`STRAT-RULESET 0.5.0`). */
interface EntityRule {
    allowBlocks: BlockRefBound[];
    anyField: WildcardFieldRule | null;
    blocksMode: "open" | "closed" | string;
    description: string | null;
    directive: string;
    fields: FieldRule[];
    maxBlocks: number | null;
    maxStmts: number | null;
    namespace: string;
    origin: "core" | "external" | string;
    ruleId: string;
    rulesetId: string;
    unknownBlocks: "preserve" | "warn" | "reject" | string;
    unknownFields: "preserve" | "warn" | "reject" | string;
}

/** Compiled Top-Level `block_rule` DTO (`STRAT-RULESET 0.5.0`). */
interface BlockRule {
    anyField: WildcardFieldRule | null;
    appliesTo: TargetSelector;
    description: string | null;
    directive: string;
    embedBlocks?: boolean;
    fields: FieldRule[];
    maxStmts: number | null;
    namespace: string;
    origin: "core" | "external" | string;
    ruleId: string;
    rulesetId: string;
    subBlockRefs: BlockRefBound[];
    subBlocksMode: "open" | "closed" | string;
    unknownFields: "preserve" | "warn" | "reject" | string;
    unknownSubBlocks: "preserve" | "warn" | "reject" | string;
}

/** Compiled Nested `sub_block_rule` DTO (`STRAT-RULESET 0.5.0`). */
interface SubBlockRule {
    anyField: WildcardFieldRule | null;
    description: string | null;
    directive: string;
    embedBlocks?: boolean;
    fields: FieldRule[];
    isPluginPrivate: boolean;
    maxStmts: number | null;
    namespace: string;
    origin: "core" | "external" | string;
    parents: TargetSelector;
    ruleId: string;
    rulesetId: string;
    subBlockRefs: BlockRefBound[];
    subBlocksMode: "open" | "closed" | string;
    unknownFields: "preserve" | "warn" | "reject" | string;
    unknownSubBlocks: "preserve" | "warn" | "reject" | string;
}

/** Complete read-only wire projection of active compiled `STRAT-RULESET 0.5.0` rules. */
interface ActiveSchema {
    blockRules: BlockRule[];
    entityRules: EntityRule[];
    rulesets: RulesetMeta[];
    subBlockRules: SubBlockRule[];
}

/** `STRAT-RULESET 0.5.0` ruleset authoring compile error DTO. */
interface CompileError {
    code: string;
    column: number;
    line: number;
    message: string;
    ruleBlockId: string | null;
    rulesetEntityId: string | null;
}

/** Tagged top-level entity status inside `ValidationReport`. */
type EntityValidationStatus =
    | { kind: "matched"; ruleId: string; rulesetId: string }
    | { kind: "meta_ruleset" }
    | { kind: "unrecognized_entity" };

/** Single Layer 2 validation diagnostic DTO (`STRAT-RULESET-015`). */
interface ValidationDiagnostic {
    address: string;
    argIndex: number | null;
    code: string;
    column: number;
    fieldName: string | null;
    line: number;
    message: string;
    ruleId: string;
    rulesetId: string;
    severity: "error" | "warning" | string;
}

/** Complete Layer 2 `STRAT-RULESET 0.5.0` validation report DTO. */
interface ValidationReport {
    diagnostics: ValidationDiagnostic[];
    entityStatus: EntityValidationStatus;
    hasErrors: boolean;
    isConformant: boolean;
    truncated: boolean;
}

/** Complete resolved `.nom` entity detail DTO. */
interface EntityDetail {
    backlinks: BacklinkEntry[];
    file: NomFile;
    indexStatus?: IndexHealthStatus;
    outgoingLinks: OutgoingLinkEntry[];
    rawNom: string;
    relativePath: string;
    revision: string;
    rulesetErrors: CompileError[];
    stats: IndexStats;
    title: string;
    validation: ValidationReport;
}

/** Structured `.nom` syntax or validation diagnostic with UTF-16 editor highlight coordinates. */
interface NomDiagnostic {
    code: string;
    endColumn: number;
    endLine: number;
    endOffset: number;
    message: string;
    startColumn: number;
    startLine: number;
    startOffset: number;
}

/** Faulty `.nom` save result persisted to disk and excluded from SQLite until repaired. */
interface RawNomSaveInvalidResult {
    diagnostic: NomDiagnostic;
    rawNom: string;
    relativePath: string;
    revision: string;
    stats: IndexStats;
    status: "invalid";
    title: string;
}

/** Valid `.nom` save result persisted to disk and indexed in SQLite. */
interface RawNomSaveValidResult {
    detail: EntityDetail;
    status: "valid";
}

/** Tagged save outcome returned by `saveRawNomFile`. */
type RawNomSaveResult = RawNomSaveInvalidResult | RawNomSaveValidResult;

/** Live validation outcome returned by `validateRawNom` without modifying disk. */
interface RawNomValidation {
    diagnostic: NomDiagnostic | null;
    rulesetErrors: CompileError[];
    valid: boolean;
    validation: ValidationReport | null;
}

/** Input specification for a new Top-Level Block appended or inserted into an entity. */
interface NewBlockInput {
    attributes?: Record<string, string>;
    children?: NomBlockMember[];
    directive: string;
    id?: string | null;
}

/** Partial directive, header-attribute, child, or field patch applied to one existing Top-Level Block. */
interface BlockUpdatePatch {
    attributes?: Record<string, string> | null;
    children?: NomBlockMember[] | null;
    directive?: string | null;
    removeAttributes?: string[];
    removeFields?: string[];
    setAttributes?: Record<string, string>;
    setFields?: NomField[];
}

/** Request payload for `appendBlock`. */
interface AppendBlockRequest {
    block: NewBlockInput;
    changeGroupId?: string | null;
    dryRun?: boolean;
    entityId: string;
    expectedRevision: string;
}

/** Request payload for `insertBlockAfter`. */
interface InsertBlockAfterRequest {
    afterBlockId: string;
    block: NewBlockInput;
    changeGroupId?: string | null;
    dryRun?: boolean;
    entityId: string;
    expectedRevision: string;
}

/** Request payload for `updateBlock`. */
interface UpdateBlockRequest {
    blockId: string;
    changeGroupId?: string | null;
    changes: BlockUpdatePatch;
    dryRun?: boolean;
    entityId: string;
    expectedRevision: string;
}

/** Request payload for `moveBlock`. */
interface MoveBlockRequest {
    afterBlockId?: string | null;
    blockId: string;
    changeGroupId?: string | null;
    dryRun?: boolean;
    entityId: string;
    expectedRevision: string;
    targetPosition?: number | null;
}

/** Request payload for `deleteBlock`. */
interface DeleteBlockRequest {
    blockId: string;
    changeGroupId?: string | null;
    dryRun?: boolean;
    entityId: string;
    expectedRevision: string;
}

/** Request payload for `setEntityField`. */
interface SetEntityFieldRequest {
    changeGroupId?: string | null;
    dryRun?: boolean;
    entityId: string;
    expectedRevision: string;
    field: string;
    value: NomArgToken[];
}

/** Request payload for `removeEntityField`. */
interface RemoveEntityFieldRequest {
    changeGroupId?: string | null;
    dryRun?: boolean;
    entityId: string;
    expectedRevision: string;
    field: string;
}

/** Compact mutation outcome returned by all seven block- and field-oriented entity patch commands. */
interface EntityMutationResult {
    affectedBlock: NomBlock | null;
    affectedBlockId: string | null;
    affectedField: NomField | null;
    affectedFieldName: string | null;
    blockCount: number;
    changeGroupId: string | null;
    dryRun: boolean;
    entityId: string;
    indexStatus: IndexHealthStatus;
    modified: string;
    operation: string;
    previousRevision: string;
    relativePath: string;
    revision: string;
    validation: ValidationReport;
}

/** Lifecycle status token of a bounded change group. */
type ChangeGroupStatus = "active" | "cancelled" | "completed" | "partially_failed";

/** Outcome token of one recorded step inside a change group. */
type ChangeGroupStepOutcome = "committed" | "failed" | "previewed";

/** Request payload for `beginChangeGroup`. */
interface BeginChangeGroupRequest {
    description?: string | null;
    dryRun?: boolean;
    origin?: string | null;
    plannedCount?: number | null;
    title: string;
}

/** Single step audit record inside a `ChangeGroupSummary`. */
interface ChangeGroupEntry {
    afterRevision: string | null;
    beforeRevision: string | null;
    blockId: string | null;
    conflictCurrentRevision: string | null;
    entityId: string;
    errorCode: string | null;
    errorMessage: string | null;
    fieldName: string | null;
    operation: string;
    outcome: ChangeGroupStepOutcome;
    relativePath: string | null;
    stepIndex: number;
    timestamp: string;
}

/** Progress and audit summary of a bounded change group (non-ACID across multiple files). */
interface ChangeGroupSummary {
    affectedEntityIds: string[];
    atomicMultiFile: boolean;
    cancelReason: string | null;
    changeGroupId: string;
    createdAt: string;
    description: string | null;
    dryRun: boolean;
    entries: ChangeGroupEntry[];
    failedCount: number;
    finishedAt: string | null;
    mutationSource: string;
    origin: string;
    plannedCount: number | null;
    previewedCount: number;
    status: ChangeGroupStatus;
    succeededCount: number;
    title: string;
    vaultEpoch: number;
}

/** Classified mutation origin recorded on a local version history snapshot. */
type HistoryOrigin =
    | "external_reconciliation"
    | "mcp"
    | "plugin"
    | "restore"
    | "sync"
    | "user";

/** Metadata describing one captured pre-write snapshot in `.stratomicon/history/`. */
interface HistoryEntryMeta {
    byteSize: number;
    capturedAt: string;
    changeGroupId: string | null;
    entityId: string | null;
    entryId: string;
    operation: string;
    origin: HistoryOrigin;
    path: string;
    previousRevision: string;
    resultingRevision: string | null;
}

/** Request payload for `listDocumentHistory`. */
interface ListDocumentHistoryRequest {
    changeGroupId?: string | null;
    entityId?: string | null;
    limit?: number | null;
    relativePath?: string | null;
}

/** Bounded response payload returned by `listDocumentHistory`. */
interface DocumentHistoryList {
    enabled: boolean;
    entries: HistoryEntryMeta[];
    totalBytes: number;
    totalCount: number;
    truncated: boolean;
}

/** Verified snapshot response payload returned by `getHistorySnapshot`. */
interface HistorySnapshot {
    bytesBase64: string;
    content: string | null;
    entry: HistoryEntryMeta;
    isUtf8: boolean;
}

/** Request payload for `restoreDocumentVersion`. */
interface RestoreDocumentVersionRequest {
    entryId: string;
    expectedRevision?: string | null;
}

/** Response payload returned by OCC-protected `restoreDocumentVersion`. */
interface RestoreDocumentVersionResult {
    backupEntryId: string | null;
    entityId: string | null;
    indexStatus: IndexHealthStatus;
    previousRevision: string | null;
    relativePath: string;
    restoredFromEntryId: string;
    revision: string;
}

/** Request payload for `purgeDocumentHistory`. */
interface PurgeDocumentHistoryRequest {
    entityId?: string | null;
    relativePath?: string | null;
}

/** Response payload returned by `purgeDocumentHistory` and `purgeVaultHistory`. */
interface PurgeHistoryResult {
    deletedBlobs: number;
    deletedEntries: number;
    reclaimedBytes: number;
}

/** Local BFS traversal direction for `getLinkGraph`. */
type LinkGraphDirection = "both" | "incoming" | "outgoing";

/** Parameters accepted by `getLinkGraph`. */
interface LinkGraphRequest {
    centerEntityId?: string | null;
    direction?: LinkGraphDirection | null;
    includeOrphans?: boolean;
    maxHops?: number | null;
    maxNodes?: number | null;
    selectFields?: string[] | null;
}

/** Indexed entity node entry inside `LinkGraph`. */
interface LinkGraphNode {
    blockCount: number;
    directive: string;
    fields: NomField[];
    hopDistance: number | null;
    id: string;
    incomingLinkCount: number;
    modified: string;
    outgoingLinkCount: number;
    relativePath: string;
    titlePlain: string;
    validationErrorCount: number;
    validationWarningCount: number;
}

/** Deduplicated directed edge between two distinct indexed entities in `LinkGraph`. */
interface LinkGraphEdge {
    hasFieldRef: boolean;
    hasInline: boolean;
    sourceId: string;
    targetId: string;
    weight: number;
}

/** Deduplicated unresolved link entry inside `LinkGraph`. */
interface LinkGraphUnresolvedLink {
    count: number;
    hasFieldRef: boolean;
    hasInline: boolean;
    sourceId: string;
    targetEntityId: string;
}

/** Entity-blind vault or local `N`-hop link graph snapshot returned by `getLinkGraph`. */
interface LinkGraph {
    centerEntityId: string | null;
    direction: LinkGraphDirection | null;
    edges: LinkGraphEdge[];
    indexStatus: IndexHealthStatus;
    maxHops: number | null;
    nodes: LinkGraphNode[];
    totalEdgeCount: number;
    totalEntityCount: number;
    truncated: boolean;
    unresolvedLinkCount: number;
    unresolvedLinks: LinkGraphUnresolvedLink[];
}

/** Query granularity selector for declarative generic vault queries (`queryVault`). */
type QueryTarget = "blocks" | "entities";

/** Field predicate comparison operator token. */
type FieldFilterOp =
    | "contains"
    | "eq"
    | "exists"
    | "gt"
    | "gte"
    | "in"
    | "lt"
    | "lte"
    | "missing"
    | "neq";

/** Numeric comparison operator token for incoming and outgoing link counts. */
type QueryComparisonOp = "eq" | "gt" | "gte" | "lt" | "lte" | "neq";

/** Untagged JSON scalar operand accepted in field query predicates. */
type QueryValue = boolean | number | string;

/** Composable boolean filter AST evaluated over indexed entities or Top-Level Blocks. */
type QueryFilter =
    | { filters: QueryFilter[]; kind: "and" }
    | { directive: string; kind: "block_type" }
    | { entityId: string; kind: "entity_id" }
    | { directive: string; kind: "entity_type" }
    | {
          argIndex?: number | null;
          blockDirective?: string | null;
          caseSensitive?: boolean | null;
          field: string;
          kind: "field";
          op: FieldFilterOp;
          value?: QueryValue | null;
          values?: QueryValue[] | null;
      }
    | { kind: "has_validation_errors"; value: boolean }
    | { kind: "incoming_link_count"; op: QueryComparisonOp; value: number }
    | { kind: "linked_from"; sourceEntityId: string }
    | { kind: "links_to"; targetEntityId: string }
    | { kind: "missing_required_fields"; value: boolean }
    | { kind: "modified_before"; timestamp: string }
    | { kind: "modified_since"; timestamp: string }
    | { filter: QueryFilter; kind: "not" }
    | { filters: QueryFilter[]; kind: "or" }
    | { kind: "outgoing_link_count"; op: QueryComparisonOp; value: number }
    | { kind: "path_prefix"; prefix: string };

/** Sort key selector inside `QuerySort`. */
type QuerySortBy = "field" | "incoming_link_count" | "modified" | "path" | "position" | "title";

/** Sort direction inside `QuerySort`. */
type QuerySortDirection = "asc" | "desc";

/** Single deterministic ordering clause inside `VaultQuery.sort`. */
interface QuerySort {
    blockDirective?: string | null;
    by: QuerySortBy;
    direction?: QuerySortDirection;
    field?: string | null;
}

/** Deterministic pagination controls for `VaultQuery`. */
interface QueryPagination {
    cursor?: string | null;
    limit?: number | null;
    offset?: number | null;
}

/** Declarative Top-Level Block field projection selector accepted inside `VaultQuery.selectBlockFields`. */
interface BlockFieldProjection {
    blockDirective: string;
    fields?: string[] | null;
}

/** Projected Top-Level Block fields hydrated onto an `EntityQueryHit` when `selectBlockFields` is set. */
interface ProjectedBlockFields {
    blockDirective: string;
    blockId: string;
    fields: NomField[];
}

/** Declarative, entity-blind vault query request accepted by `queryVault`. */
interface VaultQuery {
    filter?: QueryFilter | null;
    pagination?: QueryPagination;
    selectBlockFields?: BlockFieldProjection[] | null;
    selectFields?: string[] | null;
    sort?: QuerySort[];
    target?: QueryTarget;
}

/** Single Top-Level Block hit returned when `VaultQuery.target === "blocks"`. */
interface BlockQueryHit {
    blockId: string;
    blockPath: string;
    directive: string;
    entityDirective: string;
    entityId: string;
    entityTitlePlain: string;
    fields: NomField[];
    kind: "block";
    modified: string | null;
    plainText: string;
    position: number;
    relativePath: string;
}

/** Single entity hit returned when `VaultQuery.target === "entities"`. */
interface EntityQueryHit {
    blockCount: number;
    blockFields?: ProjectedBlockFields[];
    directive: string;
    fields: NomField[];
    hasMissingRequiredFields: boolean;
    hasValidationErrors: boolean;
    id: string;
    incomingLinkCount: number;
    kind: "entity";
    modified: string;
    outgoingLinkCount: number;
    relativePath: string;
    revision: string;
    titlePlain: string;
    validationErrorCount: number;
    validationStatus: string;
    validationWarningCount: number;
}

/** Tagged single result row inside `QueryResult.items`. */
type QueryResultItem = BlockQueryHit | EntityQueryHit;

/** Paginated deterministic response returned by `queryVault`. */
interface QueryResult {
    hasMore: boolean;
    indexStatus: IndexHealthStatus;
    items: QueryResultItem[];
    limit: number;
    nextCursor: string | null;
    nextOffset: number | null;
    offset: number;
    target: QueryTarget;
    totalCount: number;
}
