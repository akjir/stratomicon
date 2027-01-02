// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Consolidated standalone ambient TypeScript declarations for Stratomicon external plugins
 * (`plugin_spec 0.5.0`, `stratomicon-ui 1.0.0`, `plugin-bridge/1`).
 *
 * Generated deterministically from `types/frontend/*.d.ts` and
 * `docs/contracts/plugin-api-contract.json` via `python3 scripts/sync-plugin-api.py --write`.
 * Do not edit manually.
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

/** Composable boolean filter AST evaluated over indexed entities or Top-Level Blocks. */
type QueryFilter =
    | { filters: QueryFilter[]; kind: "and" }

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

/** Vault file tree entry DTO covering `.nom` and non-`.nom` files. */
interface VaultFileEntry {
    createdAtMs?: number | null;
    entityDirective: string | null;
    entityId: string | null;
    fileName: string;
    isHidden?: boolean;
    isNom: boolean;
    isSidecar?: boolean;
    mimeType?: string;
    modifiedAtMs?: number | null;
    relativePath: string;
    sizeBytes: number;
}

/** On-disk metadata source for vault image hierarchical tags. */
type FileTagSource = "embedded" | "none" | "sidecar";

/** Detailed hierarchical tag snapshot for one vault image file. */
interface VaultFileTagDetail {
    relativePath: string;
    sidecarPath: string | null;
    source: FileTagSource;
    tags: string[];
}

/** Filter parameters accepted by `listVaultFileTags` and `context.files.listVaultFileTags`. */
interface VaultFileTagFilter {
    folderPrefix?: string | null;
    includeUntagged?: boolean;
    tagPrefix?: string | null;
}

/** Indexed image tag summary row inside `VaultFileTagsListing`. */
interface VaultFileTagSummary {
    relativePath: string;
    sidecarPath: string | null;
    source: FileTagSource;
    tags: string[];
}

/** Rolled-up hierarchical tag count entry inside `VaultFileTagsListing`. */
interface VaultTagCount {
    count: number;
    key: string;
    tag: string;
}

/** Indexed vault image tags listing and rolled-up hierarchical counts. */
interface VaultFileTagsListing {
    files: VaultFileTagSummary[];
    indexStatus: IndexHealthStatus;
    tagCounts: VaultTagCount[];
}

/** Per-file failure item returned inside `BatchUpdateVaultFileTagsResult`. */
interface BatchFileTagFailure {
    code: string;
    message: string;
    relativePath: string;
}

/** Outcome returned after batch-updating tags across multiple vault images. */
interface BatchUpdateVaultFileTagsResult {
    failed: BatchFileTagFailure[];
    updated: VaultFileTagDetail[];
}

/** Filter and pagination parameters accepted by `listVaultFilesPage`. */
interface VaultFileFilter {
    cursor?: string | null;
    folderPrefix?: string | null;
    limit?: number | null;
    offset?: number | null;
    recursive?: boolean | null;
}

/** Paginated vault file listing DTO with deterministic continuation metadata. */
interface VaultFilePage {
    hasMore: boolean;
    items: VaultFileEntry[];
    limit: number;
    nextCursor: string | null;
    nextOffset: number | null;
    offset: number;
    totalCount: number;
}

/** Outcome DTO returned after recursively copying a folder inside the open vault. */
interface CopiedFolder {
    copiedEntityCount: number;
    copiedFileCount: number;
    folders: string[];
    indexStatus?: IndexHealthStatus;
    newRelativePath: string;
    oldRelativePath: string;
}

/** Outcome DTO returned after deleting a folder inside the open vault. */
interface DeletedFolder {
    deletedEntityCount: number;
    folders: string[];
    indexStatus?: IndexHealthStatus;
    relativePath: string;
}

/** OS well-known sidebar place or mount point DTO (`context.systemFs.listPlaces`). */
interface SystemPlaceEntry {
    availableBytes: number | null;
    busType: string | null;
    canEject: boolean;
    canUnmount: boolean;
    deviceId: string | null;
    freeBytes: number | null;
    fsType: string | null;
    icon: string;
    id: string;
    isReadOnly: boolean;
    isRemovable: boolean;
    kind: string;
    label: string;
    path: string;
    totalBytes: number | null;
    volumeLabel: string | null;
}

/** Disk space and mount filesystem metadata DTO (`context.systemFs.getDiskSpace`). */
interface SystemDiskSpace {
    availableBytes: number;
    freeBytes: number;
    fsType: string | null;
    isReadOnly: boolean;
    path: string;
    totalBytes: number;
}

/** Attached desktop storage or removable device DTO (`context.systemFs.listDevices`). */
interface SystemDeviceEntry {
    availableBytes: number | null;
    busType: string;
    canEject: boolean;
    canMount: boolean;
    canUnmount: boolean;
    deviceId: string;
    freeBytes: number | null;
    fsType: string | null;
    isMounted: boolean;
    isReadOnly: boolean;
    isRemovable: boolean;
    label: string;
    model: string | null;
    mountPath: string | null;
    totalBytes: number | null;
    volumeLabel: string | null;
}

/** OS filesystem entry metadata DTO (`context.systemFs`). */
interface SystemFsEntry {
    childCount: number | null;
    createdAtMs: number | null;
    extension: string;
    isDir: boolean;
    isExecutable: boolean;
    isHidden: boolean;
    isReadonly: boolean;
    isSymlink: boolean;
    mimeType: string;
    modifiedAtMs: number | null;
    name: string;
    path: string;
    permissionsMode: number | null;
    permissionsText: string | null;
    sizeBytes: number;
    symlinkTarget: string | null;
}

/** Recursive directory size measurement DTO (`context.systemFs.measureDirectorySize`). */
interface SystemDirectorySize {
    directoryCount: number;
    fileCount: number;
    path: string;
    sizeOnDiskBytes: number | null;
    symlinkCount: number;
    totalBytes: number;
    truncated: boolean;
    unreadableCount: number;
}

/** Directory listing response DTO (`context.systemFs.listDirectory`). */
interface SystemDirListing {
    entries: SystemFsEntry[];
    parentPath: string | null;
    path: string;
    truncated: boolean;
}

/** OS Trash / Recycle Bin entry DTO (`context.systemFs.listTrash`). */
interface SystemTrashEntry {
    deletedAtMs: number | null;
    id: string;
    isDir: boolean;
    name: string;
    originalPath: string;
    sizeBytes: number;
    trashPath: string;
}

/** OS installed application descriptor DTO (`context.systemFs.listOpenWithApps`). */
interface SystemAppInfo {
    id: string;
    isDefault: boolean;
    name: string;
}

/** Default OS application update result DTO (`context.systemFs.setDefaultApp`). */
interface SystemDefaultAppResult {
    id: string;
    isDefault: boolean;
    mimeType: string;
    name: string;
}

/** Platform and approval capability flags DTO (`context.systemFs.getCapabilities`). */
interface SystemFsCapabilities {
    canChmod: boolean;
    canCompress: boolean;
    canCreateSymlink: boolean;
    canDiskSpace: boolean;
    canEject: boolean;
    canExtract: boolean;
    canMountDevice: boolean;
    canOpenTerminal: boolean;
    canOpenWith: boolean;
    canRead: boolean;
    canReadDevices: boolean;
    canRecents: boolean;
    canSetDefaultApp: boolean;
    canTrash: boolean;
    canUnmount: boolean;
    canWatch: boolean;
    canWatchDevices: boolean;
    canWrite: boolean;
    pathSeparator: "/" | "\\";
    platform: string;
}

/** Per-item outcome DTO returned by `context.systemFs.moveEntries` and `copyEntries`. */
interface SystemFsBatchOutcome {
    destinationPath: string | null;
    errorCode: string | null;
    sourcePath: string;
    status: "error" | "ok" | "skipped" | string;
}

/** Options accepted by `context.systemFs.listDirectory`. */
interface SystemListDirectoryOptions {
    includeHidden?: boolean;
}

/** Options accepted by `context.systemFs.searchDirectory`. */
interface SystemSearchOptions {
    extensions?: string[];
    includeHidden?: boolean;
    jobId?: string;
    maxResults?: number;
    query?: string;
}

/** Options accepted by `context.systemFs.listRecents`. */
interface SystemRecentsOptions {
    limit?: number;
}

/** Options accepted by `context.systemFs.moveEntries` and `copyEntries`. */
interface SystemTransferOptions {
    conflictPolicy?: "fail" | "overwrite" | "rename" | "skip";
    jobId?: string;
}

/** Options accepted by `context.systemFs.deletePermanently`. */
interface SystemDeleteOptions {
    jobId?: string;
}

/** Canonical operation kind for tracked desktop System-FS jobs. */
type SystemFsJobOperation =
    | "compress"
    | "copy"
    | "delete"
    | "extract"
    | "measure"
    | "move"
    | "search"
    | "set_permissions";

/** Lifecycle phase for desktop System-FS job progress events. */
type SystemFsJobPhase = "cancelled" | "completed" | "failed" | "running" | "scanning";

/** Sanitized determinate or indeterminate job progress snapshot delivered to owning plugins. */
interface SystemFsJobProgress {
    bytesDone: number;
    bytesTotal: number | null;
    currentPath: string | null;
    errorCode: string | null;
    indeterminate: boolean;
    itemsDone: number;
    itemsTotal: number | null;
    jobId: string;
    operation: SystemFsJobOperation;
    phase: SystemFsJobPhase;
}

/** Options accepted by `context.systemFs.compressEntries`. */
interface SystemCompressOptions {
    format?: "tar.gz" | "zip";
    jobId?: string;
}

/** Options accepted by `context.systemFs.createSymlink`. */
interface SystemCreateSymlinkOptions {
    targetKind?: "auto" | "directory" | "file" | null;
}

/** Options accepted by `context.systemFs.extractArchive`. */
interface SystemExtractOptions {
    conflictPolicy?: "fail" | "overwrite" | "rename" | "skip";
    format?: "tar" | "tar.gz" | "tgz" | "zip";
    jobId?: string;
    subfolderMode?: "always" | "auto" | "never";
}

/** Extraction summary DTO returned by `context.systemFs.extractArchive`. */
interface SystemFsExtractResult {
    destinationPath: string;
    entries: SystemFsEntry[];
    extractedDirs: number;
    extractedFiles: number;
    skippedEntries: number;
    totalBytes: number;
    truncated: boolean;
}

/** Options accepted by `context.systemFs.measureDirectorySize`. */
interface SystemMeasureDirectorySizeOptions {
    jobId?: string | null;
}

/** Options accepted by `context.systemFs.setPermissions`. */
interface SystemSetPermissionsOptions {
    fileMode?: number | null;
    jobId?: string | null;
    mode?: number | null;
    readonly?: boolean | null;
    recursive?: boolean;
}

/**
 * Permission-gated desktop host filesystem API exposed at `pluginContext.systemFs`.
 *
 * Optional methods are present strictly when the corresponding host permission is declared,
 * hash-approved, and supported by the active desktop transport (identical feature detection in
 * Core and sandboxed External iframes). `cancelJob` is bound whenever any of `system_fs:read`,
 * `system_fs:write`, or `system_fs:trash` is declared and approved.
 */
interface SystemFsHostApi {
    cancelJob?: (jobId: string) => Promise<boolean>;
    compressEntries?: (
        paths: string[],
        targetArchivePath: string,
        options?: SystemCompressOptions | null
    ) => Promise<SystemFsEntry>;
    copyEntries?: (
        sourcePaths: string[],
        targetDir: string,
        options?: SystemTransferOptions | null
    ) => Promise<SystemFsBatchOutcome[]>;
    createDirectory?: (parentPath: string, name: string) => Promise<SystemFsEntry>;
    createFile?: (parentPath: string, name: string) => Promise<SystemFsEntry>;
    createSymlink?: (
        parentPath: string,
        name: string,
        targetPath: string,
        options?: SystemCreateSymlinkOptions | null
    ) => Promise<SystemFsEntry>;
    deletePermanently?: (paths: string[], options?: SystemDeleteOptions | null) => Promise<null>;
    ejectDevice?: (deviceId: string) => Promise<null>;
    emptyTrash?: () => Promise<null>;
    extractArchive?: (
        archivePath: string,
        targetDir: string,
        options?: SystemExtractOptions | null
    ) => Promise<SystemFsExtractResult>;
    getCapabilities: () => Promise<SystemFsCapabilities>;
    getDiskSpace?: (path: string) => Promise<SystemDiskSpace>;
    listDevices?: () => Promise<SystemDeviceEntry[]>;
    listDirectory?: (
        path: string,
        options?: SystemListDirectoryOptions | null
    ) => Promise<SystemDirListing>;
    listOpenWithApps?: (path: string) => Promise<SystemAppInfo[]>;
    listPlaces?: () => Promise<SystemPlaceEntry[]>;
    listRecents?: (options?: SystemRecentsOptions | null) => Promise<SystemFsEntry[]>;
    listTrash?: () => Promise<SystemTrashEntry[]>;
    measureDirectorySize?: (
        path: string,
        options?: SystemMeasureDirectorySizeOptions | null
    ) => Promise<SystemDirectorySize>;
    mountDevice?: (deviceId: string) => Promise<SystemDeviceEntry>;
    moveEntries?: (
        sourcePaths: string[],
        targetDir: string,
        options?: SystemTransferOptions | null
    ) => Promise<SystemFsBatchOutcome[]>;
    onJobProgress?: (handler: (progress: SystemFsJobProgress) => void) => () => void;
    openTerminal?: (directoryPath: string) => Promise<null>;
    openWithApp?: (path: string, appId?: string | null) => Promise<null>;
    renameEntry?: (path: string, newName: string) => Promise<SystemFsEntry>;
    restoreTrashEntries?: (ids: string[]) => Promise<null>;
    searchDirectory?: (
        rootPath: string,
        options?: SystemSearchOptions | null
    ) => Promise<SystemFsEntry[]>;
    setDefaultApp?: (path: string, appId: string) => Promise<SystemDefaultAppResult>;
    setExecutable?: (path: string, executable: boolean) => Promise<SystemFsEntry>;
    setPermissions?: (
        path: string,
        options: SystemSetPermissionsOptions
    ) => Promise<SystemFsEntry>;
    statPath?: (path: string) => Promise<SystemFsEntry>;
    trashEntries?: (paths: string[]) => Promise<string[]>;
    unmountDevice?: (deviceId: string) => Promise<null>;
    unwatchDevices?: (watchId: string) => Promise<boolean>;
    unwatchDirectory?: (watchId: string) => Promise<boolean>;
    watchDevices?: () => Promise<string | null>;
    watchDirectory?: (path: string) => Promise<string | null>;
}

/** Normalized desktop external drop payload delivered to Tile Window plugins. */
interface ExternalFileDropEvent {
    clientX: number;
    clientY: number;
    localX?: number;
    localY?: number;
    paths: string[];
    windowId: string | null;
}

/** Declarative synchronization rules declared in `plugin.nom`. */
interface SyncRuleSpec {
    memoryAuthority: string;
    onConflict: string;
    strategy: string;
    watchExternalChanges: string;
}

/** Declarative WASM `thumbnail_provider` manifest entry (`STRAT-PLUGIN`). */
interface ThumbnailProviderSpec {
    extensions: string[];
    id: string;
    mimeTypes: string[];
    priority: number;
    supportsSystemFiles: boolean;
    wasmCommand: string;
}

/** Discrete thumbnail size bucket (`sm`=64px, `md`=256px, `lg`=512px, `xl`=1024px). */
type ThumbnailSizeBucket = "lg" | "md" | "sm" | "xl";

/** Target descriptor accepted by `context.thumbnails` and `context.previews`. */
type ThumbnailTarget =
    | { kind: "system"; path: string }

/** Options accepted by `context.thumbnails.request`. */
interface ThumbnailRequestOptions {
    cacheBustToken?: string | number | null;
    preserveAnimation?: boolean;
    signal?: AbortSignal | null;
    size?: ThumbnailSizeBucket;
    target: ThumbnailTarget;
}

/** Ready or unsupported wire RPC payload returned by `getVaultThumbnail` / `pluginGetSystemThumbnail`. */
type ThumbnailResolution =
    | {
          animated: boolean;
          bytesBase64: string;
          cacheHit: boolean;
          contentType: string;
          etag: string;
          height: number;
          providerId: string;
          sourceHeight: number | null;
          sourceWidth: number | null;
          status: "ready";
          width: number;
      }

/** Ready or unsupported client result returned by `context.thumbnails.request`. */
type ThumbnailClientResult =
    | {
          animated: boolean;
          cacheHit: boolean;
          contentType: string;
          etag: string;
          height: number;
          providerId: string;
          release: () => void;
          sourceHeight: number | null;
          sourceWidth: number | null;
          status: "ready";
          url: string;
          width: number;
      }

/** Desktop capability-token response returned by `pluginResolveSystemThumbnailToken`. */
type ResolvedSystemThumbnailToken =
    | {
          animated: boolean;
          cacheHit: boolean;
          contentType: string;
          etag: string;
          height: number;
          providerId: string;
          sourceHeight: number | null;
          sourceWidth: number | null;
          status: "ready";
          token: string;
          width: number;
      }

/** Cache storage lifetime partition (`persistent` or session-ephemeral `temp`). */
type CacheScope = "persistent" | "temp";

/** Target scope accepted when clearing cache partitions (`persistent`, `temp`, or `all`). */
type CacheClearScope = "all" | "persistent" | "temp";

/** Summary returned by `clearCache` and `pluginCacheClear`. */
interface CacheClearReport {
    removedBytes: number;
    removedEntries: number;
    scope: CacheClearScope;
}

/** Outcome returned by `pluginCacheDelete`. */
interface CacheDeleteReport {
    deleted: boolean;
    key: string;
}

/** Full cached entry returned inside `CacheGetResponse`. */
interface CacheEntry {
    contentType: string;
    dataBase64: string;
    key: string;
    sizeBytes: number;
    updatedAtMs: number;
}

/** Lightweight header metadata returned by `pluginCachePut` and `pluginCacheList`. */
interface CacheEntryMeta {
    contentType: string;
    key: string;
    sizeBytes: number;
    updatedAtMs: number;
}

/** Envelope returned by `pluginCacheGet` (`entry: null` on miss). */
interface CacheGetResponse {
    entry: CacheEntry | null;
}

/** Metadata listing returned by `pluginCacheList`. */
interface CacheListResult {
    entries: CacheEntryMeta[];
    totalBytes: number;
}

/** Isolated per-plugin cache disk usage telemetry returned by `pluginCacheStats`. */
interface PluginCacheStats {
    persistentBytes: number;
    persistentEntries: number;
    persistentQuotaBytes: number;
    pluginId: string;
    tempBytes: number;
    tempEntries: number;
    tempQuotaBytes: number;
}

/** Scope option accepted by `context.cache.get` and `context.cache.delete`. */
interface PluginCacheOptions {
    expectedVaultEpoch?: number | null;
    scope?: CacheScope;
}

/** Options accepted by `context.cache.put`. */
interface PluginCachePutOptions {
    contentType?: string | null;
    expectedVaultEpoch?: number | null;
    scope?: CacheScope;
}

/** Options accepted by `context.cache.list`. */
interface PluginCacheListOptions {
    prefix?: string | null;
    scope?: CacheScope;
}

/** Options accepted by `context.cache.clear`. */
interface PluginCacheClearOptions {
    expectedVaultEpoch?: number | null;
    scope?: CacheClearScope;
}

