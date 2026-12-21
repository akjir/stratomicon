// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Ambient TypeScript type contracts for Stratomicon wire DTOs, transport adapters,
 * the 6-region App Shell host, and UI plugin contexts.
 * Zero runtime impact; consumed only by static type checking (`tsc --noEmit -p jsconfig.json`).
 */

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
    ResizeObserver?: typeof ResizeObserver;
    STRATOMICON_API_URL?: string;
    __TAURI__?: TauriGlobal;
    __TAURI_INTERNALS__?: Record<string, unknown>;
    addEventListener?: Window["addEventListener"];
    clearInterval?: typeof clearInterval;
    clearTimeout?: typeof clearTimeout;
    customElements?: CustomElementRegistry;
    document?: Document;
    fetch?: typeof fetch;
    innerHeight?: number;
    innerWidth?: number;
    location?: Location;
    navigator?: Navigator;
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

/** Augment ambient global scope for `globalThis` property access in transport adapters. */
declare var STRATOMICON_API_URL: string | undefined;
declare var __TAURI__: TauriGlobal | undefined;
declare var __TAURI_INTERNALS__: Record<string, unknown> | undefined;

/** Aggregate rule-blind SQLite index statistics DTO. */
interface IndexStats {
    blockCount: number;
    brokenLinkCount: number;
    entityCount: number;
    entityCountsByDirective: Record<string, number>;
    linkCount: number;
}

interface MemoryTrimReport {
    clearedWasmModules: number;
    trimmedIndex: boolean;
}

/** Runtime status snapshot DTO returned across Tauri IPC and HTTP. */
interface RuntimeStatus {
    applicationName: string;
    coreVersion: string;
    eventSeq: number;
    externalPluginsPath: string | null;
    health: string;
    mode: string;
    vaultEpoch: number;
    vaultPath: string | null;
    vaultState: string;
}

/** Embedded or standalone HTTP/MCP server lifecycle status DTO. */
interface ServerStatus {
    allowRemoteVaultSwitch: boolean;
    autoStart: boolean;
    bindAddress: string;
    listenAddress: string | null;
    mcpEnabled: boolean;
    mcpUrl: string | null;
    mode: string;
    state: string;
}

/** Desktop or mobile window frame state DTO. */
interface WindowState {
    available: boolean;
    decorated: boolean;
    frameMode: string;
    maximized: boolean;
    platform: string;
}

/** Native OS dialog and external opener capabilities DTO. */
interface PlatformCapabilities {
    externalOpenSupported: boolean;
    fileChooserSupported: boolean;
    folderPickerSupported: boolean;
    iosArchitectedUntested: boolean;
    platform: string;
    revealInExplorerSupported: boolean;
}

/** Registered local vault metadata DTO. */
interface VaultEntry {
    id: string;
    name: string;
    parentPath: string;
    path: string;
}

/** Known-vault registry snapshot DTO. */
interface VaultRegistrySnapshot {
    activeVaultId: string | null;
    activeVaultPath: string | null;
    vaults: VaultEntry[];
}

/** High-level vault snapshot DTO returned when opening or switching a vault. */
interface VaultSnapshot {
    entities: EntitySummary[];
    files: VaultFileEntry[];
    folders: string[];
    stats: IndexStats;
    vaultPath: string;
}

/** Response DTO returned after creating, renaming, or moving a registered vault. */
interface VaultMutationResult {
    activeVaultChanged: boolean;
    registry: VaultRegistrySnapshot;
    snapshot: VaultSnapshot | null;
    vault: VaultEntry;
}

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
    directive?: string | null;
    entityFieldName?: string | null;
    entityFieldValue?: string | null;
    limit?: number | null;
    searchQuery?: string | null;
}

