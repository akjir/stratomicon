// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Ambient TypeScript contracts for plugin manifests, config, diagnostic logs, core events,
 * per-vault workspace state, the 7-region App Shell host, and UI plugin contexts.
 */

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

/** Declarative zero-code `.nom` view file reference from `plugin.nom` (`STRAT-PLUGIN 0.4.0-draft`). */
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

/** Declarative query source specification compiled into a Step 14 `VaultQuery`. */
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

/** Source code auditability classification separate from technical isolation (`STRAT-PLUGIN 0.4.0-draft`). */
type PluginCodeAuditability =
    | "declarative_data"
    | "inspectable_script"
    | "mixed_script_and_opaque_wasm"
    | "opaque_binary";

/** Runtime execution model classification (`STRAT-PLUGIN 0.4.0-draft`). */
type PluginExecutionModel =
    | "core_integrated"
    | "declarative_only"
    | "isolated_iframe_context"
    | "wasm_sandbox";

/** Technical runtime isolation boundary actually enforced (`STRAT-PLUGIN 0.4.0-draft`). */
type PluginIsolationLevel =
    | "data_model_only"
    | "iframe_sandbox"
    | "none"
    | "wasm_sandbox";

/** Trust and explicit-consent requirement derived from origin and execution model (`STRAT-PLUGIN 0.4.0-draft`). */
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
    enabled: boolean;
    entityHandlers?: EntityHandlerSpec[];
    executionModel?: PluginExecutionModel | string;
    fileHandlers?: FileHandlerSpec[];
    hostPermissionsDeclared?: boolean;
    id: string;
    isolationLevel?: PluginIsolationLevel | string;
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
    blockCount?: number | null;
    changeKind?: string;
    entityDirective?: string;
    entityId?: string;
    errorCount?: number;
    health?: IndexHealthSnapshot;
    keys?: string[];
    modified?: string | null;
    newRelativePath?: string;
    oldRelativePath?: string;
    path?: string;
    previousVaultPath?: string;
    reason?: string;
    relativePath?: string;
    revision?: number | string | null;
    scope?: ConfigScope;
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
    entrySource?: string;
    fetchAssetText?: (
        rawAssetUrl: string,
        options?: { baseHref?: string | null; signal?: AbortSignal | null }
    ) => Promise<string>;
    globalObject?: StratomiconGlobalObject;
    handshakeTimeoutMs?: number;
    importModule?: (url: string) => Promise<unknown>;
    isCurrentEpoch?: () => boolean;
    isPluginActive?: (pluginId: string) => boolean;
    onIframeMounted?: (info: {
        frameDocument: Readonly<{
            csp: string;
            html: string;
            scriptSha256Base64: string;
            scriptSource: string;
        }>;
        iframe: HTMLIFrameElement;
        initPayload: Record<string, unknown>;
        nonce: string;
    }) => void;
    onShellEvent?: (eventName: string, handler: (payload?: any) => void) => () => void;
    sanitizeNomContext?: ((nomContext: NomHandlerViewContext) => NomHandlerViewContext) | null;
    stylesSource?: string | null;
    transport: StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined;
    unmountTimeoutMs?: number;
    vaultEpoch?: number;
}

/** Structured error payload carried in a failed `plugin-bridge/1` `rpc:response` envelope. */
interface PluginBridgeErrorPayload {
    code: string;
    currentRevision?: string | null;
    expectedRevision?: string | null;
    message: string;
}

/** Incoming `plugin-bridge/1` RPC request envelope sent from a sandboxed external plugin `<iframe>`. */
interface PluginBridgeRequest {
    id: number | string;
    method: string;
    params?: Record<string, unknown>;
    protocol: "plugin-bridge/1";
    type: "rpc:request";
}

/** Outgoing `plugin-bridge/1` RPC response envelope returned by the host dispatcher. */
interface PluginBridgeResponse {
    error?: PluginBridgeErrorPayload;
    id: number | string | null;
    ok: boolean;
    protocol: "plugin-bridge/1";
    result?: unknown;
    type: "rpc:response";
}