/** Capability-scoped, per-plugin isolated Cache API exposed at `context.cache`. */
interface PluginCacheApi {
    clear: (
        options?: PluginCacheClearOptions | CacheClearScope | null
    ) => Promise<CacheClearReport>;
    delete: (
        key: string,
        options?: PluginCacheOptions | CacheScope | null
    ) => Promise<CacheDeleteReport>;
    get: (
        key: string,
        options?: PluginCacheOptions | CacheScope | null
    ) => Promise<CacheEntry | null>;
    list: (
        options?: PluginCacheListOptions | CacheScope | null
    ) => Promise<CacheListResult>;
    put: (
        key: string,
        data: string | Uint8Array,
        options?: PluginCachePutOptions | CacheScope | null
    ) => Promise<CacheEntryMeta>;
    stats: () => Promise<PluginCacheStats>;
}

/** Semantic category of a Tier B structured `FilePreview`. */
type FilePreviewKind =
    | "archive"
    | "audio"
    | "binary"
    | "document"
    | "folder"
    | "image"
    | "pdf"
    | "text"
    | "video";

/** One metadata chip attached to a Tier B `FilePreview`. */
interface PreviewMetadataItem {
    key: string;
    label: string;
    value: string;
}

/** Structured pure-data Tier B preview returned by `context.previews.inspect`. */
interface FilePreview {
    animated: boolean;
    coverRelativePath: string | null;
    excerptLines: string[];
    fileName: string;
    height: number | null;
    kind: FilePreviewKind;
    metadata: PreviewMetadataItem[];
    mimeType: string;
    sizeBytes: number;
    thumbnailSupported: boolean;
    title: string;
    width: number | null;
}

/** Options accepted by `context.thumbnails.bindImage`. */
interface ThumbnailBindImageOptions {
    cacheBustToken?: string | number | null;
    lazy?: boolean;
    onError?: (error: unknown) => void;
    onLoaded?: (meta: {
        animated: boolean;
        cacheHit: boolean;
        contentType: string;
        etag: string;
        height: number;
        providerId: string;
        sourceHeight: number | null;
        sourceWidth: number | null;
        url: string;
        width: number;
    }) => void;
    onUnsupported?: (info: { animated: boolean; mimeType: string }) => void;
    preserveAnimation?: boolean;
    signal?: AbortSignal | null;
    size?: ThumbnailSizeBucket;
    target: ThumbnailTarget;
}

/** Lifecycle controller returned by `context.thumbnails.bindImage`. */
interface ThumbnailImageBinding {
    dispose: () => void;
    reload: (nextOptions?: Partial<ThumbnailBindImageOptions>) => void;
    restoreIfTrimmed: () => void;
    trimMemory: () => void;
}

/** Configuration options accepted by `context.thumbnails.createPool`. */
interface PluginThumbnailPoolOptions {
    maxConcurrent?: number;
    maxEntries?: number;
}

/** Scheduling options accepted by `PluginThumbnailPool.acquire`. */
interface PluginThumbnailPoolAcquireOptions {
    priority?: "high" | "low";
    signal?: AbortSignal | null;
}

/** Options accepted by `PluginThumbnailPool.prefetch`. */
interface PluginThumbnailPoolPrefetchOptions {
    signal?: AbortSignal | null;
}

/** Options accepted by `PluginThumbnailPool.bindImage`. */
interface PluginThumbnailPoolBindOptions {
    lazy?: boolean;
    onError?: ThumbnailBindImageOptions["onError"];
    onLoaded?: ThumbnailBindImageOptions["onLoaded"];
    onUnsupported?: ThumbnailBindImageOptions["onUnsupported"];
    priority?: "high" | "low";
    signal?: AbortSignal | null;
}

/** Pinned cache handle returned by `PluginThumbnailPool.acquire`. */
interface PluginThumbnailPoolHandle {
    readonly key: string;
    release: () => void;
    readonly result: Readonly<Extract<ThumbnailClientResult, { status: "ready" }>>;
    readonly url: string;
}

/** Frozen diagnostic counters returned by `PluginThumbnailPool.getStats`. */
interface PluginThumbnailPoolStats {
    readonly activeCount: number;
    readonly cacheSize: number;
    readonly maxConcurrent: number;
    readonly maxEntries: number;
    readonly pinnedCount: number;
    readonly queuedCount: number;
}

/** Bounded, singleflight, ref-counted LRU thumbnail pool returned by `context.thumbnails.createPool`. */
interface PluginThumbnailPool {
    acquire: (
        request: ThumbnailRequestOptions,
        options?: PluginThumbnailPoolAcquireOptions
    ) => Promise<Readonly<PluginThumbnailPoolHandle> | null>;
    bindImage: (
        imageElement: HTMLImageElement,
        request: ThumbnailRequestOptions | ThumbnailBindImageOptions,
        options?: PluginThumbnailPoolBindOptions
    ) => ThumbnailImageBinding;
    dispose: () => void;
    getStats: () => Readonly<PluginThumbnailPoolStats>;
    prefetch: (
        request: ThumbnailRequestOptions,
        options?: PluginThumbnailPoolPrefetchOptions
    ) => Promise<boolean>;
    trimMemory: () => void;
}

/** Central capability-scoped thumbnail API exposed at `context.thumbnails`. */
interface PluginThumbnailsApi {
    bindImage: (
        imageElement: HTMLImageElement,
        options: ThumbnailBindImageOptions
    ) => ThumbnailImageBinding;
    createPool: (poolOptions?: PluginThumbnailPoolOptions) => Readonly<PluginThumbnailPool>;
    request: (options: ThumbnailRequestOptions) => Promise<ThumbnailClientResult>;
    trimMemory: () => void;
}

/** Central capability-scoped Tier B structured preview API exposed at `context.previews`. */
interface PluginPreviewsApi {
    inspect: (request: { target: ThumbnailTarget } | ThumbnailTarget) => Promise<FilePreview>;
}

/** Isolation scope for a plugin-owned secret (`"vault"` default or `"device"`). */
type PluginSecretScope = "device" | "vault";

/** Optional scope selector accepted by `context.secrets` methods. */
interface PluginSecretOptions {
    scope?: PluginSecretScope;
}

/** Capability-scoped, per-plugin isolated secret storage API exposed at `context.secrets`. */
interface PluginSecretsApi {
    delete: (
        key: string,
        options?: PluginSecretOptions | PluginSecretScope | null
    ) => Promise<boolean>;
    get: (
        key: string,
        options?: PluginSecretOptions | PluginSecretScope | null
    ) => Promise<string | null>;
    getStorageStatus: (
        options?: PluginSecretOptions | PluginSecretScope | null
    ) => Promise<CredentialStorageStatus>;
    has: (
        key: string,
        options?: PluginSecretOptions | PluginSecretScope | null
    ) => Promise<boolean>;
    set: (
        key: string,
        value: string,
        options?: PluginSecretOptions | PluginSecretScope | null
    ) => Promise<CredentialStorageStatus>;
}

/** Effective resolved sync rules returned for a vault file path. */
interface ResolvedSyncRules {
    pluginId: string | null;
    rules: SyncRuleSpec;
}

/** Classification of a persistent multi-device synchronization conflict. */
type SyncConflictKind =
    | "binary_conflict"
    | "block_content_conflict"
    | "corrupt_remote_file"
    | "deletion_conflict"
    | "duplicate_entity_id"
    | "entity_mismatch"
    | "expired_tombstone"
    | "file_edit_delete_conflict"
    | "path_conflict"
    | "plugin_conflict"
    | "sync_generation_rollback";

/** Deterministic user-selected conflict resolution strategy. */
type SyncConflictResolutionStrategy =
    | "apply_manual_merge"
    | "keep_both"
    | "keep_local"
    | "keep_remote";

/** Per-block user selection when manually merging a `.nom` sync conflict. */
type SyncBlockMergeChoice = "delete" | "local" | "remote";

/** Per-block divergence classification inside a `.nom` sync conflict detail payload. */
type SyncConflictBlockStatus =
    | "added_both"
    | "deleted_locally_edited_remotely"
    | "edited_locally_deleted_remotely"
    | "modified_both"
    | "only_local"
    | "only_remote";

/** Persisted synchronization conflict summary report DTO. */
interface SyncConflictReport {
    baseExcerpt: string | null;
    baseRevision: string | null;
    blockIds: string[];
    conflictCopyPath: string | null;
    conflictId: string;
    detectedAt: string;
    detail: string;
    entityId: string | null;
    handlerId: string;
    kind: SyncConflictKind;
    localExcerpt: string | null;
    localPath: string | null;
    localRevision: string | null;
    relativePath: string;
    remoteEtag: string | null;
    remoteExcerpt: string | null;
    remotePath: string | null;
    remoteRevision: string | null;
}

/** Inspectable side snapshot (`base`, `local`, or `remote`) inside `SyncConflictDetail`. */
interface SyncConflictSideSnapshot {
    byteSize: number | null;
    exists: boolean;
    isBinary: boolean;
    path: string | null;
    revision: string | null;
    text: string | null;
    truncated: boolean;
}

/** Per-block diff record inside a `.nom` `SyncConflictDetail`. */
interface SyncConflictBlockDiff {
    baseText: string | null;
    blockId: string;
    directive: string | null;
    localDeletedAt: string | null;
    localModified: string | null;
    localText: string | null;
    remoteDeletedAt: string | null;
    remoteModified: string | null;
    remoteText: string | null;
    status: SyncConflictBlockStatus;
}

/** Detailed sync conflict inspection payload returned by `getSyncConflict`. */
interface SyncConflictDetail {
    allowedStrategies: SyncConflictResolutionStrategy[];
    base: SyncConflictSideSnapshot;
    blockDiffs: SyncConflictBlockDiff[];
    currentLocalExists: boolean;
    currentLocalRevision: string | null;
    isBinary: boolean;
    isNom: boolean;
    local: SyncConflictSideSnapshot;
    localChangedSinceDetection: boolean;
    remote: SyncConflictSideSnapshot;
    report: SyncConflictReport;
}

/** Request payload accepted by `resolveSyncConflict`. */
interface ResolveSyncConflictRequest {
    blockResolutions?: Record<string, SyncBlockMergeChoice> | null;
    conflictId: string;
    expectedRevision?: string | null;
    mergedContent?: string | null;
    strategy: SyncConflictResolutionStrategy;
}

/** Committed outcome returned by `resolveSyncConflict`. */
interface ResolveSyncConflictResult {
    conflictCopyPath: string | null;
    conflictId: string;
    entityId: string | null;
    indexStatus?: IndexHealthStatus;
    relativePath: string;
    remainingConflictCount: number;
    revision: string | null;
    strategy: SyncConflictResolutionStrategy;
}

/** Configured WebDAV synchronization trigger mode. */
type WebDavSyncMode = "interval" | "manual";

/** Non-secret discriminator for the active credential storage backend. */
type CredentialStorageBackend = "environment" | "os_keyring" | "session_memory";

/** Non-secret status metadata describing where credentials or plugin secrets are stored and whether fallback is active. */
interface CredentialStorageStatus {
    backend: CredentialStorageBackend;
    fallbackActive: boolean;
    fallbackReason: string | null;
    persistent: boolean;
}

/** Aggregate vault synchronization and WebDAV runtime status DTO returned by `getSyncStatus`. */
interface SyncStatus {
    baselineEntryCount: number;
    configured: boolean;
    credentialStorage?: CredentialStorageStatus;
    enabled: boolean;
    hasCredentials: boolean;
    lastError: string | null;
    lastSyncGeneration: number;
    lastSyncedAt: string | null;
    syncInProgress: boolean;
    syncIntervalSeconds: number;
    syncMode: WebDavSyncMode;
    unresolvedConflictCount: number;
}

/** Deterministic summary returned by one `triggerSync` cycle. */
interface SyncCycleSummary {
    conflicts: SyncConflictReport[];
    deferredLocalOcc: string[];
    deletedLocal: string[];
    deletedRemote: string[];
    merged: string[];
    movedLocal: string[];
    movedRemote: string[];
    pulled: string[];
    pushed: string[];
    unchanged: string[];
}

/** Sanitized vault-local WebDAV sync configuration DTO (never contains secrets). */
interface WebDavSyncConfig {
    allowInsecureLocalHttp: boolean;
    basePath: string;
    configured: boolean;
    credentialStorage?: CredentialStorageStatus;
    enabled: boolean;
    hasCredentials: boolean;
    syncIntervalSeconds: number;
    syncMode: WebDavSyncMode;
    url: string;
    username: string;
}

/** Request payload accepted by `configureWebdavSync`. */
interface ConfigureWebDavSyncRequest {
    allowInsecureLocalHttp?: boolean;
    basePath?: string;
    bearerToken?: string | null;
    clearCredentials?: boolean;
    enabled: boolean;
    password?: string | null;
    syncIntervalSeconds?: number;
    syncMode?: WebDavSyncMode;
    url: string;
    username?: string;
}

/** Optional unsaved override payload accepted by `testWebdavConnection`. */
interface TestWebDavConnectionRequest {
    allowInsecureLocalHttp?: boolean | null;
    basePath?: string | null;
    bearerToken?: string | null;
    password?: string | null;
    url?: string | null;
    username?: string | null;
}

/** Diagnostic outcome returned by `testWebdavConnection`. */
interface WebDavConnectionTestResult {
    baseCollectionExists: boolean;
    basePath: string;
    davHeader: string | null;
    endpointUrl: string;
    errorCode: string | null;
    httpStatus: number | null;
    latencyMs: number;
    message: string;
    ok: boolean;
}

/** Declarative file handler entry declared by a plugin manifest. */
interface FileHandlerSpec {
    extensions: string[];
    mimeTypes: string[];
    mode: string;
    priority: number;
    windowSlot?: string | null;
}

/** Supported external link target categories routed through Shell link handlers. */
type LinkTargetKind = "local_path" | "url";

/** Declarative external link handler entry declared by a plugin manifest. */
interface LinkHandlerSpec {
    priority: number;
    targets: LinkTargetKind[];
    windowSlot: string;
}

/** Outcome DTO returned after moving or renaming any `.nom` or non-`.nom` vault file. */
interface MovedVaultFile {
    entity: EntityDetail | null;
    entityId: string | null;
    fileName: string;
    indexStatus?: IndexHealthStatus;
    isNom: boolean;
    newRelativePath: string;
    oldRelativePath: string;
    sizeBytes: number;
}

/** Classified `openVaultFile` DTO for malformed or duplicate-ID `.nom` files. */
interface OpenedInvalidNomFile {
    diagnostic: NomDiagnostic;
    fileName: string;
    kind: "invalid_nom";
    rawNom: string;
    relativePath: string;
    revision: string;
    sizeBytes: number;
    title: string;
}

/** Classified `openVaultFile` DTO for Layer-1-valid `.nom` entity files. */
interface OpenedNomEntityFile {
    detail: EntityDetail;
    kind: "nom_entity";
    relativePath: string;
}

/** Classified `openVaultFile` DTO for plugin-handled files. */
interface OpenedPluginHandledFile {
    fileName: string;
    handler: FileHandlerSpec;
    hasWasm: boolean;
    kind: "plugin_handled";
    pluginId: string;
    relativePath: string;
    sizeBytes: number;
    syncRules: ResolvedSyncRules;
    uiEntry: string | null;
    uiStyles: string | null;
    uiTagName: string | null;
    wasmEnabled: boolean;
}

/** Classified `openVaultFile` DTO for raw UTF-8 text files. */
interface OpenedRawTextFile {
    content: string;
    fileName: string;
    kind: "raw_text";
    relativePath: string;
    revision: string;
    sizeBytes: number;
    syncRules: ResolvedSyncRules;
}

/** Classified `openVaultFile` DTO for unsupported binary files. */
interface OpenedBinaryUnsupportedFile {
    detectedType: string;
    extension: string | null;
    fileName: string;
    folderPath: string;
    isKnownExtension: boolean;
    kind: "binary_unsupported";
    relativePath: string;
    sizeBytes: number;
    syncRules: ResolvedSyncRules;
}

/** Classified `openVaultFile` DTO for files configured to always open externally. */
interface OpenedExternalOpenFile {
    detectedType: string;
    extension: string | null;
    fileName: string;
    folderPath: string;
    kind: "external_open";
    relativePath: string;
    sizeBytes: number;
    syncRules: ResolvedSyncRules | null;
}

/** Classified vault file payload union returned by `openVaultFile`. */
type OpenedVaultFile =
    | OpenedBinaryUnsupportedFile
    | OpenedExternalOpenFile
    | OpenedInvalidNomFile
    | OpenedNomEntityFile
    | OpenedPluginHandledFile
    | OpenedRawTextFile;

/** Detail DTO returned after saving a plain-text non-`.nom` vault file. */
interface RawTextFileDetail {
    content: string;
    fileName: string;
    relativePath: string;
    revision: string;
    sizeBytes: number;
    syncRules: ResolvedSyncRules;
}

/** Outcome DTO returned after renaming a folder inside the open vault. */
interface RenamedFolder {
    folders: string[];
    indexStatus?: IndexHealthStatus;
    movedEntityCount: number;
    newRelativePath: string;
    oldRelativePath: string;
}

/** Broad media classification derived from probed container headers. */
type MediaProbeKind = "audio" | "image" | "unknown" | "video";

/** Technical metadata extracted for one video track inside a probed media container. */
interface MediaProbeVideoTrack {
    codecId: string;
    codecName: string;
    codecRfc6381: string | null;
    fpsX100: number | null;
    height: number | null;
    width: number | null;
}

/** Technical metadata extracted for one audio track inside a probed media container. */
interface MediaProbeAudioTrack {
    bitDepth: number | null;
    bitrateKbps: number | null;
    channels: number | null;
    codecId: string;
    codecName: string;
    codecRfc6381: string | null;
    sampleRateHz: number | null;
}

/** Header-only technical metadata extracted for a probed raster or vector image container. */
interface MediaProbeImageInfo {
    animated: boolean;
    bitDepth: number | null;
    colorSpace: string | null;
    compression: string | null;
    format: string;
    frameCountHint: number | null;
    hasAlpha: boolean | null;
    height: number | null;
    width: number | null;
}

/** Privacy-safe media and image container header probe report. */
interface MediaProbeReport {
    audioTracks: MediaProbeAudioTrack[];
    bitrateKbps: number | null;
    container: string;
    containerBrand: string | null;
    declaredMime: string;
    detectedMime: string | null;
    durationMs: number | null;
    extension: string;
    extensionMismatch: boolean;
    image: MediaProbeImageInfo | null;
    issues: string[];
    mediaKind: MediaProbeKind;
    moovPlacement: string | null;
    sizeBytes: number;
    subtitleTrackCount: number;
    videoTracks: MediaProbeVideoTrack[];
}

/** Base64-encoded binary vault file DTO for plugin previews. */
interface VaultBinaryFile {
    bytesBase64: string;
    fileName: string;
    mimeType: string;
    relativePath: string;
    revision: string;
    sizeBytes: number;
}

/** Classified out-of-vault or in-vault desktop file open resolution DTO. */
type ResolvedSystemFileOpen =
    | {
          absolutePath: string;
          fileName: string;
          kind: "external_open";
          mimeType: string;
      }

/** Base64-encoded binary desktop system file payload scoped strictly to one capability grant. */
interface SystemFileBinary {
    bytesBase64: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
}