/** Request payload for creating any Layer-1-valid `.nom` entity. */
interface CreateEntityRequest {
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
    outgoingLinks: OutgoingLinkEntry[];
    rawNom: string;
    relativePath: string;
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

/** Vault file tree entry DTO covering `.nom` and non-`.nom` files. */
interface VaultFileEntry {
    createdAtMs?: number | null;
    entityDirective: string | null;
    entityId: string | null;
    fileName: string;
    isHidden?: boolean;
    isNom: boolean;
    mimeType?: string;
    modifiedAtMs?: number | null;
    relativePath: string;
    sizeBytes: number;
}

/** Outcome DTO returned after deleting a folder inside the open vault. */
interface DeletedFolder {
    deletedEntityCount: number;
    folders: string[];
    relativePath: string;
}

/** OS well-known sidebar place or mount point DTO (`context.systemFs.listPlaces`). */
interface SystemPlaceEntry {
    icon: string;
    id: string;
    kind: string;
    label: string;
    path: string;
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
    permissionsText: string | null;
    sizeBytes: number;
    symlinkTarget: string | null;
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

/** Platform and approval capability flags DTO (`context.systemFs.getCapabilities`). */
interface SystemFsCapabilities {
    canChmod: boolean;
    canCompress: boolean;
    canOpenTerminal: boolean;
    canOpenWith: boolean;
    canRead: boolean;
    canRecents: boolean;
    canTrash: boolean;
    canWatch: boolean;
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

/** Options accepted by `context.systemFs.compressEntries`. */
interface SystemCompressOptions {
    format?: "tar.gz" | "zip";
    jobId?: string;
}

/** Permission-gated desktop host filesystem API exposed at `pluginContext.systemFs`. */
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
    deletePermanently?: (paths: string[], options?: SystemDeleteOptions | null) => Promise<null>;
    emptyTrash?: () => Promise<null>;
    getCapabilities: () => Promise<SystemFsCapabilities>;
    listDirectory?: (
        path: string,
        options?: SystemListDirectoryOptions | null
    ) => Promise<SystemDirListing>;
    listOpenWithApps?: (path: string) => Promise<SystemAppInfo[]>;
    listPlaces?: () => Promise<SystemPlaceEntry[]>;
    listRecents?: (options?: SystemRecentsOptions | null) => Promise<SystemFsEntry[]>;
    listTrash?: () => Promise<SystemTrashEntry[]>;
    moveEntries?: (
        sourcePaths: string[],
        targetDir: string,
        options?: SystemTransferOptions | null
    ) => Promise<SystemFsBatchOutcome[]>;
    openTerminal?: (directoryPath: string) => Promise<null>;
    openWithApp?: (path: string, appId?: string | null) => Promise<null>;
    renameEntry?: (path: string, newName: string) => Promise<SystemFsEntry>;
    restoreTrashEntries?: (ids: string[]) => Promise<null>;
    searchDirectory?: (
        rootPath: string,
        options?: SystemSearchOptions | null
    ) => Promise<SystemFsEntry[]>;
    setExecutable?: (path: string, executable: boolean) => Promise<SystemFsEntry>;
    statPath?: (path: string) => Promise<SystemFsEntry>;
    trashEntries?: (paths: string[]) => Promise<null>;
    unwatchDirectory?: (watchId: string) => Promise<boolean>;
    watchDirectory?: (path: string) => Promise<string | null>;
}

/** Normalized desktop OS external drag-and-drop payload from Tauri. */
interface ExternalFileDropTransportEvent {
    clientX: number;
    clientY: number;
    paths: string[];
    type: "drop" | "enter" | "leave" | "over";
}

/** Normalized desktop external drop payload delivered to active Viewport plugins. */
interface ExternalFileDropEvent {
    clientX: number;
    clientY: number;
    paneId: ViewportPaneId;
    paths: string[];
}

/** Declarative synchronization rules declared in `plugin.nom`. */
interface SyncRuleSpec {
    memoryAuthority: string;
    onConflict: string;
    strategy: string;
    watchExternalChanges: string;
}

/** Effective resolved sync rules returned for a vault file path. */
interface ResolvedSyncRules {
    pluginId: string | null;
    rules: SyncRuleSpec;
}

/** Declarative file handler entry declared by a plugin manifest. */
interface FileHandlerSpec {
    extensions: string[];
    mimeTypes: string[];
    mode: string;
    priority: number;
}

/** Active plugin file handler choice for a known file extension. */
interface FileHandlerPluginOption {
    handlerId: string;
    origin: string;
    pluginId: string;
    pluginName: string;
}

/** Local per-device file handling preference row DTO. */
interface FileHandlerPreference {
    availablePlugins: FileHandlerPluginOption[];
    configuredHandler: string | null;
    defaultPluginId: string | null;
    effectiveHandler: string;
    extension: string;
    isBinary: boolean;
}

/** Outcome DTO returned after moving or renaming any `.nom` or non-`.nom` vault file. */
interface MovedVaultFile {
    entity: EntityDetail | null;
    entityId: string | null;
    fileName: string;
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
    sizeBytes: number;
    syncRules: ResolvedSyncRules;
}

/** Outcome DTO returned after renaming a folder inside the open vault. */
interface RenamedFolder {
    folders: string[];
    movedEntityCount: number;
    newRelativePath: string;
    oldRelativePath: string;
}

/** Base64-encoded binary vault file DTO for plugin previews. */
interface VaultBinaryFile {
    bytesBase64: string;
    fileName: string;
    mimeType: string;
    relativePath: string;
    sizeBytes: number;
}

/** Configuration scope selector DTO. */
interface ConfigScope {
    kind: string;
    name: string;
}

/** Supported `config.nom` scalar or string-list option value. */
type ConfigValue = boolean | number | string | string[];

/** Serialized `config.nom` snapshot DTO. */
interface ConfigSnapshot {
    configPath: string | null;
    modules: Record<string, Record<string, ConfigValue>>;
    plugins: Record<string, Record<string, ConfigValue>>;
    rawNom: string;
}

/** Declarative `STRAT-CONFIG 0.8.0` section and tier policy override from `plugin.nom`. */
interface ConfigSectionSpec {
    description: string;
    section: string;
    tierPolicy: string;
}

/** Declarative `STRAT-RULESET 0.5.0` `.nom` file reference from `plugin.nom`. */
interface RulesetDeclSpec {
    path: string;
}

/** Declarative App Shell UI slot contribution from `plugin.nom`. */
interface UiSlotSpec {
    align: string | null;
    default: boolean;
    icon: string | null;
    id: string;
    order: number;
    region: string;
    tabs: boolean;
    tagName: string | null;
    title: string;
}

/** Optional vanilla JS UI entry specification from `plugin.nom`. */
interface UiSpec {
    entry: string;
    styles: string | null;
    tagName: string | null;
}

/** Declarative `.nom` Top-Level Block Web Component handler from `plugin.nom` (`STRAT-PLUGIN 0.3.0`). */
interface BlockHandlerSpec {
    appliesTo: string[];
    directive: string;
    priority: number;
    tagName: string;
}

/** Declarative `.nom` root Entity Web Component handler from `plugin.nom` (`STRAT-PLUGIN 0.3.0`). */
interface EntityHandlerSpec {
    directive: string;
    priority: number;
    tagName: string;
}

/** Core-only starter vault seed declaration from `plugin.nom` (`STRAT-PLUGIN 0.3.0`). */
interface VaultSeedSpec {
    source: string;
    target: string;
}

/** Loaded plugin metadata and lifecycle status DTO. */
interface PluginDescriptor {
    active: boolean;
    approvedHostPermissions?: string[];
    blockHandlers?: BlockHandlerSpec[];
    configSections?: ConfigSectionSpec[];
    description?: string;
    enabled: boolean;
    entityHandlers?: EntityHandlerSpec[];
    fileHandlers?: FileHandlerSpec[];
    hostPermissionsDeclared?: boolean;
    id: string;
    name: string;
    origin: string;
    packageFormat?: string;
    packageSha256?: string | null;
    permissions?: string[];
    required: boolean;
    riskCategory?: string;
    riskLabel?: string;
    riskLevel: string;
    rulesets?: RulesetDeclSpec[];
    status: string;
    sync?: SyncRuleSpec | null;
    ui?: UiSpec | null;
    uiSlots: UiSlotSpec[];
    vaultSeeds?: VaultSeedSpec[];
    version?: string;
    wasmApproved?: boolean;
    wasmArtifactAvailable?: boolean;
    wasmCommands?: string[];
    wasmDeclared?: boolean;
    wasmEnabled?: boolean;
    wasmMode: string;
}

/** Single diagnostic log line DTO. */
interface LogLineEntry {
    isHeader: boolean;
    level: string | null;
    sourceLabel: string | null;
    text: string;
}

/** Diagnostic log session metadata DTO. */
interface LogMetadata {
    appVersion: string;
    includePlugins: boolean;
    minimumLevel: string;
    platform: string;
    sessionStartUtc: string;
    vaultId: string;
}

/** Diagnostic log record emission result DTO. */
interface LogRecordResponse {
    recorded: boolean;
}

/** Complete diagnostic log snapshot DTO. */
interface LogSnapshot {
    activeFileName: string;
    activeFilePath: string | null;
    enabled: boolean;
    errorCount: number;
    headerSummary: string;
    includePlugins: boolean;
    lines: LogLineEntry[];
    metadata: LogMetadata;
    minimumLevel: string;
    pluginSources: string[];
    revision: number;
    totalEntries: number;
    warningCount: number;
}

/** Tagged core domain event payload delivered inside `CoreEventEnvelope`. */
interface CoreEvent {
    changeKind?: string;
    entityDirective?: string;
    entityId?: string;
    errorCount?: number;
    keys?: string[];
    newRelativePath?: string;
    oldRelativePath?: string;
    path?: string;
    previousVaultPath?: string;
    reason?: string;
    relativePath?: string;
    revision?: number;
    scope?: ConfigScope;
    stats?: IndexStats;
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
    event: CoreEvent;
    seq: number;
    source: string;
    vaultEpoch: number;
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

/** One persisted versioned Shell or plugin workspace state entry. */
interface WorkspaceStateEntry {
    data: unknown;
    updatedUtc: string | null;
    version: number;
}

/** Input payload for saving a Shell or plugin workspace state entry. */
interface WorkspaceStatePayload {
    data: unknown;
    version: number;
}

/** Batch update payload committing Shell and active plugin state entries atomically. */
interface WorkspaceStateBatchUpdate {
    expectedVaultEpoch?: number | null;
    plugins?: Record<string, WorkspaceStatePayload | null>;
    shell?: WorkspaceStatePayload | null;
}

/** Boolean acknowledgment returned when saving or clearing workspace state. */
interface WorkspaceStateMutation {
    saved: boolean;
}

/** Complete resolved per-vault workspace state snapshot returned by `getWorkspaceState`. */
interface WorkspaceStateSnapshot {
    enabled: boolean;
    plugins: Record<string, WorkspaceStateEntry>;
    shell: WorkspaceStateEntry | null;
    vaultEpoch: number;
    vaultId: string | null;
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
    clear: () => Promise<boolean>;
    isEnabled: () => boolean;
    load: () => Promise<WorkspaceStateEntry | null>;
    markDirty: () => void;
    registerProvider: (provider: PluginStateProvider) => () => void;
    runRestore: () => Promise<boolean>;
    save: (data: unknown, options?: { immediate?: boolean; version?: number }) => Promise<boolean>;
}

/** Unified frontend-to-core transport contract implemented by Tauri IPC and HTTP adapters. */
interface StratomiconTransport {
    call: (command: string, argumentsObject?: Record<string, unknown>) => Promise<unknown>;
    clearLogs: () => Promise<LogSnapshot>;
    clearWorkspaceState?: () => Promise<WorkspaceStateMutation>;
    closeVault: () => Promise<RuntimeStatus>;
    closeWindow: () => Promise<null>;
    copyVaultFile?: (
        sourceRelativePath: string,
        targetRelativePath: string
    ) => Promise<VaultFileEntry>;
    createEntity: (request: CreateEntityRequest) => Promise<EntityDetail>;
    createFolder: (relativePath: string) => Promise<string[]>;
    createVault: (
        parentPath: string,
        vaultName: string,
        seedIfEmpty?: boolean
    ) => Promise<VaultMutationResult>;
    deleteEntity: (entityId: string) => Promise<IndexStats>;
    deleteFolder?: (relativePath: string, recursive?: boolean) => Promise<DeletedFolder>;
    deleteVaultFile?: (relativePath: string) => Promise<IndexStats>;
    getActiveSchema: () => Promise<ActiveSchema>;
    getConfig: () => Promise<ConfigSnapshot>;
    getEntity: (entityId: string) => Promise<EntityDetail>;
    getLogs: () => Promise<LogSnapshot>;
    getPlatformCapabilities: () => Promise<PlatformCapabilities>;
    getRuntimeStatus: () => Promise<RuntimeStatus>;
    getServerStatus: () => Promise<ServerStatus>;
    getSyncRulesFor: (relativePath: string) => Promise<ResolvedSyncRules>;
    getWindowState: () => Promise<WindowState>;
    getWorkspaceState?: () => Promise<WorkspaceStateSnapshot>;
    invokePluginCommand: (
        pluginId: string,
        command: string,
        payload?: Record<string, unknown>
    ) => Promise<unknown>;
    kind: "http" | "tauri" | string;
    listEntities: (filter?: EntityFilter) => Promise<EntitySummary[]>;
    listFileHandlers: () => Promise<FileHandlerPreference[]>;
    listFolders: () => Promise<string[]>;
    listPlugins: () => Promise<PluginDescriptor[]>;
    listVaultFiles: () => Promise<VaultFileEntry[]>;
    listVaults: () => Promise<VaultRegistrySnapshot>;
    logEvent: (
        level: string,
        subsystem: string,
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
    minimizeWindow: () => Promise<null>;
    moveEntity: (entityId: string, newRelativePath: string) => Promise<EntityDetail>;
    moveFolder?: (oldRelativePath: string, newRelativePath: string) => Promise<RenamedFolder>;
    moveVault: (vaultId: string, newParentPath: string) => Promise<VaultMutationResult>;
    moveVaultFile: (oldRelativePath: string, newRelativePath: string) => Promise<MovedVaultFile>;
    openFileExternally: (relativePath: string) => Promise<null>;
    openVault: (
        rawPath?: string | null,
        seedIfEmpty?: boolean,
        mustExist?: boolean
    ) => Promise<VaultSnapshot>;
    openVaultFile: (relativePath: string, mimeType?: string | null) => Promise<OpenedVaultFile>;
    pickFile: (options?: FilePickerOptions) => Promise<string | null>;
    pickFiles: (options?: FilePickerOptions) => Promise<string[]>;
    pickFolder: (initialPath?: string | null, title?: string | null) => Promise<string | null>;
    pluginClearLogs: (pluginId: string) => Promise<LogSnapshot>;
    pluginClearWorkspaceState?: (
        pluginId: string,
        expectedVaultEpoch?: number | null
    ) => Promise<WorkspaceStateMutation>;
    pluginCopyVaultFile?: (
        pluginId: string,
        sourceRelativePath: string,
        targetRelativePath: string
    ) => Promise<VaultFileEntry>;
    pluginDeleteFolder?: (
        pluginId: string,
        relativePath: string,
        recursive?: boolean
    ) => Promise<DeletedFolder>;
    pluginDeleteVaultFile?: (pluginId: string, relativePath: string) => Promise<IndexStats>;
    pluginGetConfig: (
        pluginId: string,
        scope: ConfigScope,
        key?: string | null
    ) => Promise<unknown>;
    pluginGetLogs: (pluginId: string) => Promise<LogSnapshot>;
    pluginGetSyncRulesFor: (pluginId: string, relativePath: string) => Promise<ResolvedSyncRules>;
    pluginGetWorkspaceState?: (pluginId: string) => Promise<WorkspaceStateEntry | null>;
    pluginLogEvent: (
        pluginId: string,
        level: string,
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
    pluginMoveFolder?: (
        pluginId: string,
        oldRelativePath: string,
        newRelativePath: string
    ) => Promise<RenamedFolder>;
    pluginMoveVaultFile: (
        pluginId: string,
        oldRelativePath: string,
        newRelativePath: string
    ) => Promise<MovedVaultFile>;
    pluginReadVaultFileBase64: (pluginId: string, relativePath: string) => Promise<VaultBinaryFile>;
    pluginRemoveConfigOption: (
        pluginId: string,
        key: string,
        scope?: ConfigScope | null
    ) => Promise<unknown>;
    pluginRenameFolder: (
        pluginId: string,
        oldRelativePath: string,
        newName: string
    ) => Promise<RenamedFolder>;
    pluginSaveRawTextFile: (
        pluginId: string,
        relativePath: string,
        content: string
    ) => Promise<RawTextFileDetail>;
    pluginSaveWorkspaceState?: (
        pluginId: string,
        version: number,
        data: unknown,
        expectedVaultEpoch?: number | null,
        requestOptions?: { keepalive?: boolean } | null
    ) => Promise<WorkspaceStateMutation>;
    pluginSetConfigOption: (
        pluginId: string,
        key: string,
        value: ConfigValue,
        scope?: ConfigScope | null
    ) => Promise<unknown>;
    pluginSystemFsCancelJob?: (pluginId: string, jobId: string) => Promise<boolean>;
    pluginSystemFsCompressEntries?: (
        pluginId: string,
        paths: string[],
        targetArchivePath: string,
        options?: SystemCompressOptions | null
    ) => Promise<SystemFsEntry>;
    pluginSystemFsCopyEntries?: (
        pluginId: string,
        sourcePaths: string[],
        targetDir: string,
        options?: SystemTransferOptions | null
    ) => Promise<SystemFsBatchOutcome[]>;
    pluginSystemFsCreateDirectory?: (
        pluginId: string,
        parentPath: string,
        name: string
    ) => Promise<SystemFsEntry>;
    pluginSystemFsCreateFile?: (
        pluginId: string,
        parentPath: string,
        name: string
    ) => Promise<SystemFsEntry>;
    pluginSystemFsDeletePermanently?: (
        pluginId: string,
        paths: string[],
        options?: SystemDeleteOptions | null
    ) => Promise<null>;
    pluginSystemFsEmptyTrash?: (pluginId: string) => Promise<null>;
    pluginSystemFsGetCapabilities?: (pluginId: string) => Promise<SystemFsCapabilities>;
    pluginSystemFsListDirectory?: (
        pluginId: string,
        path: string,
        options?: SystemListDirectoryOptions | null
    ) => Promise<SystemDirListing>;
    pluginSystemFsListOpenWithApps?: (pluginId: string, path: string) => Promise<SystemAppInfo[]>;
    pluginSystemFsListPlaces?: (pluginId: string) => Promise<SystemPlaceEntry[]>;
    pluginSystemFsListRecents?: (
        pluginId: string,
        options?: SystemRecentsOptions | null
    ) => Promise<SystemFsEntry[]>;
    pluginSystemFsListTrash?: (pluginId: string) => Promise<SystemTrashEntry[]>;
    pluginSystemFsMoveEntries?: (
        pluginId: string,
        sourcePaths: string[],
        targetDir: string,
        options?: SystemTransferOptions | null
    ) => Promise<SystemFsBatchOutcome[]>;
    pluginSystemFsOpenTerminal?: (pluginId: string, directoryPath: string) => Promise<null>;
    pluginSystemFsOpenWithApp?: (
        pluginId: string,
        path: string,
        appId?: string | null
    ) => Promise<null>;
    pluginSystemFsRenameEntry?: (
        pluginId: string,
        path: string,
        newName: string
    ) => Promise<SystemFsEntry>;
    pluginSystemFsRestoreTrashEntries?: (pluginId: string, ids: string[]) => Promise<null>;
    pluginSystemFsSearchDirectory?: (
        pluginId: string,
        rootPath: string,
        options?: SystemSearchOptions | null
    ) => Promise<SystemFsEntry[]>;
    pluginSystemFsSetExecutable?: (
        pluginId: string,
        path: string,
        executable: boolean
    ) => Promise<SystemFsEntry>;
    pluginSystemFsStatPath?: (pluginId: string, path: string) => Promise<SystemFsEntry>;
    pluginSystemFsTrashEntries?: (pluginId: string, paths: string[]) => Promise<null>;
    pluginSystemFsUnwatchDirectory?: (pluginId: string, watchId: string) => Promise<boolean>;
    pluginSystemFsWatchDirectory?: (pluginId: string, path: string) => Promise<string | null>;
    readVaultFileBase64: (relativePath: string) => Promise<VaultBinaryFile>;
    rebuildIndex: () => Promise<IndexStats>;
    removeConfigOption: (scope: ConfigScope, key: string) => Promise<ConfigSnapshot>;
    removeVaultFromList: (vaultId: string) => Promise<VaultRegistrySnapshot>;
    renameFolder: (oldRelativePath: string, newName: string) => Promise<RenamedFolder>;
    renameVault: (vaultId: string, newName: string) => Promise<VaultMutationResult>;
    resolvePluginAssetUrl: (pluginId: string, assetPath: string) => string | null;
    resolveVaultFileUrl: (relativePath: string) => string | null;
    revealFileInExplorer: (relativePath: string) => Promise<null>;
    revealVaultInExplorer: (vaultId: string) => Promise<null>;
    saveEntity: (file: NomFile) => Promise<EntityDetail>;
    saveFile: (options?: FilePickerOptions) => Promise<string | null>;
    saveRawConfigNom: (rawSource: string) => Promise<ConfigSnapshot>;
    saveRawNom: (entityId: string, rawSource: string) => Promise<EntityDetail>;
    saveRawNomFile: (relativePath: string, rawSource: string) => Promise<RawNomSaveResult>;
    saveRawTextFile: (relativePath: string, content: string) => Promise<RawTextFileDetail>;
    saveShellWorkspaceState?: (
        version: number,
        data: unknown,
        expectedVaultEpoch?: number | null,
        requestOptions?: { keepalive?: boolean } | null
    ) => Promise<WorkspaceStateMutation>;
    saveWorkspaceStateBatch?: (
        update: WorkspaceStateBatchUpdate,
        requestOptions?: { keepalive?: boolean } | null
    ) => Promise<WorkspaceStateMutation>;
    setAllowExternalPlugins: (allowed: boolean) => Promise<PluginDescriptor[]>;
    setConfigOption: (
        scope: ConfigScope,
        key: string,
        value: ConfigValue
    ) => Promise<ConfigSnapshot>;
    setFileHandler: (extension: string, handler: string) => Promise<FileHandlerPreference[]>;
    setGlobalWasmEnabled: (enabled: boolean) => Promise<PluginDescriptor[]>;
    setPluginEnabled: (pluginId: string, enabled: boolean) => Promise<PluginDescriptor>;
    setPluginHostPermissions?: (
        pluginId: string,
        permissions: string[]
    ) => Promise<PluginDescriptor>;
    setPluginWasmApproval: (pluginId: string, approved: boolean) => Promise<PluginDescriptor>;
    setVaultPath: (rawPath: string) => Promise<RuntimeStatus>;
    startServer: () => Promise<ServerStatus>;
    startWindowDragging: () => Promise<null>;
    stopServer: () => Promise<ServerStatus>;
    subscribeEvents: (
        handler: (envelope: CoreEventEnvelope) => void,
        options?: { retryDelayMs?: number; since?: number }
    ) => () => void;
    subscribeExternalFileDrop?: (
        handler: (event: ExternalFileDropTransportEvent) => void
    ) => () => void;
    subscribeWindowCloseRequested?: (handler: () => void) => () => void;
    toggleMaximizeWindow: () => Promise<WindowState>;
    trimMemory?: () => Promise<MemoryTrimReport>;
    validateRawNom: (
        rawSource: string,
        relativePath?: string | null
    ) => Promise<RawNomValidation>;
    writeClipboardText?: (text: string) => Promise<boolean>;
}

/** Capability-scoped transport proxy exposed to UI plugins and file-handler Web Components. */
interface ScopedPluginTransport {
    call: (command: string, argumentsObject?: Record<string, unknown>) => Promise<unknown>;
    createEntity?: (request: CreateEntityRequest) => Promise<EntityDetail>;
    createFolder?: (relativePath: string) => Promise<string[]>;
    deleteEntity?: (entityId: string) => Promise<IndexStats>;
    getActiveSchema?: () => Promise<ActiveSchema>;
    getEntity?: (entityId: string) => Promise<EntityDetail>;
    getSyncRulesFor?: (relativePath: string) => Promise<ResolvedSyncRules>;
    hasEventStream?: boolean;
    invokePluginCommand: (
        pluginId: string,
        command: string,
        payload?: Record<string, unknown>
    ) => Promise<unknown>;
    kind: "http" | "tauri" | string;
    listEntities?: (filter?: EntityFilter) => Promise<EntitySummary[]>;
    listFolders?: () => Promise<string[]>;
    listPlugins?: () => Promise<PluginDescriptor[]>;
    listVaultFiles?: () => Promise<VaultFileEntry[]>;
    moveEntity?: (entityId: string, newRelativePath: string) => Promise<EntityDetail>;
    openFileExternally?: (relativePath: string) => Promise<null>;
    openVaultFile?: (relativePath: string, mimeType?: string | null) => Promise<OpenedVaultFile>;
    pluginClearLogs: (pluginId: string) => Promise<LogSnapshot>;
    pluginClearWorkspaceState?: (
        pluginId: string,
        expectedVaultEpoch?: number | null
    ) => Promise<WorkspaceStateMutation>;
    pluginCopyVaultFile: (
        pluginId: string,
        sourceRelativePath: string,
        targetRelativePath: string
    ) => Promise<VaultFileEntry>;
    pluginDeleteFolder: (
        pluginId: string,
        relativePath: string,
        recursive?: boolean
    ) => Promise<DeletedFolder>;
    pluginDeleteVaultFile: (pluginId: string, relativePath: string) => Promise<IndexStats>;
    pluginGetConfig: (
        pluginId: string,
        scope: ConfigScope,
        key?: string | null
    ) => Promise<unknown>;
    pluginGetLogs: (pluginId: string) => Promise<LogSnapshot>;
    pluginGetSyncRulesFor: (pluginId: string, relativePath: string) => Promise<ResolvedSyncRules>;
    pluginGetWorkspaceState?: (pluginId: string) => Promise<WorkspaceStateEntry | null>;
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
        newRelativePath: string
    ) => Promise<MovedVaultFile>;
    pluginReadVaultFileBase64: (pluginId: string, relativePath: string) => Promise<VaultBinaryFile>;
    pluginRemoveConfigOption: (
        pluginId: string,
        key: string,
        scope?: ConfigScope | null
    ) => Promise<unknown>;
    pluginRenameFolder: (
        pluginId: string,
        oldRelativePath: string,
        newName: string
    ) => Promise<RenamedFolder>;
    pluginSaveRawTextFile: (
        pluginId: string,
        relativePath: string,
        content: string
    ) => Promise<RawTextFileDetail>;
    pluginSaveWorkspaceState?: (
        pluginId: string,
        version: number,
        data: unknown,
        expectedVaultEpoch?: number | null,
        requestOptions?: { keepalive?: boolean } | null
    ) => Promise<WorkspaceStateMutation>;
    pluginSetConfigOption: (
        pluginId: string,
        key: string,
        value: ConfigValue,
        scope?: ConfigScope | null
    ) => Promise<unknown>;
    readVaultFileBase64?: (relativePath: string) => Promise<VaultBinaryFile>;
    resolvePluginAssetUrl: (pluginId: string, assetPath: string) => string | null;
    resolveVaultFileUrl?: (relativePath: string) => string | null;
    revealFileInExplorer?: (relativePath: string) => Promise<null>;
    saveEntity?: (file: NomFile) => Promise<EntityDetail>;
    saveRawNom?: (entityId: string, rawSource: string) => Promise<EntityDetail>;
    saveRawNomFile?: (relativePath: string, rawSource: string) => Promise<RawNomSaveResult>;
    saveRawTextFile?: (relativePath: string, content: string) => Promise<RawTextFileDetail>;
    validateRawNom?: (
        rawSource: string,
        relativePath?: string | null
    ) => Promise<RawNomValidation>;
}

/** Context menu action, submenu, or separator item descriptor. */
type ContextMenuItem =
    | {
          type: "separator";
      }
    | {
          checked?: boolean;
          children?: ContextMenuItem[];
          danger?: boolean;
          disabled?: boolean;
          icon?: string;
          label: string;
          onSelect?: () => void;
          shortcut?: string;
          type?: "item";
      };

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

/** Reusable safe-DOM modal and popover controller owned by the App Shell. */
interface ShellOverlayController {
    closeForOwner: (ownerPluginId: string) => void;
    dispose: () => void;
    isModalOpen: () => boolean;
    isPopoverOpen: () => boolean;
    showConfirm: (spec: ShellDialogSpec, ownerPluginId?: string | null) => Promise<boolean>;
    showDialog: (spec: ShellDialogSpec, ownerPluginId?: string | null) => { close: () => void };
    showPopover: (spec: ShellPopoverSpec, ownerPluginId?: string | null) => { close: () => void };
    showPrompt: (spec: ShellPromptSpec, ownerPluginId?: string | null) => Promise<string | null>;
}

/** Reusable safe-DOM context menu controller owned by the App Shell. */
interface ContextMenuController {
    close: () => void;
    containsNode: (node: Node | null | undefined) => boolean;
    dispose: () => void;
    isOpen: () => boolean;
    open: (clientX: number, clientY: number, items: ContextMenuItem[]) => void;
}

/** Canonical viewport split pane slot identifier. */
type ViewportPaneId = "left" | "right";

/** Single shell-managed titlebar tab entry. */
interface ShellTabEntry {
    closable?: boolean;
    dirty?: boolean;
    icon?: string;
    id: string;
    kind?: string;
    title: string;
    tooltip?: string;
}

/** Alias for a titlebar tab descriptor used by workspace plugins. */
type ShellTabDescriptor = ShellTabEntry;

/** Single pane tab list and active tab ID provided inside `ShellTabsState.panes`. */
interface ShellTabPaneState {
    activeTabId: string | null;
    tabs: ShellTabEntry[];
}

/** Tab move or reorder request emitted by Shell pointer drag-and-drop. */
interface ShellTabMoveRequest {
    sourcePaneId: ViewportPaneId;
    tabId: string;
    targetIndex: number;
    targetPaneId: ViewportPaneId;
}

/** Frozen mount context passed into `registerViewport({ mount })` for each mounted pane. */
interface ShellViewportPaneMountContext {
    container: HTMLElement;
    paneId: ViewportPaneId;
}

/** Snapshot of the active viewport's split and focus layout returned by `shell.getViewportLayout()`. */
interface ShellViewportLayout {
    focusedPaneId: ViewportPaneId;
    split: boolean;
    splitRatio: number;
    viewportId: string | null;
}

/** Pane-aware tab bar state provided by an opt-in Viewport plugin. */
interface ShellTabsState {
    onActivate?: (paneId: ViewportPaneId, tabId: string) => void;
    onClose?: (paneId: ViewportPaneId, tabId: string) => void;
    onContextMenu?: (paneId: ViewportPaneId, tabId: string, event: MouseEvent) => void;
    onMoveTab?: (moveRequest: ShellTabMoveRequest) => void;
    onNewTab?: (paneId: ViewportPaneId) => void;
    panes: {
        left: ShellTabPaneState;
        right?: ShellTabPaneState | null;
    };
}

/** Mounted `.nom` entity or block handler Web Component contract (`STRAT-PLUGIN 0.3.0`). */
interface NomPluginHostElement extends HTMLElement {
    disconnectedCallback?: () => void;
    pluginContext?: NomPluginContext;
    setPluginContext?: (context: NomPluginContext) => void;
    updateNomContext?: (nomContext: Readonly<NomHandlerViewContext>) => void;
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
        kind: "block" | "tags" | "title";
    } | null;
    entities?: EntitySummary[];
    entityLookup?: Map<string, EntitySummary>;
    entityRule?: EntityRule | null;
    file?: NomFile | null;
    focusHint?: { entryIndex?: number; field?: string } | null;
    globalObject?: StratomiconGlobalObject | null;
    headerMetaContainer?: HTMLElement | null;
    headingNumberLabel?: string | null;
    inactiveHandler?: Readonly<InactiveNomHandlerMatch> | null;
    isEditing?: boolean;
    mountBlock?: (
        container: HTMLElement,
        block: NomBlock,
        blockIndex: number
    ) => Promise<{ dispose: () => void; update?: (nextBlock: NomBlock, nextIndex: number) => void } | null>;
    onApplyFormat?: (
        inputElement: HTMLInputElement | HTMLTextAreaElement,
        formatKind: "bold" | "code" | "italic" | "link"
    ) => void;
    onCancelInline?: () => void;
    onCommitInline?: () => void;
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
    onOpenPluginSettings?: (() => void) | null;
    onQuickRemoveTag?: (tagToRemove: string) => void;
    onRegisterCardChrome?: (chrome: "default" | "framed") => void;
    onRegisterCommitMode?: (mode: "ctrl-enter" | "enter") => void;
    onRegisterFocusTarget?: (element: HTMLElement | null) => void;
    onRegisterFormatHandler?: (
        applyFormat: (formatKind: "bold" | "code" | "italic" | "link") => void
    ) => void;
    onRerender?: (nextFocusHint?: { entryIndex?: number; field?: string } | null) => void;
    onStartEdit?: (focusHint?: { entryIndex?: number; field?: string } | null) => void;
    onStartInlineTags?: () => void;
    readOnly?: boolean;
    registerInlineField?: (
        inputElement: HTMLInputElement | HTMLTextAreaElement,
        onValueChange: (nextValue: string) => void
    ) => void;
    theme?: string;
    vaultEpoch?: number | null;
    [key: string]: unknown;
}

/** Frozen context object delivered to a mounted `.nom` `entity_handler` or `block_handler` element. */
interface NomPluginContext {
    config: Readonly<PluginConfigApi>;
    handler: Readonly<EntityHandlerSpec | BlockHandlerSpec>;
    log: Readonly<PluginLogApi>;
    nom: Readonly<NomHandlerViewContext>;
    pluginId: string;
    resolveAssetUrl: (assetPath: string) => string | null;
    readonly signal: AbortSignal;
    transport: Readonly<ScopedPluginTransport>;
    ui: Readonly<StratomiconUiApi>;
}

/** Internal match linking a winning `entity_handler` to its verified plugin descriptor. */
interface ResolvedNomEntityHandlerMatch {
    handler: EntityHandlerSpec;
    plugin: PluginDescriptor;
}

/** Internal match linking a winning `block_handler` to its verified plugin descriptor. */
interface ResolvedNomBlockHandlerMatch {
    handler: BlockHandlerSpec;
    matchedWildcard: boolean;
    plugin: PluginDescriptor;
}

/** Union of resolved `.nom` handler matches passed to `mountNomPluginElement`. */
type ResolvedNomHandlerMatch = ResolvedNomEntityHandlerMatch | ResolvedNomBlockHandlerMatch;

/** Host options passed to `mountNomPluginElement`. */
interface MountNomPluginElementOptions {
    globalObject?: StratomiconGlobalObject;
    importModule?: (url: string) => Promise<unknown>;
    isCurrentEpoch?: () => boolean;
    isPluginActive?: (pluginId: string) => boolean;
    sanitizeNomContext?: ((nomContext: NomHandlerViewContext) => NomHandlerViewContext) | null;
    transport: StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined;
}

/** Mounted `.nom` handler handle supporting incremental context updates and teardown. */
interface MountedNomPluginViewHandle {
    directive: string;
    dispose: () => void;
    element: NomPluginHostElement;
    pluginId: string;
    tagName: string;
    update: (nextNomContext: NomHandlerViewContext) => void;
}

/** `.nom` entity and block Web Component host API exposed to UI plugins via `shell.nomViews`. */
interface ShellNomViewsApi {
    mountBlockView: (
        container: HTMLElement,
        entityDirective: string,
        blockDirective: string,
        nomContext: NomHandlerViewContext,
        mountOptions?: Partial<MountNomPluginElementOptions>
    ) => Promise<MountedNomPluginViewHandle | null>;
    mountEntityView: (
        container: HTMLElement,
        entityDirective: string,
        nomContext: NomHandlerViewContext,
        mountOptions?: Partial<MountNomPluginElementOptions>
    ) => Promise<MountedNomPluginViewHandle | null>;
    resolveBlockHandler: (
        entityDirective: string,
        blockDirective: string
    ) => Readonly<{
        handler: Readonly<BlockHandlerSpec>;
        matchedWildcard: boolean;
        origin: string;
        pluginId: string;
    }> | null;
    resolveEntityHandler: (
        entityDirective: string
    ) => Readonly<{
        handler: Readonly<EntityHandlerSpec>;
        origin: string;
        pluginId: string;
    }> | null;
    resolveInactiveBlockHandler?: (
        entityDirective: string,
        blockDirective: string
    ) => Readonly<InactiveNomHandlerMatch> | null;
    resolveInactiveEntityHandler?: (
        entityDirective: string
    ) => Readonly<InactiveNomHandlerMatch> | null;
}

/** Mounted plugin custom element contract supporting context injection and teardown. */
interface PluginHostElement extends HTMLElement {
    disconnectedCallback?: () => void;
    pluginContext?: PluginFileHostContext;
    setPluginContext?: (context: PluginFileHostContext) => void;
}

/** Context payload passed to a mounted non-`.nom` plugin file viewer Web Component. */
interface PluginFileHostContext {
    config: Readonly<PluginConfigApi>;
    file: {
        fileName: string;
        relativePath: string;
        sizeBytes: number;
    };
    handler: FileHandlerSpec;
    hasWasm: boolean;
    log: Readonly<PluginLogApi>;
    pluginId: string;
    syncRules: ResolvedSyncRules | null;
    transport: Readonly<ScopedPluginTransport>;
    ui: Readonly<StratomiconUiApi>;
    wasmEnabled: boolean;
}

/** Non-`.nom` file view helpers exposed to UI plugins via `shell.fileViews`. */
interface ShellFileViewsApi {
    extractVaultFolderPath: (relativePath: unknown) => string;
    formatVaultFileSize: (rawBytes: number) => string;
    mountPluginHostView: (
        container: HTMLElement,
        openedFile: OpenedPluginHandledFile,
        options: {
            importModule?: (url: string) => Promise<unknown>;
            isCurrentEpoch?: () => boolean;
            isPluginActive?: (pluginId: string) => boolean;
            onOpenExternally?: (path: string) => void;
            plugin?: PluginDescriptor | null;
            transport: Readonly<ScopedPluginTransport> | StratomiconTransport;
        }
    ) => Promise<{ dispose: () => void }>;
    renderBinaryUnsupportedView: (
        container: HTMLElement,
        openedFile: {
            alwaysOpenExternally?: boolean;
            detectedType: string;
            extension?: string | null;
            fileName: string;
            folderPath?: string;
            isKnownExtension?: boolean;
            relativePath: string;
            sizeBytes: number;
        },
        callbacks: {
            onOpenExternally: (relativePath: string) => void;
            onToggleAlwaysOpenExternally?: (
                extension: string,
                enabled: boolean,
                checkboxElement: HTMLInputElement
            ) => void;
        }
    ) => void;
    renderRawTextFileView: (
        container: HTMLElement,
        openedFile: {
            content: string;
            fileName: string;
            relativePath: string;
            sizeBytes: number;
        },
        callbacks: {
            onBlur?: (content: string) => void;
            onInput?: (content: string) => void;
            onOpenExternally: (relativePath: string) => void;
        }
    ) => {
        getContent: () => string;
        isDirty: () => boolean;
        markSaved: (savedContent: string, savedSizeBytes?: number) => void;
        textarea: HTMLTextAreaElement;
    };
    setAlwaysOpenExternally?: (
        extension: string,
        enabled: boolean
    ) => Promise<FileHandlerPreference[]>;
}

/** Plugin-scoped `config.nom` helper attached to `pluginContext.config`. */
interface PluginConfigApi {
    get: (scope: ConfigScope, key?: string | null) => Promise<unknown>;
    removeOption: (key: string, scope?: ConfigScope | null) => Promise<unknown>;
    setOption: (key: string, value: ConfigValue, scope?: ConfigScope | null) => Promise<unknown>;
}

/** Plugin-scoped vault file mutation helper attached to `pluginContext.files`. */
interface PluginFilesApi {
    copyVaultFile: (
        sourceRelativePath: string,
        targetRelativePath: string
    ) => Promise<VaultFileEntry>;
    deleteFolder: (
        relativePath: string,
        deleteOptions?: { recursive?: boolean }
    ) => Promise<DeletedFolder>;
    deleteVaultFile: (relativePath: string) => Promise<IndexStats>;
    moveFolder: (oldRelativePath: string, newRelativePath: string) => Promise<RenamedFolder>;
    moveVaultFile: (oldRelativePath: string, newRelativePath: string) => Promise<MovedVaultFile>;
    renameFolder: (oldRelativePath: string, newName: string) => Promise<RenamedFolder>;
}

/** Plugin-attributed diagnostic logging helper attached to `pluginContext.log`. */
interface PluginLogApi {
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
    warn: (
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
}

/** Shell surface capability API granted to each loaded UI plugin. */
interface ShellPluginApi {
    activateDefaultViewport: (excludedViewportId?: string | null) => boolean;
    activatePanelView: (side: "left" | "right", viewId: string) => boolean;
    activateViewport: (viewportId: string) => boolean;
    closeSettings: () => void;
    copyText?: (text: string) => Promise<boolean>;
    createIcon: (iconName: string, extraClass?: string) => SVGElement;
    emit: (eventName: string, payload?: unknown) => void;
    fileViews: Readonly<ShellFileViewsApi>;
    getActivePanelViewId: (side: "left" | "right") => string | null;
    getActiveViewportId: () => string | null;
    getFocusedViewportPane: () => ViewportPaneId;
    getPlatformCapabilities?: () => PlatformCapabilities | null;
    getTheme: () => string;
    getVaultEpoch?: () => number;
    getVaultSnapshot: () => VaultSnapshot | null;
    getViewportLayout: () => ShellViewportLayout;
    isContextMenuOpen: () => boolean;
    isModalOpen?: () => boolean;
    isNodeInContextMenu: (node: Node | null | undefined) => boolean;
    isPanelAvailable: (side: "left" | "right") => boolean;
    isPanelOpen: (side: "left" | "right") => boolean;
    isViewportSplit: () => boolean;
    nomViews?: Readonly<ShellNomViewsApi>;
    on: (eventName: string, handler: (payload?: any) => void) => () => void;
    openSettings: (tabId?: string) => void;
    openVault: (
        rawPath: string | null,
        openOptions?: { mustExist?: boolean; seedIfEmpty?: boolean; throwOnError?: boolean }
    ) => Promise<VaultSnapshot | null>;
    openVaultSwitcher: () => void;
    rebuildIndex: () => Promise<IndexStats | null>;
    registerPanelFooter: (
        side: "left" | "right",
        spec: {
            id: string;
            mount: (container: HTMLElement) => (() => void) | { dispose: () => void } | void;
            order?: number;
            pane?: ViewportPaneId;
        }
    ) => () => void;
    registerPanelView: (
        side: "left" | "right",
        spec: {
            default?: boolean;
            icon?: string;
            id: string;
            mount: (container: HTMLElement) => (() => void) | { dispose: () => void } | void;
            onActivate?: () => void;
            order?: number;
            paneClassName?: string;
            paneElementId?: string;
            tabElementId?: string;
            title?: string;
        }
    ) => () => void;
    registerRibbonAction: (spec: {
        elementId?: string;
        icon?: string;
        id: string;
        isActive?: () => boolean;
        onClick: () => void;
        order?: number;
        placement?: "top" | "bottom";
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
        paneElementId?: string;
        tabElementId?: string;
        title?: string;
    }) => () => void;
    registerStatusItem: (spec: {
        align?: "left" | "right";
        id: string;
        mount: (container: HTMLElement) => (() => void) | { dispose: () => void } | void;
        order?: number;
    }) => () => void;
    registerTitlebarItem: (spec: {
        id: string;
        mount: (container: HTMLElement) => (() => void) | { dispose: () => void } | void;
        order?: number;
        pane?: ViewportPaneId;
    }) => () => void;
    registerViewport: (spec: {
        canRestore?: () => boolean;
        default?: boolean;
        id: string;
        mount: (
            context: Readonly<ShellViewportPaneMountContext>
        ) => (() => void) | { dispose: () => void } | void;
        onExternalFileDrop?: (event: ExternalFileDropEvent) => void;
        onFocusPane?: (paneId: ViewportPaneId) => void;
        order?: number;
        splittable?: boolean;
        tabs?: boolean;
        title?: string;
    }) => () => void;
    setFocusedViewportPane: (paneId: ViewportPaneId) => boolean;
    setPanelOpen: (side: "left" | "right", isOpen: boolean) => void;
    setStatus: (message: string, tone?: string, undoHandler?: (() => void) | null) => void;
    setTabsState: (nextTabsState: ShellTabsState | null) => void;
    setTheme: (nextTheme: string) => void;
    setTitlebarTitle: (title: string, paneId?: ViewportPaneId) => void;
    setViewportSplit: (
        split: boolean,
        splitOptions?: { focusPane?: ViewportPaneId; ratio?: number }
    ) => boolean;
    showConfirm?: (spec: ShellDialogSpec) => Promise<boolean>;
    showContextMenu: (clientX: number, clientY: number, items: ContextMenuItem[]) => void;
    showDialog?: (spec: ShellDialogSpec) => { close: () => void };
    showPopover?: (spec: ShellPopoverSpec) => { close: () => void };
    showPrompt?: (spec: ShellPromptSpec) => Promise<string | null>;
    toggleTheme: () => void;
}

/** Frozen context object passed into a UI plugin's `activate(context)` entrypoint. */
interface ShellPluginContext {
    autoSaveDebounceMs?: number;
    config: Readonly<PluginConfigApi>;
    documentObject: Document;
    files?: Readonly<PluginFilesApi>;
    globalObject: StratomiconGlobalObject;
    importPluginModule: (url: string) => Promise<unknown>;
    log: Readonly<PluginLogApi>;
    plugin: PluginDescriptor;
    shell: ShellPluginApi;
    readonly signal: AbortSignal;
    state?: Readonly<PluginStateApi>;
    systemFs?: Readonly<SystemFsHostApi>;
    transport: Readonly<ScopedPluginTransport>;
    ui: Readonly<StratomiconUiApi>;
}

/** Safe child value or flat array accepted by `context.ui.dom` and `context.ui.components`. */
type UiChildInput =
    | Node
    | string
    | false
    | null
    | undefined
    | ReadonlyArray<Node | string | false | null | undefined>;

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
    className?: string;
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

/** Canonical `STRAT-UI` Tier 2 CSS custom property dictionary exposed at `context.ui.theme.UI_TOKENS`. */
interface UiThemeTokenMap {
    readonly accent: string;
    readonly accentSoft: string;
    readonly bg: string;
    readonly border: string;
    readonly borderSubtle: string;
    readonly chromeBg: string;
    readonly danger: string;
    readonly dangerSoft: string;
    readonly fontMono: string;
    readonly fontSans: string;
    readonly radius: string;
    readonly radiusSm: string;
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

/** Empty-state view options accepted by `context.ui.components.createEmptyState`. */
interface UiEmptyStateOptions {
    actions?: UiChildInput;
    attrs?: Readonly<Record<string, string | null | undefined>>;
    className?: string | ReadonlyArray<string | false | null | undefined>;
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
    title?: string;
    type?: "email" | "number" | "search" | "text" | "url";
    value?: string;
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
    title?: string;
    value?: string;
}

/** Polarity-aware surface container options accepted by `context.ui.components.createSurface`. */
interface UiSurfaceOptions {
    attrs?: Readonly<Record<string, string | null | undefined>>;
    children?: UiChildInput;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    plane?: "chrome" | "contained" | "surface" | "workspace";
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
}

/** Horizontal toolbar options accepted by `context.ui.components.createToolbar`. */
interface UiToolbarOptions {
    attrs?: Readonly<Record<string, string | null | undefined>>;
    center?: UiChildInput;
    className?: string | ReadonlyArray<string | false | null | undefined>;
    left?: UiChildInput;
    right?: UiChildInput;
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

/** Specification for a multi-action choice modal with optional batch apply-to-all checkbox. */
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
    isActive?: () => boolean;
    isSuspended?: () => boolean;
}

/** Attached keyboard shortcut dispatcher returned by `context.ui.shortcuts.createShortcutManager`. */
interface UiShortcutManager {
    attach: (documentObject: Document, signal: AbortSignal) => void;
    getSections: () => UiOverlayShortcutSection[];
    handleKeyDown: (event: KeyboardEvent) => boolean;
}

/** Caller input describing a generic tab location for `context.ui.splitWorkspace`. */
interface UiWorkspaceLocationInput {
    data?: Record<string, unknown> | null;
    icon?: string | null;
    key: string;
    kind?: string;
    title?: string;
    tooltip?: string;
}

/** Normalized domain-agnostic tab location stored by `context.ui.splitWorkspace`. */
interface UiWorkspaceLocation {
    data: Record<string, unknown> | null;
    icon: string | null;
    key: string;
    kind: string;
    title: string;
    tooltip: string;
}

/** Single domain-agnostic workspace tab record with bounded history and plugin-owned state. */
interface UiWorkspaceTab {
    history: UiWorkspaceLocation[];
    historyIndex: number;
    historyStates: Array<unknown>;
    id: string;
    location: UiWorkspaceLocation;
    state: Record<string, unknown>;
}

/** Per-pane tab collection state inside `UiSplitWorkspaceState`. */
interface UiWorkspacePaneTabState {
    activeTabId: string | null;
    tabs: UiWorkspaceTab[];
}

/** Optional configuration and plugin hooks passed to `context.ui.splitWorkspace.createSplitWorkspace`. */
interface UiSplitWorkspaceOptions {
    cloneLocationData?: (data: Record<string, unknown>) => Record<string, unknown>;
    cloneTabState?: (
        state: Record<string, unknown>,
        location: UiWorkspaceLocation
    ) => Record<string, unknown>;
    createTabState?: (location: UiWorkspaceLocation) => Record<string, unknown>;
    defaultTitle?: string;
    isSameLocation?: (first: UiWorkspaceLocation, second: UiWorkspaceLocation) => boolean;
    maxHistoryEntries?: number;
    maxTabsPerPane?: number;
    onNavigateTab?: (
        tab: UiWorkspaceTab,
        location: UiWorkspaceLocation,
        reason: "back" | "forward" | "navigate" | "reuse"
    ) => void;
    tabIdPrefix?: string;
}

/** Callbacks and optional tab mapper passed to `buildShellTabsPayload`. */
interface UiSplitWorkspaceTabCallbacks {
    defaultTitle?: string;
    mapTab?: (tab: UiWorkspaceTab, paneId: ViewportPaneId) => Partial<ShellTabEntry>;
    onActivate: (paneId: ViewportPaneId, tabId: string) => void;
    onClose: (paneId: ViewportPaneId, tabId: string) => void;
    onContextMenu?: (paneId: ViewportPaneId, tabId: string, event: MouseEvent) => void;
    onMoveTab?: (moveRequest: ShellTabMoveRequest) => void;
    onNewTab: (paneId: ViewportPaneId) => void;
}

/** Serialized tab record produced by `context.ui.splitWorkspace.serializeSplitWorkspace`. */
interface UiSerializedWorkspaceTab {
    history: UiWorkspaceLocation[];
    historyIndex: number;
    location: UiWorkspaceLocation;
    state: Record<string, unknown>;
}

/** Serialized dual-pane workspace snapshot produced by `context.ui.splitWorkspace.serializeSplitWorkspace`. */
interface UiSerializedSplitWorkspace {
    focusedPaneId: ViewportPaneId;
    panes: {
        left: { activeTabIndex: number; tabs: UiSerializedWorkspaceTab[] };
        right: { activeTabIndex: number; tabs: UiSerializedWorkspaceTab[] };
    };
    split: boolean;
    version: 1;
}

/** Mutable dual-pane split workspace state managed by `context.ui.splitWorkspace`. */
interface UiSplitWorkspaceState {
    defaultLocation: UiWorkspaceLocation;
    focusedPaneId: ViewportPaneId;
    nextTabNumber: number;
    panes: {
        left: UiWorkspacePaneTabState;
        right: UiWorkspacePaneTabState;
    };
    split: boolean;
    tabIdPrefix: string;
}

/** Composable safe-DOM `STRAT-UI` component builders exposed at `context.ui.components`. */
interface StratomiconUiComponentsApi {
    createBadge: (documentObject: Document, options: UiBadgeOptions) => HTMLElement;
    createBanner: (documentObject: Document, options: UiBannerOptions) => HTMLElement;
    createButton: (documentObject: Document, options: UiButtonOptions) => HTMLButtonElement;
    createCard: (documentObject: Document, options?: UiCardOptions) => HTMLElement;
    createEmptyState: (documentObject: Document, options: UiEmptyStateOptions) => HTMLElement;
    createField: (documentObject: Document, options: UiFieldOptions) => UiFieldHandle;
    createFramedCard: (
        documentObject: Document,
        options?: UiFramedCardOptions
    ) => UiFramedCardHandle;
    createIconButton: (documentObject: Document, options: UiIconButtonOptions) => HTMLButtonElement;
    createInput: (documentObject: Document, options?: UiInputOptions) => HTMLInputElement;
    createListRow: (documentObject: Document, options: UiListRowOptions) => HTMLElement;
    createSection: (documentObject: Document, options: UiSectionOptions) => UiSectionHandle;
    createSelect: (documentObject: Document, options: UiSelectOptions) => HTMLSelectElement;
    createSurface: (documentObject: Document, options?: UiSurfaceOptions) => HTMLElement;
    createTextarea: (documentObject: Document, options?: UiTextareaOptions) => HTMLTextAreaElement;
    createToggle: (documentObject: Document, options: UiToggleOptions) => UiToggleHandle;
    createToolbar: (documentObject: Document, options?: UiToolbarOptions) => HTMLElement;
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
    readBoundingRect: (element: Element | null | undefined) => UiBoundingRect | null;
    replaceChildrenSafe: (
        documentObject: Document,
        parent: ParentNode,
        children: UiChildInput
    ) => void;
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

/** Dual-pane split and tab workspace helpers exposed at `context.ui.splitWorkspace`. */
interface StratomiconUiSplitWorkspaceApi {
    activateTab: (
        workspace: UiSplitWorkspaceState,
        paneId: ViewportPaneId,
        tabId: string
    ) => boolean;
    buildShellTabsPayload: (
        workspace: UiSplitWorkspaceState,
        callbacks: UiSplitWorkspaceTabCallbacks
    ) => ShellTabsState;
    canGoBack: (tab: UiWorkspaceTab | null | undefined) => boolean;
    canGoForward: (tab: UiWorkspaceTab | null | undefined) => boolean;
    closeOtherTabs: (
        workspace: UiSplitWorkspaceState,
        paneId: ViewportPaneId,
        keepTabId: string
    ) => boolean;
    closeSplit: (workspace: UiSplitWorkspaceState, keepPaneId?: ViewportPaneId) => boolean;
    closeTab: (
        workspace: UiSplitWorkspaceState,
        paneId: ViewportPaneId,
        tabId: string,
        fallbackLocation?: UiWorkspaceLocationInput
    ) => { closed: boolean; splitChanged: boolean };
    createSplitWorkspace: (
        initialLocation: UiWorkspaceLocationInput,
        options?: UiSplitWorkspaceOptions | null
    ) => UiSplitWorkspaceState;
    getActiveTab: (workspace: UiSplitWorkspaceState, paneId: ViewportPaneId) => UiWorkspaceTab | null;
    getHistoryState: (workspace: UiSplitWorkspaceState, paneId: ViewportPaneId) => unknown;
    getOppositePaneId: (paneId: ViewportPaneId) => ViewportPaneId;
    getPane: (
        workspace: UiSplitWorkspaceState,
        paneId: ViewportPaneId
    ) => UiWorkspacePaneTabState | null;
    goBack: (workspace: UiSplitWorkspaceState, paneId: ViewportPaneId) => boolean;
    goForward: (workspace: UiSplitWorkspaceState, paneId: ViewportPaneId) => boolean;
    hydrateSplitWorkspace: (
        rawSnapshot: unknown,
        defaultLocation: UiWorkspaceLocationInput,
        options?:
            | (UiSplitWorkspaceOptions & {
                  hydrateTabState?: (
                      rawState: Record<string, unknown>,
                      location: UiWorkspaceLocation
                  ) => Record<string, unknown>;
                  reconcileLocation?: (location: UiWorkspaceLocation) => UiWorkspaceLocation | null;
              })
            | null
    ) => UiSplitWorkspaceState | null;
    moveTab: (
        workspace: UiSplitWorkspaceState,
        moveRequest: ShellTabMoveRequest
    ) => { moved: boolean; splitChanged: boolean };
    navigateTab: (
        workspace: UiSplitWorkspaceState,
        paneId: ViewportPaneId,
        nextLocation: UiWorkspaceLocationInput,
        options?: { replaceHistory?: boolean }
    ) => UiWorkspaceTab | null;
    openSplit: (
        workspace: UiSplitWorkspaceState,
        rightLocation?: UiWorkspaceLocationInput | null
    ) => boolean;
    openTab: (
        workspace: UiSplitWorkspaceState,
        paneId: ViewportPaneId,
        location?: UiWorkspaceLocationInput | null
    ) => UiWorkspaceTab;
    serializeSplitWorkspace: (
        workspace: UiSplitWorkspaceState,
        serializeOptions?: {
            serializeLocationData?: (
                data: Record<string, unknown>,
                location: UiWorkspaceLocation
            ) => Record<string, unknown>;
            serializeTabState?: (
                state: Record<string, unknown>,
                location: UiWorkspaceLocation
            ) => Record<string, unknown>;
        } | null
    ) => UiSerializedSplitWorkspace;
    setHistoryState: (
        workspace: UiSplitWorkspaceState,
        paneId: ViewportPaneId,
        nextState: unknown
    ) => void;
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
    readonly splitWorkspace: Readonly<StratomiconUiSplitWorkspaceApi>;
    readonly theme: Readonly<StratomiconUiThemeApi>;
    readonly version: string;
}

/** Registered side-panel view descriptor tracked by the App Shell host. */
interface ShellPanelViewEntry {
    container: HTMLElement;
    default: boolean;
    icon: string;
    id: string;
    onActivate: (() => void) | null;
    order: number;
    pluginId: string;
    tabElementId: string | null;
    title: string;
}

/** Registered ribbon action descriptor tracked by the App Shell host. */
interface ShellRibbonActionEntry {
    elementId: string | null;
    icon: string;
    id: string;
    isActive: (() => boolean) | null;
    onClick: () => void;
    order: number;
    placement: "top" | "bottom";
    pluginId: string;
    title: string;
    tooltip: string;
}

/** Registered DOM slot item tracked by the App Shell host (panel footer or titlebar). */
interface ShellSlotItemEntry {
    container: HTMLElement;
    id: string;
    order: number;
    pane?: ViewportPaneId;
    pluginId: string;
}

/** Registered status bar item tracked by the App Shell host. */
interface ShellStatusItemEntry extends ShellSlotItemEntry {
    align: "left" | "right";
}

/** Registered viewport contribution tracked by the App Shell host. */
interface ShellViewportEntry {
    canRestore?: (() => boolean) | null;
    default: boolean;
    id: string;
    mount: (
        context: Readonly<ShellViewportPaneMountContext>
    ) => (() => void) | { dispose: () => void } | void;
    onExternalFileDrop?: ((event: ExternalFileDropEvent) => void) | null;
    onFocusPane?: ((paneId: ViewportPaneId) => void) | null;
    order: number;
    origin?: string;
    pluginId: string;
    splittable: boolean;
    tabs: boolean;
    title: string;
}

/** Loaded UI plugin runtime handle stored in `ShellHostState.loadedPlugins`. */
interface ShellLoadedPluginHandle {
    abortController?: AbortController;
    dispose: (() => void) | { dispose: () => void } | null;
    hostPermissionsKey?: string;
    origin: string;
    packageSha256?: string | null;
    registrationDisposers?: Set<() => void>;
    styleLink: HTMLLinkElement | null;
}

/** Monomorphic mutable state object owned by `createShellHost`. */
interface ShellHostState {
    activeLeftViewsByPlugin: Map<string, string>;
    activeRightViewsByPlugin: Map<string, string>;
    activeVaultEpoch: number;
    activeViewportId: string | null;
    coreEventUnsubscribe: (() => void) | null;
    eventListeners: Map<string, Set<(payload?: unknown) => void>>;
    externalFileDropUnsubscribe: (() => void) | null;
    focusedViewportPane: ViewportPaneId;
    lastCoreEventSeq: number;
    leftFooterItems: ShellSlotItemEntry[];
    leftPanelOpen: boolean;
    leftViews: ShellPanelViewEntry[];
    loadedPlugins: Map<string, ShellLoadedPluginHandle>;
    loadingPlugins: Set<string>;
    openingVaultPath: string | null;
    platformCapabilities: PlatformCapabilities | null;
    pluginDescriptors: Map<string, PluginDescriptor>;
    restoreWorkspaceState: boolean;
    ribbonActions: ShellRibbonActionEntry[];
    ribbonBottomActions: ShellRibbonActionEntry[];
    rightFooterItems: ShellSlotItemEntry[];
    rightPanelOpen: boolean;
    rightViews: ShellPanelViewEntry[];
    statusItems: ShellStatusItemEntry[];
    tabListPane: ViewportPaneId | null;
    tabsState: ShellTabsState | null;
    theme: string;
    titlebarItems: ShellSlotItemEntry[];
    transport: StratomiconTransport | null;
    undoHandler: (() => void) | null;
    vaultSnapshot: VaultSnapshot | null;
    viewportPaneCleanups: {
        left: (() => void) | null;
        right: (() => void) | null;
    };
    viewportSplit: boolean;
    viewports: ShellViewportEntry[];
    windowCloseRequestedUnsubscribe: (() => void) | null;
    windowState: WindowState;
}

/** Shell Settings controller interface returned by `createShellSettingsController`. */
interface ShellSettingsController {
    closeSettings: () => void;
    openSettings: (tabId?: string) => void;
    refreshFileHandlers: () => Promise<FileHandlerPreference[]>;
    refreshPluginsList: () => Promise<PluginDescriptor[]>;
    refreshServerStatus: () => Promise<void>;
    registerPluginSection: (
        pluginId: string,
        spec: {
            description?: string;
            icon?: string;
            id: string;
            mount: (container: HTMLElement) => (() => void) | { dispose: () => void } | void;
            onActivate?: () => void;
            order?: number;
            paneElementId?: string;
            tabElementId?: string;
            title?: string;
        },
        sectionOptions?: { isCore?: boolean }
    ) => () => void;
    setExternalPluginsPath: (nextPath: string | null) => void;
    setFileHandlers: (entries: FileHandlerPreference[]) => void;
    setPluginPolicy: (policy: {
        allowExternalPlugins?: boolean;
        globalWasmEnabled?: boolean;
    }) => void;
    setPlugins: (plugins: PluginDescriptor[]) => void;
    setRestoreWorkspaceState?: (enabled: boolean, hasActiveVault?: boolean) => void;
    setTheme: (theme: string) => void;
    setTransport: (transport: StratomiconTransport | null) => void;
    setWindowState: (windowState: WindowState) => void;
}

/** Vault switcher and manager controller interface returned by `createVaultViewController`. */
interface ShellVaultController {
    closeQuickSwitcher: () => void;
    closeVaultManager: (closeOptions?: { force?: boolean }) => void;
    dispose: () => void;
    openQuickSwitcher: () => void;
    openVaultManager: () => void;
    refreshVaults: () => Promise<VaultRegistrySnapshot | null>;
    setCoreVersion: (version: string) => void;
    setFolderPickerAvailable: (available: boolean) => void;
    setLanguage: (languageCode: string) => void;
    setTransport: (transport: StratomiconTransport | null) => void;
    setVaultPath: (vaultPath: string | null) => void;
}

/** UI plugin manager interface returned by `createShellPluginManager`. */
interface ShellPluginManager {
    createShellApiForPlugin: (
        plugin: PluginDescriptor,
        registrationDisposers?: Set<() => void>,
        signal?: AbortSignal | null
    ) => ShellPluginApi;
    loadUiPlugins: (plugins: PluginDescriptor[]) => Promise<void>;
    reconcileUiPlugins: (plugins: PluginDescriptor[]) => Promise<void>;
    trimLazyPluginRuntimes: () => void;
    unloadAllPlugins: () => void;
    unloadExternalUiPlugins: () => void;
    unloadPluginById: (pluginId: string) => boolean;
}

/** Internal context passed from `createShellHost` to `createShellPluginManager`. */
interface ShellPluginManagerContext {
    activateDefaultViewport: (excludedViewportId?: string | null) => boolean;
    activatePanelView: (side: "left" | "right", viewId: string) => boolean;
    activateViewport: (viewportId: string) => boolean;
    autoSaveDebounceMs?: number;
    contextMenu: ContextMenuController;
    copyText?: (text: string) => Promise<boolean>;
    disposeViewportPanes?: () => void;
    documentObject: Document;
    elements: Record<string, any>;
    emit: (eventName: string, payload?: unknown) => void;
    ensureActiveViewport: () => void;
    getActivePluginId: () => string | null;
    getViewportSplitRatio?: () => number;
    globalObject: StratomiconGlobalObject;
    importPluginModule: (url: string) => Promise<unknown>;
    isModalOpen?: () => boolean;
    isPanelAvailable: (side: "left" | "right") => boolean;
    on: (eventName: string, handler: (payload?: any) => void) => () => void;
    openVaultPath: (
        rawPath: string | null,
        openOptions?: { mustExist?: boolean; seedIfEmpty?: boolean; throwOnError?: boolean }
    ) => Promise<VaultSnapshot | null>;
    overlayController?: ShellOverlayController;
    renderRibbonActions: () => void;
    renderSidePanel: (side: "left" | "right") => void;
    renderSidePanelFooter: (side: "left" | "right") => void;
    renderStatusItems: () => void;
    renderTabsBar: () => void;
    renderTitlebarSlot: () => void;
    setFocusedViewportPane: (paneId: ViewportPaneId) => boolean;
    setPanelOpen: (
        side: "left" | "right",
        isOpen: boolean,
        panelOptions?: { persist?: boolean }
    ) => void;
    setStatus: (message: string, tone?: string, undoHandler?: (() => void) | null) => void;
    setTheme: (nextTheme: string) => void;
    setViewportSplit: (
        split: boolean,
        splitOptions?: { focusPane?: ViewportPaneId; ratio?: number }
    ) => boolean;
    sessionStateController?: {
        createPluginStateApi: (
            plugin: PluginDescriptor,
            registrationDisposers: Set<() => void>,
            isAlive: () => boolean
        ) => Readonly<PluginStateApi>;
    };
    settingsController: ShellSettingsController;
    state: ShellHostState;
    syncActivePluginSurfaces: () => void;
    syncPanelLayout: () => void;
    toggleTheme: () => void;
    triggerRebuildIndex: () => Promise<IndexStats | null>;
    vaultController: ShellVaultController;
}

/** Root 6-region App Shell host instance returned by `createShellHost`. */
interface ShellHost {
    bootstrap: (transport: StratomiconTransport) => Promise<void>;
    dispose: () => void;
    elements: Record<string, HTMLElement | null>;
    setBackendUnavailable: (error: unknown) => void;
}