/** Host options passed to `mountSandboxedPluginIframe`. */
interface MountSandboxedPluginIframeOptions {
    documentObject?: Document;
    entryPath?: string | null;
    entrySource?: string;
    fetchAssetText?: (
        rawAssetUrl: string,
        options?: { baseHref?: string | null; signal?: AbortSignal | null }
    ) => Promise<string>;
    fileCallbacks?: { onOpenExternally?: () => void } | null;
    fileContext?: Record<string, unknown> | null;
    globalObject?: StratomiconGlobalObject;
    handler?: Record<string, unknown> | null;
    handshakeTimeoutMs?: number;
    isAlive?: () => boolean;
    isCurrentEpoch?: () => boolean;
    isPluginActive?: () => boolean;
    maxInflight?: number;
    maxPayloadBytes?: number;
    maxRequestsPerSecond?: number;
    nomCallbacks?: Record<string, unknown> | null;
    nomContext?: NomHandlerViewContext | null;
    now?: () => number;
    onIframeMounted?: (info: {
        frameDocument: Readonly<{
            csp: string;
            html: string;
            scriptSha256Base64: string;
            scriptSource: string;
        }>;
        iframe: HTMLIFrameElement;
        initPayload: Record<string, unknown>;
        nonce: string;
    }) => void;
    onPluginError?: (message: string) => void;
    onShellEvent?: (eventName: string, handler: (payload?: any) => void) => () => void;
    paneId?: ViewportPaneId;
    plugin:
        | PluginDescriptor
        | {
              approvedHostPermissions?: string[];
              id: string;
              name?: string;
              origin?: string;
              packageSha256?: string | null;
              permissions?: string[];
              ui?: UiSpec | null;
              uiSlots?: UiSlotSpec[];
              version?: string;
          };
    rpcTimeoutMs?: number;
    scopedConfig?: Readonly<PluginConfigApi>;
    scopedFiles?: Readonly<PluginFilesApi> | null;
    scopedLog?: Readonly<PluginLogApi>;
    scopedSystemFs?: Readonly<SystemFsHostApi> | null;
    scopedTransport?: Readonly<ScopedPluginTransport>;
    shellApi?: Readonly<ShellPluginApi> | null;
    slotId?: string | null;
    stylesPath?: string | null;
    stylesSource?: string | null;
    surface?: string;
    tagName?: string | null;
    title?: string;
    transport?: StratomiconTransport | Readonly<ScopedPluginTransport> | null;
    unmountTimeoutMs?: number;
    vaultEpoch?: number;
}

/** Mounted isolated `<iframe>` sandbox handle returned by `mountSandboxedPluginIframe`. */
interface SandboxedIframeMountHandle {
    dispose: (disposeOptions?: { immediate?: boolean; reason?: string }) => void;
    disposeAsync: (disposeOptions?: { immediate?: boolean; reason?: string }) => Promise<void>;
    element: HTMLIFrameElement;
    isDisposed: () => boolean;
    readonly isInitialized: boolean;
    ready: Promise<boolean>;
    sendEvent: (eventName: string, payload?: unknown) => boolean;
    sendNomUpdate: (nextNomContext: NomHandlerViewContext) => void;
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
    readonly signal?: AbortSignal;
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
            entrySource?: string;
            fetchAssetText?: (
                rawAssetUrl: string,
                options?: { baseHref?: string | null; signal?: AbortSignal | null }
            ) => Promise<string>;
            globalObject?: StratomiconGlobalObject;
            handshakeTimeoutMs?: number;
            importModule?: (url: string) => Promise<unknown>;
            isCurrentEpoch?: () => boolean;
            isPluginActive?: (pluginId: string) => boolean;
            onIframeMounted?: MountSandboxedPluginIframeOptions["onIframeMounted"];
            onOpenExternally?: (path: string) => void;
            onShellEvent?: (eventName: string, handler: (payload?: any) => void) => () => void;
            plugin?: PluginDescriptor | null;
            stylesSource?: string | null;
            transport: Readonly<ScopedPluginTransport> | StratomiconTransport;
            unmountTimeoutMs?: number;
            vaultEpoch?: number;
        }
    ) => Promise<{ dispose: () => void; element?: HTMLElement | null; ready?: Promise<boolean> }>;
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
    deleteVaultFile: (
        relativePath: string,
        expectedRevision?: string | null
    ) => Promise<IndexStats>;
    moveFolder: (oldRelativePath: string, newRelativePath: string) => Promise<RenamedFolder>;
    moveVaultFile: (
        oldRelativePath: string,
        newRelativePath: string,
        expectedRevision?: string | null
    ) => Promise<MovedVaultFile>;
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
    windowStateChangedUnsubscribe: (() => void) | null;
}

/** Shell Settings controller interface returned by `createShellSettingsController`. */
interface ShellSettingsController {
    closeSettings: () => void;
    dispose: () => void;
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
    setPlatformCapabilities?: (capabilities: PlatformCapabilities | null) => void;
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
    fetchPluginAssetText?: MountSandboxedPluginIframeOptions["fetchAssetText"];
    getActivePluginId: () => string | null;
    getViewportSplitRatio?: () => number;
    globalObject: StratomiconGlobalObject;
    importPluginModule: (url: string) => Promise<unknown>;
    isModalOpen?: () => boolean;
    isPanelAvailable: (side: "left" | "right") => boolean;
    on: (eventName: string, handler: (payload?: any) => void) => () => void;
    onSandboxIframeMounted?: MountSandboxedPluginIframeOptions["onIframeMounted"];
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