/** Safe child value, nested array, or iterable accepted by `context.ui.dom` and `context.ui.components`. */
type UiChildInput =
    | Node
    | string
    | false
    | null
    | undefined
    | ReadonlyArray<UiChildInput>
    | Iterable<UiChildInput>;

/** Safe element creation options accepted by `context.ui.dom.createElement`. */
interface UiElementOptions {
    attrs?: Readonly<Record<string, string | null | undefined>>;
    children?: UiChildInput;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    disabled?: boolean;
    hidden?: boolean;
    placeholder?: string;
    textContent?: string;
    title?: string;
    type?: string;
    value?: string;
}

/** Inline SVG icon presentation options accepted by `context.ui.dom.createSvgIcon`. */
interface UiSvgIconOptions {
    className?: string | ReadonlyArray<string | false | null | undefined> | null;
    fill?: string;
    size?: "md" | "sm" | "xs";
    strokeWidth?: string;
    viewBox?: string;
}

/** Normalized element bounding box returned by `context.ui.dom.readBoundingRect`. */
interface UiBoundingRect {
    bottom: number;
    height: number;
    left: number;
    right: number;
    top: number;
    width: number;
}

/** Options accepted by `context.ui.dom.preserveScrollPosition`. */
interface UiPreserveScrollOptions {
    lockMinHeight?: boolean;
    scrollContainer?: Element | null;
}

/** Options accepted by `context.ui.dom.replaceChildrenSafe`. */
interface UiReplaceChildrenOptions extends UiPreserveScrollOptions {
    preserveScroll?: boolean;
}

/** Leak-safe disposable resource scope returned by `context.ui.dom.createDisposableScope`. */
interface UiDisposableScope {
    add: (disposer: (() => void) | null | undefined) => () => void;
    debounce: <T extends (...args: any[]) => void>(
        callback: T,
        delayMs: number
    ) => ((...args: Parameters<T>) => void) & { cancel: () => void; flush: () => void };
    dispose: () => void;
    guardAsync: <T extends (...args: any[]) => Promise<any>>(
        asyncFn: T,
        getEpoch?: (() => unknown) | null
    ) => (...args: Parameters<T>) => Promise<Awaited<ReturnType<T>> | undefined>;
    isAlive: () => boolean;
    on: (
        target: EventTarget | null | undefined,
        eventType: string,
        listener: (event: any) => void,
        options?: boolean | AddEventListenerOptions
    ) => () => void;
    readonly signal: AbortSignal;
    timeout: (callback: () => void, delayMs: number) => () => void;
}

/** Declarative `.nom` / file-handler Web Component definition accepted by `context.ui.dom.defineNomElement`. */
interface UiNomElementSpec {
    chrome?: "default" | "framed" | "inline";
    commitMode?: "ctrl-enter" | "enter" | "explicit" | "live";
    mount: (
        host: HTMLElement,
        context: any,
        scope: UiDisposableScope
    ) =>
        | void
        | (() => void)
        | {
              dispose?: () => void;
              trimMemory?: () => void;
              update?: (nextContext: any) => boolean | void;
          };
    trimMemory?: (host: HTMLElement, context: any) => void;
}

/** Options accepted by `context.ui.dom.observeTileVisibility`. */
interface UiTileVisibilityOptions {
    onRestore?: () => void;
    onTrim?: () => void;
    onVisibilityChange?: (visible: boolean) => void;
    signal?: AbortSignal | null;
    trimDelayMs?: number;
}

/** Control handle returned by `context.ui.dom.observeTileVisibility`. */
interface UiTileVisibilityHandle {
    dispose: () => void;
    isHidden: () => boolean;
    isTrimmed: () => boolean;
    markTrimmed: () => void;
}

/** Split components of a normalized vault-relative path returned by `context.ui.dom.splitVaultPath`. */
interface UiVaultPathParts {
    readonly directory: string;
    readonly extension: string;
    readonly fileName: string;
    readonly stem: string;
}

/** Canonical `STRAT-UI` Tier 2 CSS custom property dictionary exposed at `context.ui.theme.UI_TOKENS`. */
interface UiThemeTokenMap {
    readonly accent: string;
    readonly accentSoft: string;
    readonly backdrop: string;
    readonly bg: string;
    readonly border: string;
    readonly borderSubtle: string;
    readonly chromeBg: string;
    readonly danger: string;
    readonly dangerSoft: string;
    readonly fontMono: string;
    readonly fontSans: string;
    readonly onAccent: string;
    readonly onDanger: string;
    readonly radius: string;
    readonly radiusSm: string;
    readonly scrim: string;
    readonly selectChevron: string;
    readonly shadowPopover: string;
    readonly success: string;
    readonly successSoft: string;
    readonly surface: string;
    readonly surfaceAlt: string;
    readonly surfaceHover: string;
    readonly template: string;
    readonly templateSoft: string;
    readonly text: string;
    readonly textMuted: string;
    readonly warn: string;
    readonly warnSoft: string;
    readonly workspaceBg: string;
}

/** Computed Tier 2 token values keyed identically to `UI_TOKENS`. */
type UiThemeTokenValues = Record<keyof UiThemeTokenMap, string>;

/** Batched live theme polarity and computed Tier 2 token snapshot. */
interface UiThemeSnapshot {
    readonly theme: "dark" | "light";
    readonly tokens: Readonly<UiThemeTokenValues>;
}

/** Canonical `STRAT-UI-009` stacking tier constants exposed at `context.ui.theme.UI_Z_INDEX`. */
interface UiZIndexTiers {
    readonly extensionOverlay: number;
    readonly hostModal: number;
    readonly local: number;
    readonly priorityTop: number;
    readonly workspace: number;
}

/** Plugin-prefixed CSS class and custom-property helper returned by `context.ui.theme.createStyleScope`. */
interface UiStyleScope {
    className: (...parts: Array<string | null | undefined>) => string;
    extend: <T extends Element>(element: T, ...parts: Array<string | null | undefined>) => T;
    readonly prefix: string;
    varName: (suffix: string) => string;
}

/** Badge or monospace micro chip options accepted by `context.ui.components.createBadge`. */
interface UiBadgeOptions {
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    label: string;
    mono?: boolean;
    tabular?: boolean;
    title?: string;
    tone?: "accent" | "danger" | "neutral" | "success" | "template" | "warn";
}

/** Semantic notice banner options accepted by `context.ui.components.createBanner`. */
interface UiBannerOptions {
    actions?: UiChildInput;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    children?: UiChildInput;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    message?: string;
    title?: string;
    tone?: "danger" | "info" | "success" | "warn";
}

/** Themed button options accepted by `context.ui.components.createButton`. */
interface UiButtonOptions {
    ariaLabel?: string;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    disabled?: boolean;
    icon?: Node | null;
    label?: string;
    onClick?: (event: MouseEvent) => void;
    pressed?: boolean;
    signal?: AbortSignal;
    size?: "md" | "xs";
    title?: string;
    variant?:
        | "danger"
        | "danger-solid"
        | "default"
        | "ghost"
        | "ghost-danger"
        | "primary"
        | "solid";
}

/** Contained flat card options accepted by `context.ui.components.createCard`. */
interface UiCardOptions {
    attrs?: Readonly<Record<string, string | null | undefined>>;
    children?: UiChildInput;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    footer?: UiChildInput;
    header?: UiChildInput;
    interactive?: boolean;
    padding?: "md" | "none" | "sm";
    selected?: boolean;
}

/** Single chip descriptor accepted by `context.ui.components.createChipList`. */
interface UiChipItem {
    active?: boolean;
    count?: number | null;
    id: string;
    label: string;
    removable?: boolean;
    removeLabel?: string;
    title?: string;
    tone?: "accent" | "danger" | "neutral" | "success" | "template" | "warn";
}

/** Chip list options accepted by `context.ui.components.createChipList`. */
interface UiChipListOptions {
    ariaLabel?: string;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    emptyLabel?: string;
    items?: ReadonlyArray<UiChipItem>;
    maxVisible?: number;
    onRemove?: (id: string, item: UiChipItem, event: Event) => void;
    onSelect?: (id: string, item: UiChipItem, event: Event) => void;
    signal?: AbortSignal;
}

/** Chip list handle returned by `context.ui.components.createChipList`. */
interface UiChipListHandle {
    root: HTMLElement;
    setItems: (nextItems: ReadonlyArray<UiChipItem>) => void;
}

/** Empty-state view options accepted by `context.ui.components.createEmptyState`. */
interface UiEmptyStateOptions {
    actions?: UiChildInput;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    compact?: boolean;
    description?: string;
    icon?: Node | null;
    title: string;
}

/** Labeled form field wrapper options accepted by `context.ui.components.createField`. */
interface UiFieldOptions {
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    control: HTMLElement | null;
    error?: string | null;
    hint?: string;
    id?: string;
    label: string;
}

/** Labeled form field handle returned by `context.ui.components.createField`. */
interface UiFieldHandle {
    errorNode: HTMLElement;
    labelNode: HTMLElement;
    root: HTMLElement;
    setError: (message: string | null) => void;
}

/** Archetype 5 Canonical Framed Card options accepted by `context.ui.components.createFramedCard`. */
interface UiFramedCardOptions {
    actions?: UiChildInput;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    body?: UiChildInput;
    chip?: string;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    embeddedInBlockCard?: boolean;
    footer?: UiChildInput;
}

/** Archetype 5 Canonical Framed Card handle returned by `context.ui.components.createFramedCard`. */
interface UiFramedCardHandle {
    actionsNode: HTMLElement;
    bodyNode: HTMLElement;
    chipNode: HTMLElement;
    footerNode: HTMLElement;
    headerNode: HTMLElement;
    root: HTMLElement;
    setChip: (label: string) => void;
    setFooter: (content: UiChildInput) => void;
}

/** Monochrome icon button options accepted by `context.ui.components.createIconButton`. */
interface UiIconButtonOptions {
    activeTab?: boolean;
    ariaLabel: string;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    disabled?: boolean;
    icon?: Node | null;
    onClick?: (event: MouseEvent) => void;
    pressed?: boolean;
    signal?: AbortSignal;
    size?: "md" | "sm";
    title?: string;
}

/** Single-line input options accepted by `context.ui.components.createInput`. */
interface UiInputOptions {
    ariaLabel?: string;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    disabled?: boolean;
    invalid?: boolean;
    mono?: boolean;
    onChange?: (value: string, event: Event) => void;
    onInput?: (value: string, event: Event) => void;
    placeholder?: string;
    readOnly?: boolean;
    signal?: AbortSignal;
    size?: "md" | "sm";
    title?: string;
    type?: "email" | "number" | "password" | "search" | "text" | "url";
    value?: string;
}

/** Single key-value metadata row accepted by `context.ui.components.createKeyValueList`. */
interface UiKeyValueItem {
    copyLabel?: string;
    copyValue?: string;
    label: string;
    mono?: boolean;
    onCopy?: (copyValue: string, item: UiKeyValueItem) => void;
    tabular?: boolean;
    title?: string;
    tone?: "accent" | "danger" | "neutral" | "success" | "warn";
    value: UiChildInput | number;
}

/** Key-value metadata list options accepted by `context.ui.components.createKeyValueList`. */
interface UiKeyValueListOptions {
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    compact?: boolean;
    items?: ReadonlyArray<UiKeyValueItem>;
    signal?: AbortSignal;
}

/** Key-value metadata list handle returned by `context.ui.components.createKeyValueList`. */
interface UiKeyValueListHandle {
    root: HTMLElement;
    setItems: (nextItems: ReadonlyArray<UiKeyValueItem>) => void;
}

/** Selectable list row options accepted by `context.ui.components.createListRow`. */
interface UiListRowOptions {
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    cursor?: boolean;
    disabled?: boolean;
    leading?: UiChildInput;
    onClick?: (event: MouseEvent) => void;
    selected?: boolean;
    signal?: AbortSignal;
    subtitle?: string;
    title: string;
    titleTooltip?: string;
    trailing?: UiChildInput;
}

/** Semantic tone options accepted by `context.ui.components.createProgressBar`. */
type UiProgressTone = "accent" | "danger" | "success" | "warn";

/** Progress bar options accepted by `context.ui.components.createProgressBar`. */
interface UiProgressBarOptions {
    ariaLabel?: string;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    label?: string;
    max?: number;
    tone?: UiProgressTone;
    value?: number | null;
}

/** Progress bar handle returned by `context.ui.components.createProgressBar`. */
interface UiProgressBarHandle {
    root: HTMLElement;
    setLabel: (label: string | null | undefined) => void;
    setTone: (tone: UiProgressTone) => void;
    setValue: (value: number | null | undefined, max?: number) => void;
}

/** Search input options accepted by `context.ui.components.createSearchInput`. */
interface UiSearchInputOptions {
    ariaLabel?: string;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    clearLabel?: string;
    debounceMs?: number;
    disabled?: boolean;
    onChange?: (value: string, event: Event) => void;
    onClear?: () => void;
    onInput?: (value: string, event: Event) => void;
    placeholder?: string;
    signal?: AbortSignal;
    size?: "md" | "sm";
    title?: string;
    value?: string;
}

/** Search input handle returned by `context.ui.components.createSearchInput`. */
interface UiSearchInputHandle {
    clearButton: HTMLButtonElement;
    dispose: () => void;
    focus: () => void;
    getValue: () => string;
    input: HTMLInputElement;
    root: HTMLElement;
    setValue: (value: string) => void;
}

/** Titled section options accepted by `context.ui.components.createSection`. */
interface UiSectionOptions {
    actions?: UiChildInput;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    children?: UiChildInput;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    description?: string;
    title?: string;
}

/** Titled section handle returned by `context.ui.components.createSection`. */
interface UiSectionHandle {
    bodyNode: HTMLElement;
    headerNode: HTMLElement;
    root: HTMLElement;
}

/** Single dropdown option entry accepted by `context.ui.components.createSelect`. */
interface UiSelectOption {
    disabled?: boolean;
    label: string;
    value: string;
}

/** Dropdown select options accepted by `context.ui.components.createSelect`. */
interface UiSelectOptions {
    ariaLabel?: string;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    disabled?: boolean;
    invalid?: boolean;
    onChange?: (value: string, event: Event) => void;
    options: ReadonlyArray<UiSelectOption>;
    signal?: AbortSignal;
    size?: "md" | "sm";
    title?: string;
    value?: string;
}

/** Semantic tone options accepted by `context.ui.components.createStatusPill`. */
type UiStatusPillTone = "accent" | "danger" | "neutral" | "success" | "warn";

/** Status indicator pill options accepted by `context.ui.components.createStatusPill`. */
interface UiStatusPillOptions {
    ariaLabel?: string;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    count?: number | null;
    label: string;
    onClick?: (event: MouseEvent) => void;
    signal?: AbortSignal;
    title?: string;
    tone?: UiStatusPillTone;
}

/** Status indicator pill handle returned by `context.ui.components.createStatusPill`. */
interface UiStatusPillHandle {
    root: HTMLElement;
    setCount: (count: number | null | undefined) => void;
    setLabel: (label: string) => void;
    setTone: (tone: UiStatusPillTone) => void;
}

/** Polarity-aware surface container options accepted by `context.ui.components.createSurface`. */
interface UiSurfaceOptions {
    attrs?: Readonly<Record<string, string | null | undefined>>;
    children?: UiChildInput;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    plane?: "chrome" | "contained" | "surface" | "workspace";
}

/** Single tab descriptor accepted by `context.ui.components.createTabs`. */
interface UiTabItem {
    badge?: string;
    disabled?: boolean;
    icon?: Node | null;
    id: string;
    label: string;
}

/** Tab strip options accepted by `context.ui.components.createTabs`. */
interface UiTabsOptions {
    activeId?: string;
    ariaLabel?: string;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    onChange?: (id: string) => void;
    signal?: AbortSignal;
    tabs: ReadonlyArray<UiTabItem>;
    variant?: "segmented" | "tabs";
}

/** Tab strip handle returned by `context.ui.components.createTabs`. */
interface UiTabsHandle {
    dispose: () => void;
    getActiveId: () => string | null;
    root: HTMLElement;
    setActiveId: (id: string) => void;
}

/** Multiline textarea options accepted by `context.ui.components.createTextarea`. */
interface UiTextareaOptions {
    ariaLabel?: string;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    disabled?: boolean;
    invalid?: boolean;
    ltrCode?: boolean;
    mono?: boolean;
    onInput?: (value: string, event: Event) => void;
    placeholder?: string;
    readOnly?: boolean;
    rows?: number;
    signal?: AbortSignal;
    title?: string;
    value?: string;
}

/** Toggle switch options accepted by `context.ui.components.createToggle`. */
interface UiToggleOptions {
    ariaLabel?: string;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    checked?: boolean;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    description?: string;
    disabled?: boolean;
    label?: string;
    onChange?: (checked: boolean, event: MouseEvent) => void;
    signal?: AbortSignal;
}

/** Toggle switch handle returned by `context.ui.components.createToggle`. */
interface UiToggleHandle {
    button: HTMLButtonElement;
    isChecked: () => boolean;
    root: HTMLElement;
    setChecked: (checked: boolean) => void;
    setDisabled: (disabled: boolean) => void;
}

/** Horizontal toolbar options accepted by `context.ui.components.createToolbar`. */
interface UiToolbarOptions {
    attrs?: Readonly<Record<string, string | null | undefined>>;
    center?: UiChildInput;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    compact?: boolean;
    left?: UiChildInput;
    right?: UiChildInput;
}

/** Optional live settings store adapter accepted by `UiConfigFormOptions.bindSettings`. */
interface UiConfigFormBinding {
    bucket?: SettingsBucket;
    debounceMs?: number;
    global?: string | null;
    settings: {
        get?: (
            key?: string | null,
            options?: PluginSettingsReadOptions | null
        ) =>
            | Promise<Record<string, SettingsValue> | SettingsValue | undefined>
            | Record<string, SettingsValue>
            | SettingsValue
            | undefined;
        getAll?: (
            options?: PluginSettingsReadOptions | null
        ) => Promise<Record<string, SettingsValue>> | Record<string, SettingsValue>;
        set?: (
            key: string,
            value: SettingsValue,
            options?: PluginSettingsWriteOptions
        ) => Promise<unknown> | unknown;
        setBatch?: (
            entries: SettingsBatchEntry[] | Record<string, SettingsValue | null>,
            options?: PluginSettingsWriteOptions
        ) => Promise<unknown> | unknown;
        watch?: (
            callback: PluginSettingsWatchCallback,
            options?: PluginSettingsWatchOptions
        ) =>
            | (() => void)
            | { dispose: () => void }
            | Promise<(() => void) | { dispose: () => void }>
            | void;
    };
    view?: SettingsReadView;
}

/** Schema-driven configuration form options accepted by `context.ui.components.createConfigForm`. */
interface UiConfigFormOptions {
    activeSchema?: ActiveSchema | null;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    bindSettings?: UiConfigFormBinding | null;
    blockRule?: BlockRule | EntityRule | SubBlockRule | null;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    debounceMs?: number;
    directive?: string | null;
    disabled?: boolean;
    emptyState?: Node | string | null;
    fieldLabels?: Readonly<Record<string, string>> | null;
    fieldOrder?: ReadonlyArray<string> | null;
    onChange?: (
        values: Record<string, unknown>,
        changedField?: string,
        changedValue?: unknown
    ) => void;
    onReset?: (values: Record<string, unknown>, resetField?: string | null) => void;
    readOnly?: boolean;
    showResetButton?: boolean;
    signal?: AbortSignal;
    values?: Readonly<Record<string, unknown>> | null;
}

