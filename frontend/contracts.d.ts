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

/** Aggregate SQLite index statistics DTO. */
interface IndexStats {
    blockCount: number;
    brokenLinkCount: number;
    documentCount: number;
    linkCount: number;
    templateCount: number;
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
    documents: DocumentSummary[];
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

/** Incoming backlink reference DTO. */
interface BacklinkEntry {
    label: string | null;
    sourceBlockId: string | null;
    sourceDocumentId: string;
    sourceField: string;
    sourceRelativePath: string;
    sourceTitlePlain: string;
}

/** Resolved outgoing interlink reference DTO. */
interface OutgoingLinkEntry {
    label: string | null;
    resolved: boolean;
    sourceBlockId: string | null;
    sourceField: string;
    targetBlockId: string | null;
    targetDocumentId: string;
    targetRelativePath: string | null;
    targetTitlePlain: string | null;
}

/** Ordered key-value property entry DTO. */
interface PropertyEntry {
    key: string;
    value: string;
}

/** Checklist item DTO. */
interface ChecklistItem {
    done: boolean;
    text: string;
}

/** Preserved custom block directive DTO. */
interface CustomBlockEntry {
    arguments: string[];
    keyword: string;
}

/** Evaluated SQLite query block result DTO. */
interface QueryBlockResult {
    blockId: string;
    documents: DocumentSummary[];
}

/** Filter payload for listing and searching indexed `.nom` documents. */
interface DocumentFilter {
    kind?: string | null;
    limit?: number | null;
    propertyKey?: string | null;
    propertyValue?: string | null;
    searchQuery?: string | null;
    tag?: string | null;
    templateId?: string | null;
}

/** Request payload for creating a new `.nom` document. */
interface CreateDocumentRequest {
    kind?: string | null;
    relativePath?: string | null;
    templateId?: string | null;
    title?: string;
}

/** Indexed `.nom` document summary row DTO. */
interface DocumentSummary {
    blockCount: number;
    id: string;
    kind: string;
    relativePath: string;
    tags: string[];
    templateId: string | null;
    titlePlain: string;
}

/** Callout building block DTO. */
interface NomCalloutBlock {
    body: string;
    heading: string;
    id: string;
    tone: string;
    type: "callout";
}

/** Checklist building block DTO. */
interface NomChecklistBlock {
    id: string;
    items: ChecklistItem[];
    type: "checklist";
}

/** Custom preserved building block DTO. */
interface NomCustomBlock {
    blockType: string;
    entries: CustomBlockEntry[];
    id: string;
    type: "custom";
}

/** Structural heading building block DTO (`H1` to `H6`). */
interface NomHeadingBlock {
    continuous?: boolean;
    id: string;
    level: number;
    numbered?: boolean;
    text: string;
    type: "heading";
}

/** Key-value properties building block DTO. */
interface NomPropertiesBlock {
    entries: PropertyEntry[];
    id: string;
    type: "properties";
}

/** Live SQLite query building block DTO. */
interface NomQueryBlock {
    filterKind?: string | null;
    filterPropertyKey?: string | null;
    filterPropertyValue?: string | null;
    filterTag?: string | null;
    filterTemplate?: string | null;
    heading: string;
    id: string;
    limit?: number | null;
    type: "query";
}

/** Rich-text paragraph building block DTO. */
interface NomTextBlock {
    body: string;
    id: string;
    type: "text";
}

/** Tagged `.nom` building block DTO union. */
type NomBlock =
    | NomCalloutBlock
    | NomChecklistBlock
    | NomCustomBlock
    | NomHeadingBlock
    | NomPropertiesBlock
    | NomQueryBlock
    | NomTextBlock;

/** Canonical structured `.nom` document DTO. */
interface NomDocument {
    blocks: NomBlock[];
    id: string;
    kind: string;
    tags: string[];
    templateId: string | null;
}

/** Complete resolved `.nom` document detail DTO. */
interface DocumentDetail {
    backlinks: BacklinkEntry[];
    document: NomDocument;
    outgoingLinks: OutgoingLinkEntry[];
    queryResults: QueryBlockResult[];
    rawNom: string;
    relativePath: string;
    stats: IndexStats;
    title: string;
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
    detail: DocumentDetail;
    status: "valid";
}

/** Tagged save outcome returned by `saveRawNomFile`. */
type RawNomSaveResult = RawNomSaveInvalidResult | RawNomSaveValidResult;

/** Live validation outcome returned by `validateRawNom` without modifying disk. */
interface RawNomValidation {
    diagnostic: NomDiagnostic | null;
    valid: boolean;
}

/** Vault file tree entry DTO covering `.nom` and non-`.nom` files. */
interface VaultFileEntry {
    documentId: string | null;
    fileName: string;
    isNom: boolean;
    relativePath: string;
    sizeBytes: number;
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
    document: DocumentDetail | null;
    documentId: string | null;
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

/** Classified `openVaultFile` DTO for native `.nom` files. */
interface OpenedNativeNomFile {
    detail: DocumentDetail;
    kind: "native_nom";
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
    | OpenedNativeNomFile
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
    movedDocumentCount: number;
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

/** Loaded plugin metadata and lifecycle status DTO. */
interface PluginDescriptor {
    active: boolean;
    configSections?: ConfigSectionSpec[];
    description?: string;
    enabled: boolean;
    fileHandlers?: FileHandlerSpec[];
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
    documentId?: string;
    errorCount?: number;
    keys?: string[];
    kind?: string;
    newRelativePath?: string;
    oldRelativePath?: string;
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

/** Unified frontend-to-core transport contract implemented by Tauri IPC and HTTP adapters. */
interface StratomiconTransport {
    call: (command: string, argumentsObject?: Record<string, unknown>) => Promise<unknown>;
    clearLogs: () => Promise<LogSnapshot>;
    closeVault: () => Promise<RuntimeStatus>;
    closeWindow: () => Promise<null>;
    createDocument: (request: CreateDocumentRequest) => Promise<DocumentDetail>;
    createFolder: (relativePath: string) => Promise<string[]>;
    createVault: (
        parentPath: string,
        vaultName: string,
        seedIfEmpty?: boolean
    ) => Promise<VaultMutationResult>;
    deleteDocument: (documentId: string) => Promise<IndexStats>;
    getConfig: () => Promise<ConfigSnapshot>;
    getDocument: (documentId: string) => Promise<DocumentDetail>;
    getLogs: () => Promise<LogSnapshot>;
    getPlatformCapabilities: () => Promise<PlatformCapabilities>;
    getRuntimeStatus: () => Promise<RuntimeStatus>;
    getServerStatus: () => Promise<ServerStatus>;
    getSyncRulesFor: (relativePath: string) => Promise<ResolvedSyncRules>;
    getWindowState: () => Promise<WindowState>;
    invokePluginCommand: (
        pluginId: string,
        command: string,
        payload?: Record<string, unknown>
    ) => Promise<unknown>;
    kind: "http" | "tauri" | string;
    listDocuments: (filter?: DocumentFilter) => Promise<DocumentSummary[]>;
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
    moveDocument: (documentId: string, newRelativePath: string) => Promise<DocumentDetail>;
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
    pluginGetConfig: (
        pluginId: string,
        scope: ConfigScope,
        key?: string | null
    ) => Promise<unknown>;
    pluginGetLogs: (pluginId: string) => Promise<LogSnapshot>;
    pluginGetSyncRulesFor: (pluginId: string, relativePath: string) => Promise<ResolvedSyncRules>;
    pluginLogEvent: (
        pluginId: string,
        level: string,
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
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
    pluginSetConfigOption: (
        pluginId: string,
        key: string,
        value: ConfigValue,
        scope?: ConfigScope | null
    ) => Promise<unknown>;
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
    saveDocument: (document: NomDocument) => Promise<DocumentDetail>;
    saveFile: (options?: FilePickerOptions) => Promise<string | null>;
    saveRawConfigNom: (rawSource: string) => Promise<ConfigSnapshot>;
    saveRawNom: (documentId: string, rawSource: string) => Promise<DocumentDetail>;
    saveRawNomFile: (relativePath: string, rawSource: string) => Promise<RawNomSaveResult>;
    saveRawTextFile: (relativePath: string, content: string) => Promise<RawTextFileDetail>;
    setAllowExternalPlugins: (allowed: boolean) => Promise<PluginDescriptor[]>;
    setConfigOption: (
        scope: ConfigScope,
        key: string,
        value: ConfigValue
    ) => Promise<ConfigSnapshot>;
    setFileHandler: (extension: string, handler: string) => Promise<FileHandlerPreference[]>;
    setGlobalWasmEnabled: (enabled: boolean) => Promise<PluginDescriptor[]>;
    setPluginEnabled: (pluginId: string, enabled: boolean) => Promise<PluginDescriptor>;
    setPluginWasmApproval: (pluginId: string, approved: boolean) => Promise<PluginDescriptor>;
    setVaultPath: (rawPath: string) => Promise<RuntimeStatus>;
    startServer: () => Promise<ServerStatus>;
    startWindowDragging: () => Promise<null>;
    stopServer: () => Promise<ServerStatus>;
    subscribeEvents: (
        handler: (envelope: CoreEventEnvelope) => void,
        options?: { retryDelayMs?: number; since?: number }
    ) => () => void;
    toggleMaximizeWindow: () => Promise<WindowState>;
    validateRawNom: (
        rawSource: string,
        relativePath?: string | null
    ) => Promise<RawNomValidation>;
}

/** Capability-scoped transport proxy exposed to UI plugins and file-handler Web Components. */
interface ScopedPluginTransport {
    call: (command: string, argumentsObject?: Record<string, unknown>) => Promise<unknown>;
    createDocument?: (request: CreateDocumentRequest) => Promise<DocumentDetail>;
    createFolder?: (relativePath: string) => Promise<string[]>;
    deleteDocument?: (documentId: string) => Promise<IndexStats>;
    getDocument?: (documentId: string) => Promise<DocumentDetail>;
    getSyncRulesFor?: (relativePath: string) => Promise<ResolvedSyncRules>;
    hasEventStream?: boolean;
    invokePluginCommand: (
        pluginId: string,
        command: string,
        payload?: Record<string, unknown>
    ) => Promise<unknown>;
    kind: "http" | "tauri" | string;
    listDocuments?: (filter?: DocumentFilter) => Promise<DocumentSummary[]>;
    listFolders?: () => Promise<string[]>;
    listPlugins?: () => Promise<PluginDescriptor[]>;
    listVaultFiles?: () => Promise<VaultFileEntry[]>;
    moveDocument?: (documentId: string, newRelativePath: string) => Promise<DocumentDetail>;
    openFileExternally?: (relativePath: string) => Promise<null>;
    openVaultFile?: (relativePath: string, mimeType?: string | null) => Promise<OpenedVaultFile>;
    pluginClearLogs: (pluginId: string) => Promise<LogSnapshot>;
    pluginGetConfig: (
        pluginId: string,
        scope: ConfigScope,
        key?: string | null
    ) => Promise<unknown>;
    pluginGetLogs: (pluginId: string) => Promise<LogSnapshot>;
    pluginGetSyncRulesFor: (pluginId: string, relativePath: string) => Promise<ResolvedSyncRules>;
    pluginLogEvent: (
        pluginId: string,
        level: string,
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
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
    saveDocument?: (document: NomDocument) => Promise<DocumentDetail>;
    saveRawNom?: (documentId: string, rawSource: string) => Promise<DocumentDetail>;
    saveRawNomFile?: (relativePath: string, rawSource: string) => Promise<RawNomSaveResult>;
    saveRawTextFile?: (relativePath: string, content: string) => Promise<RawTextFileDetail>;
    validateRawNom?: (
        rawSource: string,
        relativePath?: string | null
    ) => Promise<RawNomValidation>;
}

/** Context menu action or separator item descriptor. */
type ContextMenuItem =
    | {
          type: "separator";
      }
    | {
          checked?: boolean;
          danger?: boolean;
          disabled?: boolean;
          icon?: string;
          label: string;
          onSelect?: () => void;
          shortcut?: string;
          type?: "item";
      };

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
            onOpenExternally: (path: string) => void;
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
    createIcon: (iconName: string, extraClass?: string) => SVGElement;
    emit: (eventName: string, payload?: unknown) => void;
    fileViews: Readonly<ShellFileViewsApi>;
    getActivePanelViewId: (side: "left" | "right") => string | null;
    getActiveViewportId: () => string | null;
    getFocusedViewportPane: () => ViewportPaneId;
    getPlatformCapabilities?: () => PlatformCapabilities | null;
    getTheme: () => string;
    getVaultSnapshot: () => VaultSnapshot | null;
    getViewportLayout: () => ShellViewportLayout;
    isContextMenuOpen: () => boolean;
    isModalOpen?: () => boolean;
    isNodeInContextMenu: (node: Node | null | undefined) => boolean;
    isPanelAvailable: (side: "left" | "right") => boolean;
    isPanelOpen: (side: "left" | "right") => boolean;
    isViewportSplit: () => boolean;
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
        default?: boolean;
        id: string;
        mount: (
            context: Readonly<ShellViewportPaneMountContext>
        ) => (() => void) | { dispose: () => void } | void;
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
    showContextMenu: (clientX: number, clientY: number, items: ContextMenuItem[]) => void;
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
    transport: Readonly<ScopedPluginTransport>;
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
    default: boolean;
    id: string;
    mount: (
        context: Readonly<ShellViewportPaneMountContext>
    ) => (() => void) | { dispose: () => void } | void;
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
    dispose: (() => void) | { dispose: () => void } | null;
    origin: string;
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
    setTheme: (theme: string) => void;
    setTransport: (transport: StratomiconTransport | null) => void;
    setWindowState: (windowState: WindowState) => void;
}

/** Vault switcher and manager controller interface returned by `createVaultViewController`. */
interface ShellVaultController {
    closeQuickSwitcher: () => void;
    closeVaultManager: (closeOptions?: { force?: boolean }) => void;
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
        registrationDisposers?: Set<() => void>
    ) => ShellPluginApi;
    loadUiPlugins: (plugins: PluginDescriptor[]) => Promise<void>;
    reconcileUiPlugins: (plugins: PluginDescriptor[]) => Promise<void>;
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
    documentObject: Document;
    elements: Record<string, any>;
    emit: (eventName: string, payload?: unknown) => void;
    ensureActiveViewport: () => void;
    getActivePluginId: () => string | null;
    globalObject: StratomiconGlobalObject;
    importPluginModule: (url: string) => Promise<unknown>;
    isModalOpen?: () => boolean;
    isPanelAvailable: (side: "left" | "right") => boolean;
    on: (eventName: string, handler: (payload?: any) => void) => () => void;
    openVaultPath: (
        rawPath: string | null,
        openOptions?: { mustExist?: boolean; seedIfEmpty?: boolean; throwOnError?: boolean }
    ) => Promise<VaultSnapshot | null>;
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