/** Schema-driven configuration form handle returned by `context.ui.components.createConfigForm`. */
interface UiConfigFormHandle {
    dispose: () => void;
    getValues: () => Record<string, unknown>;
    isValid: () => boolean;
    resetToDefaults: () => void;
    root: HTMLElement;
    setValues: (nextValues: Readonly<Record<string, unknown>> | null | undefined) => void;
    validate: () => Record<string, string>;
}

/** Responsive layout metrics returned by `UiVirtualGridHandle.getGridMetrics`. */
interface UiVirtualGridMetrics {
    columnCount: number;
    columnWidth: number;
    gap: number;
    itemHeight: number;
    rowCount: number;
    rowHeight: number;
}

/** Mutable layout options accepted by `UiVirtualGridHandle.setLayout`. */
interface UiVirtualGridLayoutOptions {
    gap?: number;
    itemHeight?: number | ((columnWidth: number) => number);
    itemWidth?: number;
    minColumnWidth?: number;
    overscanRows?: number;
}

/** Windowed virtual-scroll grid options accepted by `context.ui.components.createVirtualGrid`. */
interface UiVirtualGridOptions<T = unknown> {
    ariaLabel?: string;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    emptyState?: Node | string | null;
    gap?: number;
    itemHeight: number | ((columnWidth: number) => number);
    itemWidth?: number;
    items?: ReadonlyArray<T>;
    minColumnWidth?: number;
    onEvictItem?: (item: T, index: number, node: HTMLElement) => void;
    onMetricsChange?: (metrics: UiVirtualGridMetrics) => void;
    overscanRows?: number;
    renderItem: (item: T, index: number) => HTMLElement;
    signal?: AbortSignal;
}

/** Windowed virtual-scroll grid handle returned by `context.ui.components.createVirtualGrid`. */
interface UiVirtualGridHandle<T = unknown> {
    dispose: () => void;
    getGridMetrics: () => UiVirtualGridMetrics;
    getVisibleRange: () => UiVirtualListRange;
    refresh: () => void;
    root: HTMLElement;
    scrollToIndex: (index: number, align?: "auto" | "center" | "end" | "start") => void;
    setItems: (nextItems: ReadonlyArray<T>) => void;
    setLayout: (nextLayout: UiVirtualGridLayoutOptions) => void;
}

/** Visible inclusive row index range returned by `UiVirtualListHandle.getVisibleRange`. */
interface UiVirtualListRange {
    endIndex: number;
    startIndex: number;
}

/** Windowed virtual-scroll list options accepted by `context.ui.components.createVirtualList`. */
interface UiVirtualListOptions<T = unknown> {
    ariaLabel?: string;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    emptyState?: Node | string | null;
    itemHeight: number;
    items?: ReadonlyArray<T>;
    overscan?: number;
    renderItem: (item: T, index: number) => HTMLElement;
    signal?: AbortSignal;
}

/** Windowed virtual-scroll list handle returned by `context.ui.components.createVirtualList`. */
interface UiVirtualListHandle<T = unknown> {
    dispose: () => void;
    getVisibleRange: () => UiVirtualListRange;
    refresh: () => void;
    root: HTMLElement;
    scrollToIndex: (index: number, align?: "auto" | "center" | "end" | "start") => void;
    setItems: (nextItems: ReadonlyArray<T>) => void;
}

/** Normalized axis-aligned rectangle used for marquee hit testing. */
interface UiSelectionRect {
    bottom: number;
    height: number;
    left: number;
    right: number;
    top: number;
    width: number;
}

/** Mutable selection state managed by `context.ui.selection`. */
interface UiSelectionState {
    anchorId: string | null;
    cursorId: string | null;
    selectedIds: Set<string>;
}

/** Immutable drag state snapshot passed into `resolveDropTarget`. */
interface UiPointerDragSnapshot {
    items: ReadonlyArray<string>;
    mode: "copy" | "move";
    sourceZone: string | null;
}

/** Resolved drop destination descriptor returned by `resolveDropTarget`. */
interface UiResolvedDropTarget {
    element: Element | null;
    label?: string;
    scrollContainer?: HTMLElement | null;
    target: any;
}

/** Drop event payload delivered to `onDrop` when a pointer drag completes. */
interface UiPointerDropPayload {
    items: ReadonlyArray<string>;
    mode: "copy" | "move";
    sourceZone: string | null;
    target: any;
}

/** Configuration options for `context.ui.pointerDrag.createPointerDragController`. */
interface UiPointerDragOptions {
    documentObject: Document;
    enableCopyMode?: boolean;
    globalObject?: StratomiconGlobalObject | Record<string, any>;
    modeLabels?: { copy?: string; move?: string };
    now?: () => number;
    onDragStateChange?: (active: boolean) => void;
    onDrop: (payload: UiPointerDropPayload) => void;
    resolveDropTarget: (
        clientX: number,
        clientY: number,
        dragSnapshot: UiPointerDragSnapshot
    ) => UiResolvedDropTarget | null;
    showModeBadge?: boolean;
}

/** Lifecycle handle returned by `context.ui.pointerDrag.createPointerDragController`. */
interface UiPointerDragController {
    beginDrag: (
        event: PointerEvent,
        options: {
            items: ReadonlyArray<string>;
            label?: string;
            sourceElement?: HTMLElement | null;
            sourceZone?: string | null;
        }
    ) => void;
    cancel: () => void;
    dispose: () => void;
    isDragging: () => boolean;
    shouldSuppressClick: () => boolean;
}

/** Single action button option accepted by `UiOverlayService.choose`. */
interface UiOverlayChoiceOption {
    defaultFocus?: boolean;
    disabled?: boolean;
    id: string;
    label: string;
    variant?: "danger" | "default" | "primary";
}

/** Specification for a multi-action choice modal with optional batch apply-to-all toggle. */
interface UiOverlayChoiceSpec {
    applyToAllLabel?: string;
    choices: ReadonlyArray<UiOverlayChoiceOption>;
    lead?: string;
    message?: string;
    title: string;
    width?: "lg" | "md" | "sm";
}

/** Single keyboard shortcut row displayed in `UiOverlayService.showShortcutsModal`. */
interface UiOverlayShortcutItem {
    description: string;
    keys: ReadonlyArray<string>;
    note?: string;
}

/** Grouped keyboard shortcut section displayed in `UiOverlayService.showShortcutsModal`. */
interface UiOverlayShortcutSection {
    items: ReadonlyArray<UiOverlayShortcutItem>;
    title: string;
}

/** Dependencies passed to `context.ui.overlays.createOverlayService`. */
interface UiOverlayServiceOptions {
    documentObject: Document;
    globalObject?: StratomiconGlobalObject | Record<string, any>;
    shell?: Partial<ShellPluginApi> | null;
}

/** Unified overlay controller returned by `context.ui.overlays.createOverlayService`. */
interface UiOverlayService {
    choose: (
        spec: UiOverlayChoiceSpec
    ) => Promise<{ actionId: string; applyToAll: boolean } | null>;
    closeAll: () => void;
    closePopover: () => void;
    confirm: (spec: ShellDialogSpec) => Promise<boolean>;
    dispose: () => void;
    isModalOpen: () => boolean;
    isPopoverOpen: () => boolean;
    prompt: (spec: ShellPromptSpec) => Promise<string | null>;
    showCustomModal: (spec: ShellDialogSpec) => { close: () => void };
    showPopover: (spec: ShellPopoverSpec) => { close: () => void };
    showShortcutsModal: (
        title: string,
        sections: ReadonlyArray<UiOverlayShortcutSection>
    ) => { close: () => void };
}

/** Declarative shortcut binding accepted by `context.ui.shortcuts.createShortcutManager`. */
interface UiShortcutBinding {
    action: (event: KeyboardEvent) => void;
    allowInInput?: boolean;
    combo: string;
    description?: string;
    note?: string;
    section?: string;
    when?: (event: KeyboardEvent) => boolean;
}

/** Configuration options for `context.ui.shortcuts.createShortcutManager`. */
interface UiShortcutManagerOptions {
    bindings: ReadonlyArray<UiShortcutBinding>;
    guardOverlays?: boolean;
    ignoreWhenHidden?: boolean;
    isActive?: () => boolean;
    isSuspended?: () => boolean;
    shell?: Pick<ShellPluginApi, "isContextMenuOpen" | "isModalOpen"> | null;
}

/** Attached keyboard shortcut dispatcher returned by `context.ui.shortcuts.createShortcutManager`. */
interface UiShortcutManager {
    attach: (documentObject: Document, signal?: AbortSignal | null) => void;
    getSections: () => UiOverlayShortcutSection[];
    handleKeyDown: (event: KeyboardEvent) => boolean;
}

/** Composable safe-DOM `STRAT-UI` component builders exposed at `context.ui.components`. */
interface StratomiconUiComponentsApi {
    createBadge: (documentObject: Document, options: UiBadgeOptions) => HTMLElement;
    createBanner: (documentObject: Document, options: UiBannerOptions) => HTMLElement;
    createButton: (documentObject: Document, options: UiButtonOptions) => HTMLButtonElement;
    createCard: (documentObject: Document, options?: UiCardOptions) => HTMLElement;
    createChipList: (documentObject: Document, options?: UiChipListOptions) => UiChipListHandle;
    createConfigForm: (
        documentObject: Document,
        options?: UiConfigFormOptions
    ) => UiConfigFormHandle;
    createEmptyState: (documentObject: Document, options: UiEmptyStateOptions) => HTMLElement;
    createField: (documentObject: Document, options: UiFieldOptions) => UiFieldHandle;
    createFramedCard: (
        documentObject: Document,
        options?: UiFramedCardOptions
    ) => UiFramedCardHandle;
    createIconButton: (documentObject: Document, options: UiIconButtonOptions) => HTMLButtonElement;
    createInput: (documentObject: Document, options?: UiInputOptions) => HTMLInputElement;
    createKeyValueList: (
        documentObject: Document,
        options?: UiKeyValueListOptions
    ) => UiKeyValueListHandle;
    createListRow: (documentObject: Document, options: UiListRowOptions) => HTMLElement;
    createProgressBar: (documentObject: Document, options?: UiProgressBarOptions) => UiProgressBarHandle;
    createSearchInput: (
        documentObject: Document,
        options?: UiSearchInputOptions
    ) => UiSearchInputHandle;
    createSection: (documentObject: Document, options: UiSectionOptions) => UiSectionHandle;
    createSelect: (documentObject: Document, options: UiSelectOptions) => HTMLSelectElement;
    createStatusPill: (
        documentObject: Document,
        options: UiStatusPillOptions
    ) => UiStatusPillHandle;
    createSurface: (documentObject: Document, options?: UiSurfaceOptions) => HTMLElement;
    createTabs: (documentObject: Document, options: UiTabsOptions) => UiTabsHandle;
    createTextarea: (documentObject: Document, options?: UiTextareaOptions) => HTMLTextAreaElement;
    createToggle: (documentObject: Document, options: UiToggleOptions) => UiToggleHandle;
    createToolbar: (documentObject: Document, options?: UiToolbarOptions) => HTMLElement;
    createVirtualGrid: <T = unknown>(
        documentObject: Document,
        options: UiVirtualGridOptions<T>
    ) => UiVirtualGridHandle<T>;
    createVirtualList: <T = unknown>(
        documentObject: Document,
        options: UiVirtualListOptions<T>
    ) => UiVirtualListHandle<T>;
}

/** Safe DOM, SVG, class composition, keyboard badge, and layout helpers exposed at `context.ui.dom`. */
interface StratomiconUiDomApi {
    readonly SVG_NAMESPACE: string;
    appendChildren: (documentObject: Document, parent: ParentNode, children: UiChildInput) => void;
    clampNumber: (value: number, minimum: number, maximum: number) => number;
    composeClasses: (
        ...inputs: Array<string | ReadonlyArray<string | false | null | undefined> | false | null | undefined>
    ) => string;
    createElement: (
        documentObject: Document,
        tagName: string,
        options?: UiElementOptions | null
    ) => HTMLElement;
    createKbdBadge: (documentObject: Document, keyLabel: string) => HTMLElement;
    createSvgIcon: (
        documentObject: Document,
        shapes: ReadonlyArray<readonly [string, Readonly<Record<string, string>> | null | undefined]>,
        options?: UiSvgIconOptions | null
    ) => Element;
    isEditableTarget: (target: unknown) => boolean;
    preserveScrollPosition: <T>(
        target: ParentNode | Element | null | undefined,
        mutate: () => T,
        options?: UiPreserveScrollOptions | null
    ) => T | undefined;
    readBoundingRect: (element: Element | null | undefined) => UiBoundingRect | null;
    replaceChildrenSafe: (
        documentObject: Document,
        parent: ParentNode,
        children: UiChildInput,
        options?: UiReplaceChildrenOptions | null
    ) => void;
    createDisposableScope: (parentSignal?: AbortSignal | null) => Readonly<UiDisposableScope>;
    defineNomElement: (
        tagName: string,
        spec: UiNomElementSpec,
        globalObject?: StratomiconGlobalObject | Record<string, any>
    ) => boolean;
    formatByteSize: (rawBytes: unknown) => string;
    observeTileVisibility: (
        target: EventTarget | null | undefined,
        options?: UiTileVisibilityOptions
    ) => Readonly<UiTileVisibilityHandle>;
    patchNomBlockFields: (
        block: NomBlock,
        fieldUpdates: Readonly<Record<string, unknown>>
    ) => NomBlock;
    splitVaultPath: (rawRelativePath: unknown) => Readonly<UiVaultPathParts>;
}

/** Overlay controller factory exposed at `context.ui.overlays`. */
interface StratomiconUiOverlaysApi {
    createOverlayService: (options: UiOverlayServiceOptions) => UiOverlayService;
}

/** Pointer drag controller factory exposed at `context.ui.pointerDrag`. */
interface StratomiconUiPointerDragApi {
    createPointerDragController: (options: UiPointerDragOptions) => UiPointerDragController;
}

/** Multi-selection and marquee helpers exposed at `context.ui.selection`. */
interface StratomiconUiSelectionApi {
    clearSelection: (state: UiSelectionState, options?: { keepCursor?: boolean }) => void;
    computeNormalizedRect: (
        startX: number,
        startY: number,
        currentX: number,
        currentY: number
    ) => UiSelectionRect;
    createSelectionState: () => UiSelectionState;
    getSelectedIds: (
        state: UiSelectionState,
        visibleIds?: ReadonlyArray<string> | null
    ) => string[];
    moveCursor: (
        state: UiSelectionState,
        visibleIds: ReadonlyArray<string>,
        delta: number,
        options?: { extend?: boolean; preserveSelection?: boolean }
    ) => string | null;
    reconcileSelection: (state: UiSelectionState, visibleIds: ReadonlyArray<string>) => void;
    selectAll: (state: UiSelectionState, visibleIds: ReadonlyArray<string>) => void;
    selectByMarqueeRect: (
        state: UiSelectionState,
        itemRects: ReadonlyArray<{
            id: string;
            rect: { bottom: number; left: number; right: number; top: number };
        }>,
        marqueeRect: { bottom: number; left: number; right: number; top: number },
        options?: boolean | { additive?: boolean; baseSelectedIds?: Iterable<string> | null }
    ) => void;
    selectRange: (
        state: UiSelectionState,
        visibleIds: ReadonlyArray<string>,
        targetId: string,
        additive: boolean
    ) => void;
    selectSingle: (state: UiSelectionState, id: string) => void;
    toggleItem: (state: UiSelectionState, id: string) => void;
}

/** Keyboard shortcut helpers exposed at `context.ui.shortcuts`. */
interface StratomiconUiShortcutsApi {
    buildShortcutSections: (
        bindings: ReadonlyArray<UiShortcutBinding>
    ) => UiOverlayShortcutSection[];
    createShortcutManager: (options: UiShortcutManagerOptions) => UiShortcutManager;
    formatShortcutKey: (keyName: string) => string;
}

/** `STRAT-UI` theme token catalog, z-index tiers, live token readers, and style scoping exposed at `context.ui.theme`. */
interface StratomiconUiThemeApi {
    readonly UI_TOKENS: Readonly<UiThemeTokenMap>;
    readonly UI_Z_INDEX: Readonly<UiZIndexTiers>;
    createStyleScope: (prefix: string) => Readonly<UiStyleScope>;
    getActiveTheme: (documentObject: Document | null | undefined) => "dark" | "light";
    readThemeSnapshot: (
        documentObject: Document | null | undefined,
        globalObject?: StratomiconGlobalObject | Record<string, any>
    ) => Readonly<UiThemeSnapshot>;
    readToken: (
        documentObject: Document | null | undefined,
        tokenKeyOrVar: string,
        globalObject?: StratomiconGlobalObject | Record<string, any>
    ) => string;
    tokenVar: (tokenKeyOrVar: string) => string;
}

/** Deeply frozen built-in UI kit namespace exposed on plugin contexts as `context.ui`. */
interface StratomiconUiApi {
    readonly components: Readonly<StratomiconUiComponentsApi>;
    readonly dom: Readonly<StratomiconUiDomApi>;
    readonly overlays: Readonly<StratomiconUiOverlaysApi>;
    readonly pointerDrag: Readonly<StratomiconUiPointerDragApi>;
    readonly selection: Readonly<StratomiconUiSelectionApi>;
    readonly shortcuts: Readonly<StratomiconUiShortcutsApi>;
    readonly theme: Readonly<StratomiconUiThemeApi>;
    readonly version: string;
}

/** Minimal Tauri v2 `core` bridge contract exposed on `window.__TAURI__`. */
interface TauriCoreBridge {
    invoke: (command: string, payload?: Record<string, unknown>) => Promise<unknown>;
}

/** Minimal Tauri v2 `event` bridge contract exposed on `window.__TAURI__`. */
interface TauriEventBridge {
    listen: (
        channel: string,
        handler: (event: unknown) => void
    ) => Promise<() => void> | (() => void);
}

/** Minimal Tauri v2 global runtime bridge injected into WebViews. */
interface TauriGlobal {
    core?: TauriCoreBridge;
    event?: TauriEventBridge;
}

/** Host global/window shape accepted by transport and App Shell adapters. */
interface StratomiconGlobalObject {
    Blob?: typeof Blob;
    IntersectionObserver?: typeof IntersectionObserver;
    ResizeObserver?: typeof ResizeObserver;
    STRATOMICON_API_URL?: string;
    URL?: typeof URL;
    __TAURI__?: TauriGlobal;
    __TAURI_INTERNALS__?: Record<string, unknown>;
    addEventListener?: Window["addEventListener"];
    atob?: typeof atob;
    clearInterval?: typeof clearInterval;
    clearTimeout?: typeof clearTimeout;
    customElements?: CustomElementRegistry;
    document?: Document;
    fetch?: typeof fetch;
    innerHeight?: number;
    innerWidth?: number;
    location?: Location;
    navigator?: Navigator;
    open?: Window["open"];
    removeEventListener?: Window["removeEventListener"];
    setInterval?: typeof setInterval;
    setTimeout?: typeof setTimeout;
    [key: string]: unknown;
}

/** Augment global `Window` with optional Stratomicon and Tauri v2 bridge properties. */
interface Window {
    STRATOMICON_API_URL?: string;
    __TAURI__?: TauriGlobal;
    __TAURI_INTERNALS__?: Record<string, unknown>;
}

/** Observable SQLite index consistency state token. */
type IndexHealthStatus = "current" | "degraded" | "dirty" | "rebuilding";

/** Detailed observable SQLite index consistency report DTO. */
interface IndexHealthSnapshot {
    dirtyPaths: string[];
    dirtyPrefixes: string[];
    fullRebuildRequired: boolean;
    lastError: string | null;
    recoveryRequired: boolean;
    revision: number;
    status: IndexHealthStatus;
}

/** Aggregate rule-blind SQLite index statistics DTO. */
interface IndexStats {
    blockCount: number;
    brokenLinkCount: number;
    entityCount: number;
    entityCountsByDirective: Record<string, number>;
    indexStatus?: IndexHealthStatus;
    linkCount: number;
}

/** Aggregated lock wait/hold latency statistics DTO. */
interface LockStats {
    avgHoldMs: number;
    avgWaitMs: number;
    count: number;
    maxHoldMs: number;
    maxWaitMs: number;
    p50HoldMs: number;
    p50WaitMs: number;
    p95HoldMs: number;
    p95WaitMs: number;
    p99HoldMs: number;
    p99WaitMs: number;
    sampleCount: number;
    totalHoldMs: number;
    totalWaitMs: number;
    waitOver20msCount: number;
    waitOver20msRatio: number;
    waitOver5msCount: number;
    waitOver5msRatio: number;
}

/** Per-operation lock wait/hold latency summary DTO. */
interface LockOperationStats extends LockStats {
    accessKind: "read" | "write" | string;
    operation: string;
}

/** Point-in-time `CoreBridge` lock telemetry snapshot DTO. */
interface LockTelemetrySnapshot {
    operationWindowCapacity: number;
    operations: LockOperationStats[];
    overall: LockStats;
    parallelReads?: LockStats;
    reads: LockStats;
    windowCapacity: number;
    writerLockedReads?: LockStats;
    writes: LockStats;
}

/** Captured native Stratomicon main-window screenshot returned by `captureWindowScreenshot`. */
interface WindowScreenshotCapture {
    height: number;
    pngBase64: string;
    scaleFactor: number;
    width: number;
}

/** Native OS dialog, external opener, and desktop watcher capabilities DTO. */
interface PlatformCapabilities {
    externalOpenSupported: boolean;
    fileChooserSupported: boolean;
    folderPickerSupported: boolean;
    iosArchitectedUntested: boolean;
    platform: string;
    revealInExplorerSupported: boolean;
    vaultWatcherSupported?: boolean;
}

/** Optional abort parameters accepted by bounded byte-range transport readers. */
interface TransportByteRangeOptions {
    signal?: AbortSignal | null;
}

/** Bounded byte-range slice returned by `readVaultFileRange` and `readSystemFileRange`. */
interface TransportByteRangeResult {
    bytes: Uint8Array;
    totalBytes: number | null;
}

/** High-level vault snapshot DTO returned when opening or switching a vault. */
interface VaultSnapshot {
    entities: EntitySummary[];
    files: VaultFileEntry[];
    folders: string[];
    indexHealth?: IndexHealthSnapshot | null;
    stats: IndexStats;
    vaultPath: string;
}

/** Native OS file dialog filter group. */
interface FilePickerFilter {
    extensions: string[];
    name: string;
}

/** Options accepted by native OS file open and save dialogs. */
interface FilePickerOptions {
    defaultFileName?: string | null;
    filters?: FilePickerFilter[];
    initialPath?: string | null;
    title?: string | null;
}

/** Capability-scoped transport proxy exposed to UI plugins and file-handler Web Components. */
interface ScopedPluginTransport {
    appendBlock?: (request: AppendBlockRequest) => Promise<EntityMutationResult>;
    beginChangeGroup?: (request: BeginChangeGroupRequest) => Promise<ChangeGroupSummary>;
    captureWindowScreenshot?: () => Promise<WindowScreenshotCapture>;
    call: (command: string, argumentsObject?: Record<string, unknown>) => Promise<unknown>;
    cancelChangeGroup?: (
        changeGroupId: string,
        reason?: string | null
    ) => Promise<ChangeGroupSummary>;
    configureWebdavSync?: (request: ConfigureWebDavSyncRequest) => Promise<WebDavSyncConfig>;
    createBinaryVaultFile?: (relativePath: string, bytesBase64: string) => Promise<VaultFileEntry>;
    createEntity?: (request: CreateEntityRequest) => Promise<EntityDetail>;
    createFolder?: (relativePath: string) => Promise<string[]>;
    createRawTextFile?: (relativePath: string, content?: string) => Promise<RawTextFileDetail>;
    deleteBlock?: (request: DeleteBlockRequest) => Promise<EntityMutationResult>;
    deleteEntity?: (
        entityId: string,
        expectedRevision?: string | null,
        changeGroupId?: string | null
    ) => Promise<IndexStats>;
    finishChangeGroup?: (changeGroupId: string) => Promise<ChangeGroupSummary>;
    getActiveSchema?: () => Promise<ActiveSchema>;
    getChangeGroup?: (changeGroupId: string) => Promise<ChangeGroupSummary>;
    getEntity?: (entityId: string) => Promise<EntityDetail>;
    getHistorySnapshot?: (entryId: string) => Promise<HistorySnapshot>;
    getIndexHealth?: () => Promise<IndexHealthSnapshot>;
    getLinkGraph?: (request?: LinkGraphRequest) => Promise<LinkGraph>;
    getSyncConflict?: (conflictId: string) => Promise<SyncConflictDetail>;
    getSyncRulesFor?: (relativePath: string) => Promise<ResolvedSyncRules>;
    getSyncStatus?: () => Promise<SyncStatus>;
    getVaultSnapshot?: () => Promise<VaultSnapshot>;
    getWebdavSyncConfig?: () => Promise<WebDavSyncConfig>;
    hasEventStream?: boolean;
    insertBlockAfter?: (request: InsertBlockAfterRequest) => Promise<EntityMutationResult>;
    invokePluginCommand: (
        pluginId: string,
        command: string,
        payload?: Record<string, unknown>
    ) => Promise<unknown>;
    kind: "http" | "tauri" | string;
    listDocumentHistory?: (request?: ListDocumentHistoryRequest) => Promise<DocumentHistoryList>;
    listEntities?: (filter?: EntityFilter) => Promise<EntitySummary[]>;
    listEntitiesPage?: (filter?: EntityFilter) => Promise<EntityPage>;
    listFolders?: () => Promise<string[]>;
    listPlugins?: () => Promise<PluginDescriptor[]>;
    listSyncConflicts?: () => Promise<SyncConflictReport[]>;
    listVaultFiles?: () => Promise<VaultFileEntry[]>;
    listVaultFilesPage?: (filter?: VaultFileFilter) => Promise<VaultFilePage>;
    moveBlock?: (request: MoveBlockRequest) => Promise<EntityMutationResult>;
    moveEntity?: (
        entityId: string,
        newRelativePath: string,
        expectedRevision?: string | null,
        changeGroupId?: string | null
    ) => Promise<EntityDetail>;
    openFileExternally?: (relativePath: string) => Promise<null>;
    openVaultFile?: (relativePath: string, mimeType?: string | null) => Promise<OpenedVaultFile>;
    pluginBatchUpdateVaultFileTags: (
        pluginId: string,
        relativePaths: string[],
        addTags?: string[],
        removeTags?: string[]
    ) => Promise<BatchUpdateVaultFileTagsResult>;
    pluginClearLogs: (pluginId: string) => Promise<LogSnapshot>;
    pluginClearWorkspaceState?: (
        pluginId: string,
        expectedVaultEpoch?: number | null
    ) => Promise<WorkspaceStateMutation>;
    pluginCopyFolder: (
        pluginId: string,
        sourceRelativePath: string,
        targetRelativePath: string
    ) => Promise<CopiedFolder>;
    pluginCopyVaultFile: (
        pluginId: string,
        sourceRelativePath: string,
        targetRelativePath: string
    ) => Promise<VaultFileEntry>;
    pluginCreateBinaryVaultFile?: (
        pluginId: string,
        relativePath: string,
        bytesBase64?: string
    ) => Promise<VaultFileEntry>;
    pluginCreateRawTextFile: (
        pluginId: string,
        relativePath: string,
        content?: string
    ) => Promise<RawTextFileDetail>;
    pluginDeleteFolder: (
        pluginId: string,
        relativePath: string,
        recursive?: boolean
    ) => Promise<DeletedFolder>;
    pluginDeleteVaultFile: (
        pluginId: string,
        relativePath: string,
        expectedRevision?: string | null
    ) => Promise<IndexStats>;
    pluginGetLockTelemetry?: (pluginId: string) => Promise<LockTelemetrySnapshot>;
    pluginGetLogs: (pluginId: string) => Promise<LogSnapshot>;
    pluginGetLogsSince?: (pluginId: string, afterSeq?: number) => Promise<LogDeltaSnapshot>;
    pluginGetSyncRulesFor: (pluginId: string, relativePath: string) => Promise<ResolvedSyncRules>;
    pluginGetSystemThumbnail?: (
        pluginId: string,
        path: string,
        size?: ThumbnailSizeBucket,
        preserveAnimation?: boolean
    ) => Promise<ThumbnailResolution>;
    pluginGetVaultFileTags: (
        pluginId: string,
        relativePath: string
    ) => Promise<VaultFileTagDetail>;
    pluginGetVaultThumbnail?: (
        pluginId: string,
        relativePath: string,
        size?: ThumbnailSizeBucket
    ) => Promise<ThumbnailResolution>;
    pluginGetWorkspaceState?: (pluginId: string) => Promise<WorkspaceStateEntry | null>;
    pluginImportVaultFile?: (
        pluginId: string,
        sourcePath: string,
        targetRelativePath: string
    ) => Promise<VaultFileEntry>;
    pluginInspectSystemFilePreview?: (pluginId: string, path: string) => Promise<FilePreview>;
    pluginInspectVaultFilePreview?: (
        pluginId: string,
        relativePath: string
    ) => Promise<FilePreview>;
    pluginListLogFiles?: (pluginId: string) => Promise<LogFileSummary[]>;
    pluginListVaultFileTags: (
        pluginId: string,
        filter?: VaultFileTagFilter
    ) => Promise<VaultFileTagsListing>;
    pluginLogBatch?: (
        pluginId: string,
        entries: PluginLogBatchEntry[]
    ) => Promise<LogBatchRecordResponse>;
    pluginLogEvent: (
        pluginId: string,
        level: string,
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
    pluginMoveFolder: (
        pluginId: string,
        oldRelativePath: string,
        newRelativePath: string
    ) => Promise<RenamedFolder>;
    pluginMoveVaultFile: (
        pluginId: string,
        oldRelativePath: string,
        newRelativePath: string,
        expectedRevision?: string | null
    ) => Promise<MovedVaultFile>;
    pluginProbeVaultMedia: (
        pluginId: string,
        relativePath: string
    ) => Promise<MediaProbeReport>;
    pluginReadLogFile?: (pluginId: string, fileName: string) => Promise<LogFileContent>;
    pluginReadVaultFileBase64: (pluginId: string, relativePath: string) => Promise<VaultBinaryFile>;
    pluginRenameFolder: (
        pluginId: string,
        oldRelativePath: string,
        newName: string
    ) => Promise<RenamedFolder>;
    pluginResetLockTelemetry?: (pluginId: string) => Promise<LockTelemetrySnapshot>;
    pluginResolveSystemFileOpen?: (
        pluginId: string,
        path: string,
        mimeType?: string | null,
        siblings?: string[] | null
    ) => Promise<ResolvedSystemFileOpen>;
    pluginResolveSystemThumbnailToken?: (
        pluginId: string,
        path: string,
        size?: ThumbnailSizeBucket,
        preserveAnimation?: boolean
    ) => Promise<ResolvedSystemThumbnailToken>;
    pluginRevealLogsDirectory?: (pluginId: string) => Promise<null>;
    pluginSaveRawTextFile: (
        pluginId: string,
        relativePath: string,
        content: string,
        expectedRevision: string
    ) => Promise<RawTextFileDetail>;
    pluginSaveWorkspaceState?: (
        pluginId: string,
        version: number,
        data: unknown,
        expectedVaultEpoch?: number | null,
        requestOptions?: { keepalive?: boolean } | null
    ) => Promise<WorkspaceStateMutation>;
    pluginSetVaultFileTags: (
        pluginId: string,
        relativePath: string,
        tags: string[]
    ) => Promise<VaultFileTagDetail>;
    pluginSettingsGet: (request: PluginSettingsGetRequest) => Promise<SettingsReadResult>;
    pluginSettingsRemove: (
        request: PluginSettingsRemoveRequest
    ) => Promise<SettingsScopeSnapshot>;
    pluginSettingsSet: (request: PluginSettingsSetRequest) => Promise<SettingsScopeSnapshot>;
    pluginSettingsSetBatch: (
        request: PluginSettingsSetBatchRequest
    ) => Promise<SettingsScopeSnapshot>;
    probeVaultMedia?: (relativePath: string) => Promise<MediaProbeReport>;
    queryVault?: (query?: VaultQuery) => Promise<QueryResult>;
    readVaultFileBase64?: (relativePath: string) => Promise<VaultBinaryFile>;
    readVaultFileRange?: (
        relativePath: string,
        start: number,
        end: number,
        options?: TransportByteRangeOptions | null
    ) => Promise<TransportByteRangeResult | null>;
    removeEntityField?: (request: RemoveEntityFieldRequest) => Promise<EntityMutationResult>;
    resolvePluginAssetUrl: (pluginId: string, assetPath: string) => string | null;
    resolveSyncConflict?: (
        request: ResolveSyncConflictRequest
    ) => Promise<ResolveSyncConflictResult>;
    resolveVaultFileUrl?: (relativePath: string) => string | null;
    resolveVaultMediaUrl?: (relativePath: string) => string | null | Promise<string | null>;
    resolveVaultThumbnailUrl?: (
        bucket: ThumbnailSizeBucket,
        relativePath: string
    ) => string | null;
    restoreDocumentVersion?: (
        request: RestoreDocumentVersionRequest
    ) => Promise<RestoreDocumentVersionResult>;
    revealFileInExplorer?: (relativePath: string) => Promise<null>;
    saveEntity?: (
        file: NomFile,
        expectedRevision: string,
        changeGroupId?: string | null
    ) => Promise<EntityDetail>;
    saveRawNom?: (
        entityId: string,
        rawSource: string,
        expectedRevision: string,
        changeGroupId?: string | null
    ) => Promise<EntityDetail>;
    saveRawNomFile?: (
        relativePath: string,
        rawSource: string,
        expectedRevision: string
    ) => Promise<RawNomSaveResult>;
    saveRawTextFile?: (
        relativePath: string,
        content: string,
        expectedRevision: string
    ) => Promise<RawTextFileDetail>;
    setEntityField?: (request: SetEntityFieldRequest) => Promise<EntityMutationResult>;
    testWebdavConnection?: (
        request?: TestWebDavConnectionRequest
    ) => Promise<WebDavConnectionTestResult>;
    triggerSync?: () => Promise<SyncCycleSummary>;
    updateBlock?: (request: UpdateBlockRequest) => Promise<EntityMutationResult>;
    validateRawNom?: (
        rawSource: string,
        relativePath?: string | null
    ) => Promise<RawNomValidation>;
}

/** Physical storage bucket for unified settings persistence (`device`, `vault_local`, or `vault_shared`). */
type SettingsBucket = "device" | "vault_local" | "vault_shared";

/** Read view selector across merged effective settings or a specific storage bucket. */
type SettingsReadView = "device" | "effective" | "vault_local" | "vault_shared";

/** Settings scope selector targeting a Global Store domain (`"global"`) or Plugin namespace (`"plugin"`). */
interface SettingsScope {
    kind: "global" | "plugin";
    name: string;
}

/** Supported unified settings value (JSON-compatible scalar, array, or record). */
type SettingsValue =
    | boolean
    | number
    | string
    | SettingsValue[]
    | { [key: string]: SettingsValue };

/** Single set or remove entry inside a batch settings mutation request. */
interface SettingsBatchEntry {
    key: string;
    remove?: boolean | null;
    value?: SettingsValue | null;
}

/** Single-key or full-scope read result returned by `settingsGet` and `pluginSettingsGet`. */
interface SettingsReadResult {
    entries: Record<string, SettingsValue>;
    value: SettingsValue | null;
    view: SettingsReadView;
}

/** Mutated scope snapshot returned after writing, removing, or resetting settings. */
interface SettingsScopeSnapshot {
    bucket: SettingsBucket;
    bucketEntries: Record<string, SettingsValue>;
    effectiveEntries: Record<string, SettingsValue>;
    scope: SettingsScope;
}

/** Plugin-scoped request DTO for reading one key or a full scope via `pluginSettingsGet`. */
interface PluginSettingsGetRequest {
    key?: string | null;
    pluginId?: string;
    scope: SettingsScope;
    view?: SettingsReadView | null;
}

/** Plugin-scoped request DTO for setting one key via `pluginSettingsSet`. */
interface PluginSettingsSetRequest {
    bucket: SettingsBucket;
    expectedVaultEpoch?: number | null;
    key: string;
    pluginId?: string;
    scope: SettingsScope;
    value: SettingsValue;
}

/** Plugin-scoped request DTO for applying an atomic batch via `pluginSettingsSetBatch`. */
interface PluginSettingsSetBatchRequest {
    bucket: SettingsBucket;
    entries: SettingsBatchEntry[];
    expectedVaultEpoch?: number | null;
    pluginId?: string;
    scope: SettingsScope;
}

/** Plugin-scoped request DTO for removing one key via `pluginSettingsRemove`. */
interface PluginSettingsRemoveRequest {
    bucket: SettingsBucket;
    expectedVaultEpoch?: number | null;
    key: string;
    pluginId?: string;
    scope: SettingsScope;
}

/** Declarative `STRAT-PLUGIN 0.5.0` settings section and storage bucket declaration from `plugin.nom`. */
interface ConfigSectionSpec {
    autoForm?: boolean;
    description: string | null;
    section: string;
    settingsOrder?: number | null;
    settingsTitle?: string | null;
    storageBucket: SettingsBucket;
}

/** Declarative `STRAT-RULESET 0.5.0` `.nom` file reference from `plugin.nom`. */
interface RulesetDeclSpec {
    path: string;
}

/** Declarative zero-code `.nom` view file reference from `plugin.nom` (`STRAT-PLUGIN 0.4.0`). */
interface ViewDeclSpec {
    path: string;
}

/** Layer 1 argument token preserved for declarative `set_entity_field` actions. */
interface DeclarativeFieldToken {
    kind: "bare" | "quoted";
    value: string;
}

/** Declarative base filter predicate inside a zero-code `.nom` view source. */
interface DeclarativeViewFilterSpec {
    blockDirective?: string | null;
    caseSensitive: boolean;
    field: string;
    op: string;
    value?: boolean | number | string | null;
    values: Array<boolean | number | string>;
}

/** Declarative default sort clause inside a zero-code `.nom` view source. */
interface DeclarativeViewSortSpec {
    blockDirective?: string | null;
    by: string;
    direction: "asc" | "desc";
    field?: string | null;
}

/** Declarative query source specification compiled into a `VaultQuery`. */
interface DeclarativeViewSourceSpec {
    blockType?: string | null;
    entityType?: string | null;
    filters: DeclarativeViewFilterSpec[];
    pathPrefix?: string | null;
    sorts: DeclarativeViewSortSpec[];
    target: "entities" | "blocks";
}

/** Declarative column or card field projection specification. */
interface DeclarativeViewColumnSpec {
    blockDirective?: string | null;
    field: string;
    label: string;
    renderer: "text" | "badge" | "date" | "link" | "boolean" | "number";
    sortable: boolean;
}

/** Allowlisted declarative action (`open_entity`, `create_entity`, or `set_entity_field`). */
interface DeclarativeViewActionSpec {
    entityType?: string | null;
    field?: string | null;
    kind: "open_entity" | "create_entity" | "set_entity_field";
    label: string;
    targetFolder?: string | null;
    template?: string | null;
    value?: DeclarativeFieldToken | null;
}

/** Non-crashing validation diagnostic recorded when a packaged `view_file` fails validation. */
interface DeclarativeViewDiagnostic {
    code: string;
    line?: number | null;
    message: string;
    path: string;
}

/** Validated parsed representation of a declarative `NOM Base 1.0.0` `view` entity file. */
interface DeclarativeViewSpec {
    actions: DeclarativeViewActionSpec[];
    columns: DeclarativeViewColumnSpec[];
    description: string;
    entityId: string;
    groupBy?: string | null;
    groupOrder: string[];
    icon?: string | null;
    id: string;
    order: number;
    pageSize: number;
    source: DeclarativeViewSourceSpec;
    title: string;
    viewSpec: string;
    viewType: "table" | "list" | "board";
}

/** Window instance cardinality declared on a `region window` slot (`STRAT-PLUGIN 0.4.0`). */
type TileWindowMode = "multi" | "single";

/** Declarative Tile Shell UI slot contribution from `plugin.nom` (`STRAT-PLUGIN 0.4.0`). */
interface UiSlotSpec {
    capabilities: string[];
    default: boolean;
    entry?: string | null;
    icon: string | null;
    id: string;
    minHeight: number | null;
    minWidth: number | null;
    order: number;
    placement: "bottom" | "none" | "top";
    region: "ribbon_action" | "settings" | "top_bar" | "window" | string;
    styles?: string | null;
    tagName: string | null;
    title: string;
    windowMode: TileWindowMode;
}

/** Optional vanilla JS UI entry specification from `plugin.nom`. */
interface UiSpec {
    entry: string;
    styles: string | null;
    tagName: string | null;
}

/** Declarative `.nom` Top-Level Block Web Component handler from `plugin.nom`. */
interface BlockHandlerSpec {
    appliesTo: string[];
    directive: string;
    priority: number;
    tagName: string;
}

/** Declarative `.nom` root Entity Web Component handler from `plugin.nom`. */
interface EntityHandlerSpec {
    directive: string;
    priority: number;
    tagName: string;
}

/** Core-only starter vault seed declaration from `plugin.nom`. */
interface VaultSeedSpec {
    source: string;
    target: string;
}

/** Source code auditability classification separate from technical isolation. */
type PluginCodeAuditability =
    | "declarative_data"
    | "inspectable_script"
    | "mixed_script_and_opaque_wasm"
    | "opaque_binary";

/** Runtime execution model classification. */
type PluginExecutionModel =
    | "core_integrated"
    | "declarative_only"
    | "isolated_iframe_context"
    | "wasm_sandbox";

/** Technical runtime isolation boundary actually enforced. */
type PluginIsolationLevel =
    | "data_model_only"
    | "iframe_sandbox"
    | "none"
    | "wasm_sandbox";

/** Trust and explicit-consent requirement derived from origin and execution model. */
type PluginTrustRequirement =
    | "built_in_trusted"
    | "explicit_user_trust"
    | "explicit_wasm_opt_in"
    | "minimal_data_only";

/** Loaded plugin metadata and lifecycle status DTO. */
interface PluginDescriptor {
    active: boolean;
    approvedHostPermissions?: string[];
    blockHandlers?: BlockHandlerSpec[];
    codeAuditability?: PluginCodeAuditability | string;
    configSections?: ConfigSectionSpec[];
    declarativeViewDiagnostics?: DeclarativeViewDiagnostic[];
    declarativeViews?: DeclarativeViewSpec[];
    description?: string;
    devMode?: boolean;
    devTrustActive?: boolean;
    enabled: boolean;
    entityHandlers?: EntityHandlerSpec[];
    executionModel?: PluginExecutionModel | string;
    fileHandlers?: FileHandlerSpec[];
    globalReadDomains?: string[];
    globalWriteDomains?: string[];
    hostPermissionsDeclared?: ReadonlyArray<string>;
    id: string;
    isolationLevel?: PluginIsolationLevel | string;
    linkHandlers?: LinkHandlerSpec[];
    missingDependencies?: string[];
    name: string;
    origin: string;
    packageFormat?: string;
    packageSha256?: string | null;
    permissions?: string[];
    required: boolean;
    requires?: string[];
    riskCategory?: string;
    riskLabel?: string;
    riskLevel: string;
    rulesets?: RulesetDeclSpec[];
    status: string;
    sync?: SyncRuleSpec | null;
    thumbnailProviders?: ThumbnailProviderSpec[];
    trustRequirement?: PluginTrustRequirement | string;
    ui?: UiSpec | null;
    uiSlots: UiSlotSpec[];
    vaultSeeds?: VaultSeedSpec[];
    version?: string;
    views?: ViewDeclSpec[];
    wasmApproved?: boolean;
    wasmArtifactAvailable?: boolean;
    wasmCommands?: string[];
    wasmDeclared?: boolean;
    wasmEnabled?: boolean;
    wasmMode: string;
}

/** Single diagnostic log line DTO. */
interface LogLineEntry {
    event?: string | null;
    fields?: Record<string, string>;
    isHeader: boolean;
    level: string | null;
    message?: string | null;
    seq?: number;
    sourceLabel: string | null;
    text: string;
    timestampUtc?: string | null;
}

/** Diagnostic log session metadata DTO. */
interface LogMetadata {
    appVersion: string;
    includePlugins: boolean;
    minimumLevel: string;
    platform: string;
    runtimeMode?: string;
    sessionId?: string;
    sessionStartUtc: string;
    vaultId: string;
}

/** Diagnostic log record emission result DTO. */
interface LogRecordResponse {
    recorded: boolean;
}

/** Diagnostic plugin batch log emission outcome DTO. */
interface LogBatchRecordResponse {
    droppedCount: number;
    recordedCount: number;
}

/** Input item accepted by `context.log.batch(...)` and `pluginLogBatch(...)`. */
interface PluginLogBatchEntry {
    event: string;
    fields?: Record<string, unknown>;
    level: string;
    message?: string | null;
}

/** Retained local diagnostic log file summary DTO. */
interface LogFileSummary {
    dateUtc: string;
    fileName: string;
    isActive: boolean;
    platform: string;
    sizeBytes: number;
    vaultSlug: string;
}

/** Parsed retained diagnostic log file content DTO. */
interface LogFileContent {
    crashCount: number;
    errorCount: number;
    fileName: string;
    lines: LogLineEntry[];
    pluginSources: string[];
    sizeBytes: number;
    totalEntries: number;
    truncated: boolean;
    warningCount: number;
}

/** Complete diagnostic log snapshot DTO. */
interface LogSnapshot {
    activeFileName: string;
    activeFilePath: string | null;
    bufferBytes?: number;
    crashCount?: number;
    diskWriteErrors?: number;
    droppedRateLimitedCount?: number;
    enabled: boolean;
    errorCount: number;
    headerSummary: string;
    includePlugins: boolean;
    lastWriteError?: string | null;
    latestSeq?: number;
    lines: LogLineEntry[];
    maxFileBytes?: number;
    maxLines?: number;
    metadata: LogMetadata;
    minimumLevel: string;
    pluginSources: string[];
    prunedCount?: number;
    rateLimitedPlugins?: Record<string, number>;
    revision: number;
    totalEntries: number;
    truncated?: boolean;
    warningCount: number;
}

/** Incremental diagnostic log delta DTO returned by `pluginGetLogsSince`. */
interface LogDeltaSnapshot extends LogSnapshot {
    fromSeq: number;
    reset: boolean;
}

/** Tagged core domain event payload delivered inside `CoreEventEnvelope`. */
interface CoreEvent {
    blockCount?: number | null;
    bucket?: SettingsBucket;
    busType?: string;
    changeKind?: string;
    crashCount?: number;
    deviceId?: string;
    entityDirective?: string;
    entityId?: string;
    errorCount?: number;
    fsType?: string | null;
    health?: IndexHealthSnapshot;
    isMounted?: boolean;
    isRemovable?: boolean;
    keys?: string[];
    label?: string;
    modified?: string | null;
    mountPath?: string | null;
    newRelativePath?: string;
    oldRelativePath?: string;
    ownerPluginId?: string;
    path?: string;
    previousVaultPath?: string;
    reason?: string;
    relativePath?: string;
    revision?: number | string | null;
    scope?: SettingsScope;
    stats?: IndexStats;
    title?: string;
    totalEntries?: number;
    type: string;
    vaultId?: string | null;
    vaultPath?: string;
    warningCount?: number;
    watchId?: string;
    [key: string]: unknown;
}

/** Reactive core event envelope streamed across Tauri IPC and HTTP SSE. */
interface CoreEventEnvelope {
    catalogAlreadyHydrated?: boolean;
    event: CoreEvent;
    seq: number;
    sequenceGapHandled?: boolean;
    source: string;
    vaultEpoch: number;
}

/** One persisted versioned Shell or plugin workspace state entry. */
interface WorkspaceStateEntry {
    data: unknown;
    updatedUtc: string | null;
    version: number;
}

/** Boolean acknowledgment returned when saving or clearing workspace state. */
interface WorkspaceStateMutation {
    saved: boolean;
}

/** Plugin-owned state provider registered through `context.state.registerProvider(...)`. */
interface PluginStateProvider {
    autoRestore?: boolean;
    capture: () => unknown;
    resetToDefault?: () => Promise<void> | void;
    restore: (saved: { data: unknown; version: number }) => Promise<boolean | void> | boolean | void;
    version?: number;
}

/** Frozen capability-scoped plugin session state API injected as `context.state`. */
interface PluginStateApi {
    clear: (expectedVaultEpoch?: number | null) => Promise<boolean>;
    isEnabled: () => boolean;
    load: () => Promise<WorkspaceStateEntry | null>;
    markDirty: () => void;
    registerProvider: (provider: PluginStateProvider) => () => void;
    runRestore: () => Promise<boolean>;
    save: (
        data: unknown,
        options?: { expectedVaultEpoch?: number | null; immediate?: boolean; version?: number }
    ) => Promise<boolean>;
}

/** Context menu action, submenu, or separator item descriptor. */
type ContextMenuItem =
    | {
          type: "separator";
      }

/** Specification accepted by `shell.showConfirm` and `shell.showDialog`. */
interface ShellDialogSpec {
    body?: string | ((container: HTMLElement) => (() => void) | void);
    cancelLabel?: string;
    confirmDanger?: boolean;
    confirmLabel?: string;
    title: string;
    width?: "lg" | "md" | "sm";
}

/** Specification accepted by `shell.showPrompt`. */
interface ShellPromptSpec {
    confirmLabel?: string;
    defaultValue?: string;
    label?: string;
    placeholder?: string;
    selectStem?: boolean;
    title: string;
    validate?: (value: string) => string | null;
}

/** Specification accepted by `shell.showPopover`. */
interface ShellPopoverSpec {
    align?: "end" | "start";
    anchor: HTMLElement;
    ariaLabel?: string;
    mount: (container: HTMLElement, close: () => void) => (() => void) | void;
    placement?: "bottom" | "top";
}

/** Binary space partition split orientation. */
type BspAxis = "row" | "column";

/** Per-window opt-in drawer side identifier. */
type WindowDrawerSide = "bottom" | "left" | "right";

/** Persisted per-window drawer open/width/active-tab state. */
interface WindowDrawerState {
    activeBottomViewId: string | null;
    activeLeftViewId: string | null;
    activeRightViewId: string | null;
    bottomHeightPx: number;
    bottomOpen: boolean;
    leftOpen: boolean;
    leftWidthPx: number;
    rightOpen: boolean;
    rightWidthPx: number;
}

/** Opt-in drawer view descriptor registered via `windowShell.registerDrawerView`. */
interface WindowDrawerViewSpec {
    default?: boolean;
    icon?: string;
    id: string;
    mount: (
        container: HTMLElement,
        context?: { signal: AbortSignal }
    ) => (() => void) | { dispose: () => void } | void;
    onActivate?: () => void;
    order?: number;
    title: string;
}

/** Current live dimensions and responsive size class of a mounted Tile Window. */
interface WindowMetrics {
    drawerMode: "docked" | "overlay";
    height: number;
    presentationMode?: WindowPresentationMode;
    sizeClass: "compact" | "medium" | "wide";
    width: number;
}

/** Declarative header action button descriptor supported in Core and sandboxed external windows. */
interface WindowHeaderActionDescriptor {
    icon?: string;
    id: string;
    label?: string;
    onClick?: () => void;
    pressed?: boolean;
    title?: string;
}

/** Allowed cross-window data transfer effect token. */
type WindowTransferEffect = "copy" | "move";

/** Visual preview metadata displayed on the host-rendered transfer ghost pill. */
interface WindowTransferPreview {
    count?: number | null;
    icon?: string | null;
    label: string;
}

/** Transfer source origin (`"internal"` plugin drag or `"os"` desktop file drag). */
type WindowTransferSourceOrigin = "internal" | "os";

/** Caller specification passed to `windowShell.startDrag(pointerEvent, spec)`. */
interface WindowTransferDragSpec {
    allowedEffects?: ReadonlyArray<WindowTransferEffect>;
    dataByType?: Record<string, unknown> | null;
    hints?: Record<string, unknown> | null;
    itemCount?: number;
    payload?: unknown;
    preview?: WindowTransferPreview;
    samePluginMeta?: Record<string, unknown> | null;
    thresholdPx?: number;
    types: ReadonlyArray<string>;
}

/** Metadata-only hover offer delivered to `onDragOver` (never carries `payload` or `dataByType`). */
interface WindowTransferOffer {
    allowedEffects: ReadonlyArray<WindowTransferEffect>;
    clientX: number;
    clientY: number;
    hints: Record<string, unknown> | null;
    isSamePlugin: boolean;
    isSameWindow: boolean;
    itemCount: number;
    localX: number;
    localY: number;
    requestedEffect: WindowTransferEffect;
    samePluginMeta?: Record<string, unknown> | null;
    sessionId: number;
    sourceOrigin: WindowTransferSourceOrigin;
    sourcePluginId: string;
    sourceWindowId: string;
    types: ReadonlyArray<string>;
}

/** Final accepted transfer payload delivered to `onDrop` after pointer release. */
interface WindowTransferDropPayload extends WindowTransferOffer {
    dataByType?: Readonly<Record<string, unknown>> | null;
    effect: WindowTransferEffect;
    payload: unknown;
}

/** Explicit opt-in drop target handler registered via `windowShell.registerDropTarget`. */
interface WindowDropTargetSpec {
    accepts: ReadonlyArray<string>;
    onDragLeave?: () => void;
    onDragOver: (
        offer: Readonly<WindowTransferOffer>
    ) =>
        | Promise<boolean | { accepted: boolean; effect?: WindowTransferEffect; label?: string | null } | null | undefined>
        | boolean
        | { accepted: boolean; effect?: WindowTransferEffect; label?: string | null }
        | null
        | undefined;
    onDrop: (
        transfer: Readonly<WindowTransferDropPayload>
    ) =>
        | Promise<boolean | { accepted: boolean; effect?: WindowTransferEffect } | null | undefined>
        | boolean
        | { accepted: boolean; effect?: WindowTransferEffect }
        | null
        | undefined;
}

/** Final frozen outcome resolved by `windowShell.startDrag(...)`. */
interface WindowTransferResult {
    accepted: boolean;
    cancelled: boolean;
    effect: WindowTransferEffect | "none";
    targetWindowId: string | null;
}

/** Clipboard operation effect (`"copy"` or `"cut"`). */
type ClipboardEffect = "copy" | "cut";

/** Privacy-safe metadata describing the active Shell clipboard item without exposing full payloads. */
interface ClipboardInfo {
    createdAtMs: number;
    effect: ClipboardEffect;
    hasContent: boolean;
    hints: Readonly<Record<string, unknown>>;
    id: string | null;
    itemCount: number;
    preview: Readonly<{ count: number | null; icon: string | null; label: string }>;
    revision: number;
    sourceOrigin: "internal" | "os";
    sourcePluginId: string | null;
    sourceWindowId: string | null;
    types: ReadonlyArray<string>;
}

/** Authorized clipboard payload returned by `shell.clipboard.read()` and passed to paste targets/actions. */
interface ClipboardReadResult {
    dataByType: Readonly<Record<string, any>>;
    effect: ClipboardEffect;
    hints: Readonly<Record<string, unknown>>;
    id: string;
    itemCount: number;
    payload: unknown;
    preview: Readonly<{ count: number | null; icon: string | null; label: string }>;
    revision: number;
    samePluginMeta: Readonly<Record<string, unknown>> | null;
    sourceOrigin: "internal" | "os";
    sourcePluginId: string | null;
    sourceWindowId: string | null;
    text: string | null;
    types: ReadonlyArray<string>;
}

/** Normalized outcome returned by clipboard paste targets and contextual paste actions. */
interface ClipboardPasteResult {
    accepted: boolean;
    consumeCut: boolean;
    effect: "copy" | "cut" | "none";
    message: string | null;
}

/** Executable menu entry returned by `shell.clipboard.resolvePasteMenu(...)`. */
interface ClipboardPasteMenuItem {
    actionId: string;
    icon: string | null;
    label: string;
    priority: number;
    run: () => Promise<Readonly<ClipboardPasteResult>>;
}

/** Passive cut-target state scoped strictly to the plugin that initiated an active cut operation. */
interface ClipboardCutState {
    active: boolean;
    itemId: string | null;
    keys: ReadonlyArray<string>;
    revision: number;
    sourceWindowId: string | null;
}

/** Write specification accepted by `shell.clipboard.write(...)`. */
interface ClipboardWriteSpec {
    cutKeys?: ReadonlyArray<string> | null;
    dataByType?: Record<string, unknown>;
    effect?: ClipboardEffect;
    hints?: Record<string, unknown> | null;
    osText?: string | null;
    payload?: unknown;
    preview?: { count?: number | null; icon?: string | null; label?: string } | null;
    samePluginMeta?: Record<string, unknown> | null;
    syncToOs?: boolean;
    text?: string | null;
    types?: ReadonlyArray<string>;
}

/** Contextual paste action specification registered via `shell.clipboard.registerAction(...)`. */
interface ClipboardActionSpec {
    accepts: ReadonlyArray<string>;
    icon?: string | null;
    id: string;
    label: string;
    priority?: number;
    run: (
        payload: Readonly<ClipboardReadResult>,
        surfaceContext: Record<string, any>
    ) =>
        | Promise<boolean | Partial<ClipboardPasteResult> | null | undefined>
        | boolean
        | Partial<ClipboardPasteResult>
        | null
        | undefined;
    surfaces?: ReadonlyArray<string>;
    whenHints?: Record<string, unknown> | null;
}

/** Per-window clipboard target registered via `windowShell.registerClipboardTarget(...)`. */
interface ClipboardTargetSpec {
    accepts?: ReadonlyArray<string>;
    onCopy?: () => Promise<ClipboardWriteSpec | boolean | null | undefined> | ClipboardWriteSpec | boolean | null | undefined;
    onCut?: () => Promise<ClipboardWriteSpec | boolean | null | undefined> | ClipboardWriteSpec | boolean | null | undefined;
    onPaste?: (
        payload: Readonly<ClipboardReadResult>,
        surfaceContext: Record<string, any>
    ) =>
        | Promise<boolean | Partial<ClipboardPasteResult> | null | undefined>
        | boolean
        | Partial<ClipboardPasteResult>
        | null
        | undefined;
    onProbe?: (
        info: Readonly<ClipboardInfo>,
        surfaceContext: Record<string, any>
    ) => Promise<boolean> | boolean;
    priority?: number;
}

/** Ambient augmentation adding `maxBytes` budget metadata onto `PluginThumbnailPoolOptions` / `PluginThumbnailPoolStats`. */
interface PluginThumbnailPoolOptions {
    maxBytes?: number;
}

interface PluginThumbnailPoolStats {
    cachedBytes?: number;
    maxBytes?: number;
}

/** Unified host-brokered clipboard API exposed as `context.shell.clipboard`. */
interface ShellClipboardApi {
    clear: () => Promise<boolean> | boolean;
    consumeCut: (expectedItemId?: string | null) => Promise<boolean> | boolean;
    executeAction?: (
        actionId: string,
        surfaceContext?: Record<string, any>
    ) => Promise<Readonly<ClipboardPasteResult>>;
    getCutState: () => Readonly<ClipboardCutState>;
    getInfo: () => Readonly<ClipboardInfo>;
    onCutStateChange: (handler: (state: Readonly<ClipboardCutState>) => void) => () => void;
    paste: (surfaceContext?: Record<string, any>) => Promise<Readonly<ClipboardPasteResult>>;
    read: () => Promise<Readonly<ClipboardReadResult> | null>;
    registerAction: (spec: ClipboardActionSpec) => () => void;
    resolvePasteMenu: (
        surfaceContext?: Record<string, any>
    ) => Promise<ReadonlyArray<Readonly<ClipboardPasteMenuItem>>>;
    resolvePasteMenuSync?: (
        surfaceContext?: Record<string, any>
    ) => ReadonlyArray<Readonly<ClipboardPasteMenuItem>>;
    syncFromOs: () => Promise<Readonly<ClipboardInfo>>;
    write: (spec: ClipboardWriteSpec) => Promise<Readonly<ClipboardInfo> | null>;
    writeImage?: (pngBase64: string) => Promise<boolean>;
}

/** Per-window state provider registered via `windowShell.registerStateProvider(...)`. */
type WindowStateProvider = PluginStateProvider;

/** Callable disposer + dirty-mark handle returned by `windowShell.registerStateProvider(...)`. */
type WindowStateProviderHandle = (() => void) & {
    dispose: () => void;
    markDirty: () => void;
};

/** Supported per-window and Shell-wide presentation modes. */
type WindowPresentationMode = "normal" | "pane-full" | "app-fullscreen" | "os-fullscreen";

/** Event detail delivered when a window presentation mode transitions. */
interface WindowPresentationModeChangeEvent {
    mode: WindowPresentationMode;
    previousMode: WindowPresentationMode;
}

/** Frozen per-window mini-shell API injected as `windowContext.windowShell`. */
interface WindowShellApi {
    activateDrawerView: (side: WindowDrawerSide, viewId: string) => void;
    close: () => void;
    exitPresentationMode?: () => Promise<WindowPresentationMode>;
    focus: () => void;
    getMetrics: () => WindowMetrics;
    getPresentationMode?: () => WindowPresentationMode;
    onBeforeClose: (guard: () => Promise<boolean> | boolean) => () => void;
    onCaptureCloseState: (handler: () => unknown) => () => void;
    onExternalFileDrop: (handler: (event: ExternalFileDropEvent) => void) => () => void;
    onPresentationModeChange?: (
        listener: (detail: Readonly<WindowPresentationModeChangeEvent>) => void,
        options?: { suppressShellExitControl?: boolean }
    ) => () => void;
    registerClipboardTarget?: (spec: ClipboardTargetSpec) => () => void;
    registerDrawerView: (side: WindowDrawerSide, spec: WindowDrawerViewSpec) => () => void;
    registerDropTarget: (spec: WindowDropTargetSpec) => () => void;
    registerStateProvider?: (provider: WindowStateProvider) => WindowStateProviderHandle;
    setDirty: (dirty: boolean) => void;
    setDrawerOpen: (side: WindowDrawerSide, open: boolean) => void;
    setHeaderActions: (elements: Array<HTMLElement | WindowHeaderActionDescriptor>) => void;
    setHeaderBadge: (text: string | null, tone?: "error" | "info" | "success" | "warn") => void;
    setIcon: (iconName: string) => void;
    setPresentationMode?: (mode: WindowPresentationMode) => Promise<WindowPresentationMode>;
    setSubtitle: (subtitle: string | null) => void;
    setTitle: (nextTitle: string) => void;
    startDrag: (
        pointerEvent: PointerEvent | Record<string, any>,
        spec: WindowTransferDragSpec
    ) => Promise<Readonly<WindowTransferResult>>;
}

/** Frozen mount context passed into `mountWindowSlot(slotId, mountOrOptions)` for each window instance. */
interface WindowMountContext {
    container: HTMLElement;
    launchParams?: Record<string, unknown> | null;
    restoredState?: unknown;
    readonly signal: AbortSignal;
    windowId: string;
    windowShell: Readonly<WindowShellApi>;
    workspaceId: number;
}

/** Public descriptor for an open window returned by `shell.getOpenWindows()`. */
interface ShellOpenWindowInfo {
    dirty: boolean;
    icon: string;
    pluginId: string;
    title: string;
    typeId: string;
    windowId: string;
    workspaceId: number;
}

/** Routing options accepted by `shell.openVaultFile` and `shell.openFileHandlerWindow`. */
interface ShellOpenVaultFileOptions {
    mimeType?: string | null;
    mode?: "edit" | "view";
    newWindow?: boolean;
    placement?: string;
    siblings?: string[] | null;
    targetWindowId?: string;
}

/** Routing options accepted by `shell.openSystemFile`. */
interface ShellOpenSystemFileOptions {
    mimeType?: string | null;
    newWindow?: boolean;
    placement?: string;
    siblings?: string[] | null;
    targetWindowId?: string;
}

/** Host-brokered single-file read-only capability descriptor delivered to supporting file handlers. */
interface ShellSystemFileDescriptor {
    displayPath: string;
    fileName: string;
    fileUrl: string | null;
    grantToken: string;
    mimeType: string;
    navigateSibling?: ((offset: -1 | 1) => Promise<Readonly<ShellSystemFileDescriptor> | null>) | null;
    probeMedia?: () => Promise<MediaProbeReport>;
    readBase64: () => Promise<SystemFileBinary>;
    readByteRange?:
        | ((
              start: number,
              end: number,
              options?: TransportByteRangeOptions | null
          ) => Promise<TransportByteRangeResult | null>)
        | null;
    readCompanionSubtitle?: (() => Promise<SystemFileBinary | null>) | null;
    resolveMediaUrl?: (() => string | null | Promise<string | null>) | null;
    revoke: () => Promise<boolean>;
    siblingCount?: number;
    siblingIndex?: number;
    sizeBytes: number;
}

/** Callback payload delivered to a `file_handler.window_slot` window via `onOpenSystemFile`. */
interface ShellOpenSystemFilePayload {
    newWindow: boolean;
    systemFile: Readonly<ShellSystemFileDescriptor>;
    windowId: string;
}

/** Routing options accepted by `shell.openExternalLink`. */
interface ShellOpenExternalLinkOptions {
    label?: string | null;
    newWindow?: boolean;
    placement?: string;
    targetWindowId?: string;
}

/** Event and callback payload delivered to a link handler window when opening a URL or local path. */
interface ShellOpenLinkPayload {
    kind: LinkTargetKind;
    label: string | null;
    newWindow: boolean;
    target: string;
    windowId: string;
}

/** Options passed to `nom.mountChildBlock(...)` for host-mediated embedded block mounting. */
interface EmbeddedChildBlockMountOptions {
    diagnosticsAddress?: string | null;
    fallbackGeneric?: boolean;
    focusHint?: {
        col?: number;
        entryIndex?: number;
        field?: string;
        row?: number;
        section?: string;
        [key: string]: unknown;
    } | null;
    isEditing?: boolean;
    onCancelInline?: () => void;
    onCommitInline?: () => Promise<boolean> | boolean | void;
    onDirtyChange?: () => void;
    onInputBlock?: (updatedChildBlock: NomBlock) => void;
    onMutateBlock?: (updatedChildBlock: NomBlock) => Promise<boolean> | boolean | void;
    onRegisterCommitMode?: (mode: "ctrl-enter" | "enter") => void;
    onRegisterFocusTarget?: (element: HTMLElement | null) => void;
    onRegisterFormatHandler?: (
        applyFormat: (
            formatKind: "bold" | "code" | "highlight" | "italic" | "link" | "strikethrough"
        ) => void
    ) => void;
    onRerender?: (nextFocusHint?: Record<string, unknown> | null) => void;
    onStartEdit?: (focusHint?: Record<string, unknown> | null) => void;
    readOnly?: boolean;
}

/** Patch accepted by `MountedEmbeddedChildBlockHandle.update(...)`. */
interface EmbeddedChildBlockUpdatePatch {
    block?: NomBlock;
    diagnostics?: ValidationDiagnostic[];
    focusHint?: EmbeddedChildBlockMountOptions["focusHint"];
    isEditing?: boolean;
    readOnly?: boolean;
    theme?: string;
}

/** Live handle returned by `nom.mountChildBlock(...)` for a mounted embedded child block. */
interface MountedEmbeddedChildBlockHandle {
    directive: string;
    dispose: () => void;
    element: HTMLElement | null;
    pluginId: string | null;
    tagName: string | null;
    trimMemory: () => void;
    update: (patch: EmbeddedChildBlockUpdatePatch) => void;
}

/** Metadata describing a discovered but currently inactive `.nom` entity or block handler. */
interface InactiveNomHandlerMatch {
    handler: Readonly<EntityHandlerSpec | BlockHandlerSpec>;
    matchedWildcard?: boolean;
    origin: string;
    pluginId: string;
    pluginName: string;
    status: string;
}

/** Shared `.nom` AST, schema, validation, and edit callback context delivered to `.nom` handlers. */
interface NomHandlerViewContext {
    activeSchema?: ActiveSchema | null;
    block?: NomBlock | null;
    blockIndex?: number;
    blockRule?: BlockRule | null;
    createIcon?: ((iconName: string, extraClass?: string) => SVGElement) | null;
    detail?: EntityDetail | null;
    diagnostics?: ValidationDiagnostic[];
    editingTarget?: {
        blockId?: string | null;
        focusHint?: { entryIndex?: number; field?: string } | null;
        kind: "aliases" | "block" | "tags" | "title";
    } | null;
    embedded?: boolean;
    entities?: EntitySummary[];
    entityLookup?: Map<string, EntitySummary>;
    entityRule?: EntityRule | null;
    file?: NomFile | null;
    focusHint?: { col?: number; entryIndex?: number; field?: string; row?: number; section?: "body" | "caption" | "header" } | null;
    globalObject?: StratomiconGlobalObject | null;
    hasSelectedText?: () => boolean;
    headerMetaContainer?: HTMLElement | null;
    headingNumberLabel?: string | null;
    inactiveHandler?: Readonly<InactiveNomHandlerMatch> | null;
    inlineToDisplayText?: (input: string) => string;
    isEditing?: boolean;
    mountBlock?: (
        container: HTMLElement,
        block: NomBlock,
        blockIndex: number
    ) => Promise<{ dispose: () => void; update?: (nextBlock: NomBlock, nextIndex: number) => void } | null>;
    mountChildBlock?: (
        container: HTMLElement,
        childBlock: NomBlock,
        options?: EmbeddedChildBlockMountOptions
    ) => Promise<MountedEmbeddedChildBlockHandle | null>;
    onApplyFormat?: (
        inputElement: HTMLInputElement | HTMLTextAreaElement,
        formatKind: "bold" | "code" | "highlight" | "italic" | "link" | "strikethrough"
    ) => void;
    onCancelInline?: () => void;
    onCommitInline?: () => void;
    onCommitInlineAliases?: (rawAlias: string, fromBlur?: boolean) => void;
    onCommitInlineTags?: (rawTags: string, fromBlur?: boolean) => void;
    onCopyText?: (text: string, label?: string) => Promise<boolean>;
    onCreateFromTemplate?: (templateDetail: EntityDetail) => Promise<void> | void;
    onDirtyChange?: () => void;
    onInlineFocusOut?: (
        editorRoot: HTMLElement,
        event: FocusEvent,
        commitAction: () => void
    ) => void;
    onInputBlock?: (updatedBlock: NomBlock) => void;
    onInputFile?: (updatedFile: NomFile) => void;
    onMutateBlock?: (updatedBlock: NomBlock) => void;
    onMutateFile?: (updatedFile: NomFile) => void;
    onNavigateEntity?: (entityId: string, blockPath?: string | null) => void;
    onOpenExternalLink?: (
        kind: LinkTargetKind,
        target: string,
        options?: ShellOpenExternalLinkOptions
    ) => Promise<boolean> | boolean;
    onOpenPluginSettings?: (() => void) | null;
    onQuickRemoveAlias?: (aliasToRemove: string) => void;
    onQuickRemoveTag?: (tagToRemove: string) => void;
    onRegisterCardChrome?: (chrome: "default" | "framed") => void;
    onRegisterCommitMode?: (mode: "ctrl-enter" | "enter") => void;
    onRegisterFocusTarget?: (element: HTMLElement | null) => void;
    onRegisterFormatHandler?: (
        applyFormat: (formatKind: "bold" | "code" | "highlight" | "italic" | "link" | "strikethrough") => void
    ) => void;
    onRerender?: (
        nextFocusHint?: {
            col?: number;
            entryIndex?: number;
            field?: string;
            row?: number;
            section?: string;
            [key: string]: unknown;
        } | null
    ) => void;
    onSelectTag?: (tag: string) => void;
    onShowBacklinks?: () => void;
    onStartEdit?: (
        focusHint?: {
            col?: number;
            entryIndex?: number;
            field?: string;
            row?: number;
            section?: string;
            [key: string]: unknown;
        } | null
    ) => void;
    onStartInlineAliases?: () => void;
    onStartInlineTags?: () => void;
    preserveMountedBlocks?: boolean;
    readOnly?: boolean;
    registerInlineField?: (
        inputElement: HTMLInputElement | HTMLTextAreaElement,
        onValueChange: (nextValue: string) => void
    ) => void;
    renderInline?: (input: string) => DocumentFragment;
    reportHeight?: (heightPx: number) => Promise<boolean>;
    resolveChildBlockHandler?: (
        blockDirective: string
    ) => Readonly<{
        handler: Readonly<BlockHandlerSpec>;
        matchedWildcard: boolean;
        origin: string;
        pluginId: string;
    }> | null;
    resolveInactiveChildBlockHandler?: (
        blockDirective: string
    ) => Readonly<InactiveNomHandlerMatch> | null;
    theme?: string;
    vaultEpoch?: number | null;
    [key: string]: unknown;
}

/** Ambient augmentation exposing Core-only desktop `pickFiles` forwarding on `ScopedPluginTransport`. */
interface ScopedPluginTransport {
    pickFiles?: (options?: FilePickerOptions) => Promise<string[]>;
}

/** Read options accepted by `context.settings.get` and `context.settings.getAll`. */
interface PluginSettingsReadOptions {
    bucket?: SettingsBucket;
    global?: string | null;
    view?: SettingsReadView;
}

/** Write options accepted by `context.settings.set`, `context.settings.setBatch`, and `context.settings.remove`. */
interface PluginSettingsWriteOptions {
    bucket?: SettingsBucket;
    expectedVaultEpoch?: number | null;
    global?: string | null;
}

/** Options accepted by `context.settings.watch`. */
interface PluginSettingsWatchOptions {
    bucket?: SettingsBucket;
    global?: string | null;
    immediate?: boolean;
    keys?: ReadonlyArray<string>;
    signal?: AbortSignal | null;
    view?: SettingsReadView;
}

/** Metadata delivered alongside frozen entries to `context.settings.watch` callbacks. */
interface PluginSettingsWatchMeta {
    readonly bucket: SettingsBucket | null;
    readonly keys: ReadonlyArray<string>;
    readonly reason: "immediate" | "resync" | "settings_changed";
    readonly scope: Readonly<SettingsScope>;
    readonly vaultEpoch: number | null;
}

/** Listener callback invoked by `context.settings.watch` with frozen scope entries. */
type PluginSettingsWatchCallback = (
    entries: Readonly<Record<string, SettingsValue>>,
    meta: Readonly<PluginSettingsWatchMeta>
) => void;

/** Plugin-scoped unified settings helper attached to `pluginContext.settings`. */
interface PluginSettingsApi {
    get: {
        (
            key?: null,
            options?: PluginSettingsReadOptions | null
        ): Promise<Record<string, SettingsValue>>;
        (
            key: string,
            options?: PluginSettingsReadOptions | null
        ): Promise<SettingsValue | undefined>;
        (
            key?: string | null,
            options?: PluginSettingsReadOptions | null
        ): Promise<Record<string, SettingsValue> | SettingsValue | undefined>;
    };
    getAll: (
        options?: PluginSettingsReadOptions | null
    ) => Promise<Record<string, SettingsValue>>;
    remove: (
        key: string,
        options?: PluginSettingsWriteOptions
    ) => Promise<SettingsScopeSnapshot>;
    set: (
        key: string,
        value: SettingsValue,
        options?: PluginSettingsWriteOptions
    ) => Promise<SettingsScopeSnapshot>;
    setBatch: (
        entries: SettingsBatchEntry[] | Record<string, SettingsValue | null>,
        options?: PluginSettingsWriteOptions
    ) => Promise<SettingsScopeSnapshot>;
    watch: (
        callback: PluginSettingsWatchCallback,
        options?: PluginSettingsWatchOptions
    ) => () => void;
}

/** Options accepted by `context.files.createMediaUrlPool`. */
interface PluginMediaUrlPoolOptions {
    maxEntries?: number;
    signal?: AbortSignal | null;
}

/** Source descriptor accepted by `PluginMediaUrlPool.acquire`. */
type PluginMediaUrlSource =
    | {
          kind: "vault";
          maxBase64Bytes?: number;
          mimeType?: string;
          relativePath: string;
          validateDecodedBytes?:
              | ((bytes: Uint8Array, payloadMimeType?: string | null) => string | null)
              | null;
      }

/** Resolved direct or Blob URL handle returned by `PluginMediaUrlPool.acquire`. */
interface PluginMediaUrlHandle {
    readonly isBlob: boolean;
    readonly mimeType: string;
    release: () => void;
    readonly url: string;
}

/** Managed full-resolution media URL pool returned by `context.files.createMediaUrlPool`. */
interface PluginMediaUrlPool {
    acquire: (
        source: PluginMediaUrlSource,
        options?: { cacheBustToken?: string | number | null; mimeType?: string; preferBlob?: boolean }
    ) => Promise<Readonly<PluginMediaUrlHandle> | null>;
    acquireBlobFallback: (
        source: PluginMediaUrlSource,
        options?: { mimeType?: string }
    ) => Promise<Readonly<PluginMediaUrlHandle> | null>;
    dispose: () => void;
    getStats: () => Readonly<{ activeBlobUrls: number; maxActiveBlobUrls?: number }>;
    trimMemory: () => void;
}

/** Options accepted by `context.shell.watchVault`. */
interface PluginVaultWatchOptions {
    debounceMs?: number;
    extensions?: ReadonlyArray<string>;
    paths?: ReadonlyArray<string>;
    signal?: AbortSignal | null;
}

/** Coalesced vault lifecycle batch delivered to `context.shell.watchVault` listeners. */
interface PluginVaultWatchBatch {
    readonly bustCache: boolean;
    readonly changedPaths: ReadonlyArray<string>;
    readonly events: ReadonlyArray<CoreEventEnvelope>;
    readonly kind: "delta" | "full" | "vault_closed" | "vault_opened";
    readonly vaultEpoch: number;
}

/** Listener callback invoked by `context.shell.watchVault`. */
type PluginVaultWatchCallback = (batch: Readonly<PluginVaultWatchBatch>) => void;

interface PluginFilesApi {
    batchUpdateVaultFileTags: (
        relativePaths: string[],
        addTags?: string[],
        removeTags?: string[]
    ) => Promise<BatchUpdateVaultFileTagsResult>;
    copyFolder: (
        sourceRelativePath: string,
        targetRelativePath: string
    ) => Promise<CopiedFolder>;
    copyVaultFile: (
        sourceRelativePath: string,
        targetRelativePath: string
    ) => Promise<VaultFileEntry>;
    createBinaryVaultFile: (relativePath: string, bytesBase64: string) => Promise<VaultFileEntry>;
    createMediaUrlPool?: (poolOptions?: PluginMediaUrlPoolOptions) => Readonly<PluginMediaUrlPool>;
    createRawTextFile: (relativePath: string, content?: string) => Promise<RawTextFileDetail>;
    deleteFolder: (
        relativePath: string,
        deleteOptions?: { recursive?: boolean }
    ) => Promise<DeletedFolder>;
    deleteVaultFile: (
        relativePath: string,
        expectedRevision?: string | null
    ) => Promise<IndexStats>;
    getVaultFileTags: (relativePath: string) => Promise<VaultFileTagDetail>;
    importVaultFile?: (sourcePath: string, targetRelativePath: string) => Promise<VaultFileEntry>;
    listVaultFileTags: (filter?: VaultFileTagFilter) => Promise<VaultFileTagsListing>;
    moveFolder: (oldRelativePath: string, newRelativePath: string) => Promise<RenamedFolder>;
    moveVaultFile: (
        oldRelativePath: string,
        newRelativePath: string,
        expectedRevision?: string | null
    ) => Promise<MovedVaultFile>;
    probeVaultMedia: (relativePath: string) => Promise<MediaProbeReport>;
    renameFolder: (oldRelativePath: string, newName: string) => Promise<RenamedFolder>;
    setVaultFileTags: (relativePath: string, tags: string[]) => Promise<VaultFileTagDetail>;
}

/** Plugin-attributed diagnostic logging helper attached to `pluginContext.log`. */
interface PluginLogApi {
    batch: (entries: PluginLogBatchEntry[]) => Promise<LogBatchRecordResponse>;
    debug: (
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
    error: (
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
    event: (
        level: string,
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
    info: (
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
    trace: (
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
    warn: (
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
    withContext: (defaultFields: Record<string, unknown>) => Readonly<PluginLogApi>;
}

/** Typed target context supplied when resolving or executing contextual actions. */
interface ShellActionContext {
    data?: Record<string, boolean | number | string | null | undefined>;
    kind: string;
    ownerData?: Record<string, any>;
    ownerPluginId?: string | null;
}

/** Window slot mount callback accepted directly or inside `WindowSlotMountOptions`. */
type WindowSlotMountFunction = (
    context: Readonly<WindowMountContext>
) => (() => void) | { dispose: () => void } | void;

/** Runtime hooks accepted by `shell.mountWindowSlot(slotId, options)`. */
interface WindowSlotMountOptions {
    canRestore?: () => boolean;
    findWindowForVaultFile?: (relativePath: string) => string | null;
    mobileLabel?: string;
    mount: WindowSlotMountFunction;
    onOpenEntity?: (payload: {
        blockId: string | null;
        entityId: string;
        newWindow: boolean;
        windowId: string;
    }) => void;
    onOpenLink?: (payload: ShellOpenLinkPayload) => void;
    onOpenSystemFile?: (payload: ShellOpenSystemFilePayload) => void;
    onOpenVaultFile?: (payload: {
        newWindow: boolean;
        opened?: (OpenedVaultFile & { alwaysOpenExternally?: boolean }) | null;
        relativePath: string;
        siblings?: string[] | null;
        windowId: string;
    }) => void;
    ribbonVisible?: boolean | (() => boolean);
}

/** Shell or plugin command or contextual action specification. */
interface ShellActionSpec {
    category?: string;
    contexts?: ReadonlyArray<string>;
    danger?: boolean;
    description?: string;
    icon?: string;
    id: string;
    isChecked?: (actionContext?: Readonly<ShellActionContext> | null) => boolean;
    isDisabled?: (actionContext?: Readonly<ShellActionContext> | null) => boolean;
    keywords?: string[];
    menuGroup?: string;
    menuOrder?: number;
    resolveLabel?: (actionContext: Readonly<ShellActionContext>) => string;
    routing?: "focused_window" | "spawn_or_focus";
    run: (actionContext?: Readonly<ShellActionContext> | null) => Promise<unknown> | unknown;
    shortLabel?: string;
    shortcut?: string;
    shortcuts?: ReadonlyArray<string>;
    title: string;
    when?: (actionContext?: Readonly<ShellActionContext> | null) => boolean;
    whenContext?: Readonly<Record<string, boolean | number | string>>;
    windowTypeId?: string;
}

/** Shell or plugin command specification registered via `shell.registerCommand`. */
type ShellCommandSpec = ShellActionSpec;

/** Public read-only command snapshot exposed to the Command Palette. */
interface ShellCommandSnapshot {
    category: string;
    description: string;
    icon: string;
    id: string;
    keywords: ReadonlyArray<string>;
    pluginId: string | null;
    shortcut: string;
    title: string;
}

/** Public read-only action catalog snapshot exposed to context menus and menu configurators. */
interface ShellActionSnapshot extends ShellCommandSnapshot {
    canExecuteGlobally: boolean;
    contexts: ReadonlyArray<string>;
    danger: boolean;
    hasDynamicCondition: boolean;
    isBuiltIn: boolean;
    isCore: boolean;
    menuGroup: string;
    menuOrder: number;
    origin: "core" | "external" | "shell";
    placements: ReadonlyArray<string>;
    routing: "focused_window" | "spawn_or_focus" | null;
    shortLabel: string;
    shortcuts: ReadonlyArray<string>;
    sourceKind: "command" | "context_action";
    windowTypeId: string | null;
}

/** Filter parameters accepted by `listAllActions` and `shell.listActions`. */
interface ShellActionListFilter {
    category?: string;
    context?: string;
    pluginId?: string;
}

/** Specification accepted by `shell.openContextMenu`. */
interface ShellOpenContextMenuSpec {
    clientX: number;
    clientY: number;
    context?: ShellActionContext | ReadonlyArray<ShellActionContext> | null;
    includeGlobal?: boolean;
    items?: ReadonlyArray<ContextMenuItem> | null;
    maxTopLevelItems?: number;
    trigger?: unknown;
}

/** Entity-blind metadata describing the currently focused `.nom` entity across tiled windows. */
interface ShellActiveEntityInfo {
    entityId: string;
    relativePath: string | null;
    title: string | null;
    windowId: string;
}

/** Public cross-plugin view returned by `context.shell.media.getActiveSession()`. */
interface PublicMediaLinkSnapshot {
    readonly canNext: boolean;
    readonly canPrevious: boolean;
    readonly isOwn: boolean;
    readonly kind: "audio" | "video";
    readonly playing: boolean;
    readonly sessionId: string | null;
    readonly title: string;
}

/** Partial metadata and playback-state patch passed to `MediaLinkSessionHandle.update`. */
interface MediaLinkSessionPatch {
    canNext?: boolean;
    canPrevious?: boolean;
    canSeek?: boolean;
    currentTimeSeconds?: number;
    durationSeconds?: number;
    kind?: "audio" | "video";
    playbackRate?: number;
    playing?: boolean;
    subtitle?: string;
    title?: string;
}

/** Registration specification passed to `context.shell.media.registerSession`. */
interface MediaLinkSessionSpec extends MediaLinkSessionPatch {
    onFocusSource?: (() => void) | null;
    onNext?: (() => Promise<void> | void) | null;
    onPause?: (() => void) | null;
    onPlay?: (() => void) | null;
    onPrevious?: (() => Promise<void> | void) | null;
    onSeekTo?: ((seconds: number) => void) | null;
    onStop?: (() => void) | null;
    windowId?: string | null;
    workspaceId?: number | null;
}

/** Live handle returned by `context.shell.media.registerSession`. */
interface MediaLinkSessionHandle {
    isActive?: () => boolean;
    readonly sessionId: string;
    unregister: () => void;
    update: (patch: MediaLinkSessionPatch) => void;
}

/** Scoped per-plugin Media Link capability API exposed on `context.shell.media`. */
interface ShellMediaApi {
    getActiveSession: () =>
        | Readonly<PublicMediaLinkSnapshot>
        | Promise<Readonly<PublicMediaLinkSnapshot> | null>
        | null;
    registerSession: (spec: MediaLinkSessionSpec) => Readonly<MediaLinkSessionHandle> | null;
}

/** Uniform Tile Shell capability API granted to every UI plugin via `context.shell`. */
interface ShellPluginApi {
    clipboard?: Readonly<ShellClipboardApi>;
    closeSettings: () => void;
    closeWindow: (windowId: string) => Promise<boolean>;
    copyText: (text: string) => Promise<boolean>;
    createIcon: (iconName: string, extraClass?: string) => SVGElement;
    emit: (eventName: string, payload?: unknown) => void;
    focusWindow: (windowId: string) => boolean;
    getActiveEntity?: () => Readonly<ShellActiveEntityInfo> | null;
    getFocusedWindowId: () => string | null;
    getOpenWindows: () => ReadonlyArray<Readonly<ShellOpenWindowInfo>>;
    getPlatformCapabilities: () => PlatformCapabilities | null;
    getTheme: () => string;
    getVaultEpoch: () => number;
    getVaultSnapshot: () => VaultSnapshot | null;
    isContextMenuOpen: () => boolean;
    isModalOpen: () => boolean;
    isNodeInContextMenu: (node: Node | null | undefined) => boolean;
    listActions?: (filter?: ShellActionListFilter) => ReadonlyArray<Readonly<ShellActionSnapshot>>;
    media?: Readonly<ShellMediaApi>;
    mountWindowSlot: (
        slotId: string,
        mountOrOptions: WindowSlotMountFunction | WindowSlotMountOptions
    ) => () => void;
    notify: (message: string, tone?: string, undoHandler?: (() => void) | null) => void;
    on: (eventName: string, handler: (payload?: any) => void) => () => void;
    openContextMenu?: (spec: ShellOpenContextMenuSpec) => void;
    openEntity: (
        entityId: string,
        blockId?: string | null,
        openOptions?: { newWindow?: boolean; placement?: string }
    ) => boolean;
    openExternalLink?: (
        kind: LinkTargetKind,
        target: string,
        openOptions?: ShellOpenExternalLinkOptions
    ) => Promise<boolean>;
    openFileHandlerWindow?: (
        openedFile: OpenedPluginHandledFile,
        openOptions?: ShellOpenVaultFileOptions
    ) => boolean;
    openSettings: (tabId?: string) => void;
    openSystemFile?: (
        absolutePath: string,
        openOptions?: ShellOpenSystemFileOptions
    ) => Promise<boolean>;
    openVault: (
        rawPath: string | null,
        openOptions?: { mustExist?: boolean; seedIfEmpty?: boolean; throwOnError?: boolean }
    ) => Promise<VaultSnapshot | null>;
    openVaultFile: (
        relativePath: string,
        openOptions?: ShellOpenVaultFileOptions
    ) => Promise<boolean> | boolean;
    openVaultSwitcher: () => void;
    rebuildIndex: () => Promise<IndexStats | null>;
    refreshRibbon: () => void;
    registerAction?: (spec: ShellActionSpec) => () => void;
    registerCommand: (spec: ShellCommandSpec) => () => void;
    registerRibbonAction: (spec: {
        icon?: string;
        id: string;
        isActive?: () => boolean;
        onClick: () => void;
        order?: number;
        placement?: "bottom" | "top";
        title?: string;
        tooltip?: string;
    }) => () => void;
    registerSettingsSection: (spec: {
        description?: string;
        icon?: string;
        id: string;
        mount: (container: HTMLElement) => (() => void) | { dispose: () => void } | void;
        onActivate?: () => void;
        order?: number;
        title?: string;
    }) => () => void;
    registerTopBarStatusItem: (spec: {
        id: string;
        mount: (container: HTMLElement) => (() => void) | { dispose: () => void } | void;
        order?: number;
    }) => () => void;
    setTheme: (nextTheme: string) => void;
    setWindowActiveEntity?: (
        windowId: string,
        entityInfo: { entityId: string; relativePath?: string | null; title?: string | null } | null
    ) => boolean;
    showConfirm: (spec: ShellDialogSpec) => Promise<boolean>;
    showContextMenu: (clientX: number, clientY: number, items: ContextMenuItem[]) => void;
    showDialog: (spec: ShellDialogSpec) => { close: () => void };
    showPopover: (spec: ShellPopoverSpec) => { close: () => void };
    showPrompt: (spec: ShellPromptSpec) => Promise<string | null>;
    spawnWindow: (
        typeId: string,
        spawnOptions?: {
            axis?: BspAxis;
            drawerState?: Partial<WindowDrawerState>;
            launchParams?: Record<string, unknown> | null;
            placement?: "auto" | "bottom" | "left" | "right" | "top";
            targetWindowId?: string;
            title?: string;
            workspaceId?: number;
        }
    ) => string | null;
    toggleTheme: () => void;
    watchVault: (
        optionsOrCallback: PluginVaultWatchOptions | PluginVaultWatchCallback,
        maybeCallback?: PluginVaultWatchCallback
    ) => () => void;
}

/** Frozen context object passed into a UI plugin's `activate(context)` entrypoint. */
interface ShellPluginContext {
    autoSaveDebounceMs?: number;
    bridge?: Readonly<{
        on: (topic: string, handler: (payload?: any) => void) => () => void;
        protocol: string;
        request: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
    }>;
    documentObject: Document;
    files?: Readonly<PluginFilesApi>;
    globalObject: StratomiconGlobalObject;
    importPluginModule: (url: string) => Promise<unknown>;
    log: Readonly<PluginLogApi>;
    plugin: Readonly<PluginDescriptor>;
    pluginId?: string;
    previews?: Readonly<PluginPreviewsApi>;
    cache?: Readonly<PluginCacheApi>;
    secrets?: Readonly<PluginSecretsApi>;
    settings: Readonly<PluginSettingsApi>;
    shell: Readonly<ShellPluginApi>;
    readonly signal: AbortSignal;
    state?: Readonly<PluginStateApi>;
    systemFs?: Readonly<SystemFsHostApi>;
    thumbnails?: Readonly<PluginThumbnailsApi>;
    transport: Readonly<ScopedPluginTransport>;
    ui: Readonly<StratomiconUiApi>;
}

/** Augment global host contract with Shell Android back hook and `matchMedia` helper. */
interface StratomiconGlobalObject {
    __stratomiconHandleBack?: () => boolean;
    matchMedia?: Window["matchMedia"];
}

/** Augment browser `Window` with Shell Android back hook. */
interface Window {
    __stratomiconHandleBack?: () => boolean;
}

/** External plugin entry module contract exported by `ui.entry` or per-slot `ui_slot.entry`. */
interface ExternalPluginModule {
    activate: (
        context: Readonly<ShellPluginContext>
    ) => Promise<{ dispose?: () => void; trimMemory?: () => void } | void> | { dispose?: () => void; trimMemory?: () => void } | void;
}

/** Options accepted by `createPluginTestHost` from the Stratomicon Dev SDK (`test-host/index.mjs`). */
interface PluginTestHostOptions {
    allowExternalPlugins?: boolean;
    approvedHostPermissions?: ReadonlyArray<string>;
    initialConfig?: Readonly<Record<string, Readonly<Record<string, ConfigValue>>>>;
    pluginDir: string;
    testContext?: { after?: (callback: () => void | Promise<void>) => void };
    transportOverrides?: Readonly<Record<string, unknown>>;
    vaultFiles?: ReadonlyArray<Record<string, unknown>>;
    vaultPath?: string;
}

/** Loaded manifest and schema metadata returned by `loadPluginDescriptorFromDir`. */
interface LoadedPluginManifestBundle {
    readonly descriptor: PluginDescriptor;
    readonly pluginDir: string;
    readonly rawManifest: string;
    readonly readAssetText: (relativePath: string) => string;
    readonly rulesetFiles: ReadonlyArray<{ path: string; rawNom: string }>;
    readonly schema: ActiveSchema;
}

/** Mounted Tile Window handle returned by `PluginTestHost.mountWindow`. */
interface MountedPluginTestWindow {
    readonly close: () => Promise<void>;
    readonly container: HTMLElement | null;
    readonly frame: Record<string, any> | null;
    readonly windowId: string;
}

/** Mounted Settings tab handle returned by `PluginTestHost.openSettings`. */
interface MountedPluginTestSettings {
    readonly close: () => Promise<void>;
    readonly container: HTMLElement | null;
    readonly frame: Record<string, any> | null;
}

/** Official standalone plugin integration test host returned by `createPluginTestHost`. */
interface PluginTestHost {
    readonly descriptor: PluginDescriptor;
    readonly dispose: () => Promise<void>;
    readonly documentObject: Document;
    readonly getPluginConfig: (section?: string) => Record<string, ConfigValue>;
    readonly getSavedWorkspaceState: () => Record<string, unknown> | null;
    readonly mountWindow: (slotId?: string, spawnOptions?: Record<string, unknown>) => Promise<MountedPluginTestWindow>;
    readonly openSettings: () => Promise<MountedPluginTestSettings>;
    readonly runCommand: (commandId: string, context?: Record<string, unknown>) => Promise<boolean>;
    readonly sandboxHarness: Record<string, any>;
    readonly schema: ActiveSchema;
    readonly setPluginConfig: (section: string, key: string, value: ConfigValue) => void;
    readonly settle: () => Promise<void>;
    readonly shellHost: Record<string, any>;
    readonly transport: Record<string, any>;
}
