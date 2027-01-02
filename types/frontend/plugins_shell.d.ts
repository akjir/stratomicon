// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Ambient TypeScript contracts for plugin manifests, unified settings, diagnostic logs, core events,
 * per-vault workspace state, the 3-Region Tile App Shell host, and UI plugin contexts.
 */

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

/** Global and plugin settings maps belonging to one tier or the resolved effective view. */
interface SettingsTierSnapshot {
    global: Record<string, Record<string, SettingsValue>>;
    plugins: Record<string, Record<string, SettingsValue>>;
}

/** Complete multi-tier unified settings snapshot returned by `getSettings`. */
interface SettingsSnapshot {
    device: SettingsTierSnapshot;
    devicePath: string | null;
    effective: SettingsTierSnapshot;
    vaultLocal: SettingsTierSnapshot | null;
    vaultLocalPath: string | null;
    vaultShared: SettingsTierSnapshot | null;
    vaultSharedPath: string | null;
    vaultSharedWarning: string | null;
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

/** Host request DTO for reading one key or a full scope via `settingsGet`. */
interface SettingsGetRequest {
    key?: string | null;
    scope: SettingsScope;
    view?: SettingsReadView | null;
}

/** Host request DTO for setting one key in a scope and bucket via `settingsSet`. */
interface SettingsSetRequest {
    bucket: SettingsBucket;
    expectedVaultEpoch?: number | null;
    key: string;
    scope: SettingsScope;
    value: SettingsValue;
}

/** Host request DTO for applying an atomic batch of set/remove entries via `settingsSetBatch`. */
interface SettingsSetBatchRequest {
    bucket: SettingsBucket;
    entries: SettingsBatchEntry[];
    expectedVaultEpoch?: number | null;
    scope: SettingsScope;
}

/** Host request DTO for removing one key from a scope and bucket via `settingsRemove`. */
interface SettingsRemoveRequest {
    bucket: SettingsBucket;
    expectedVaultEpoch?: number | null;
    key: string;
    scope: SettingsScope;
}

/** Host request DTO for clearing all keys inside a scope and bucket via `settingsResetScope`. */
interface SettingsResetScopeRequest {
    bucket: SettingsBucket;
    expectedVaultEpoch?: number | null;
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
    | {
          actionId?: string;
          checked?: boolean;
          children?: ContextMenuItem[];
          danger?: boolean;
          disabled?: boolean;
          icon?: string;
          label: string;
          onSelect?: () => void;
          shortLabel?: string;
          shortcut?: string;
          type?: "item";
      };

/** Normalized pointer or keyboard trigger metadata passed to context menu controllers. */
interface ContextMenuTriggerInfo {
    altKey: boolean;
    buttons?: number | null;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
    source: "contextmenu" | "keyboard" | "pointer";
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

/** Reusable safe-DOM modal and popover controller owned by the App Shell. */
interface ShellOverlayController {
    closeForOwner: (ownerPluginId: string) => void;
    closePopover?: () => void;
    closeTopModal?: () => boolean;
    dispose: () => void;
    isModalOpen: () => boolean;
    isPopoverOpen: () => boolean;
    showConfirm: (spec: ShellDialogSpec, ownerPluginId?: string | null) => Promise<boolean>;
    showDialog: (spec: ShellDialogSpec, ownerPluginId?: string | null) => { close: () => void };
    showPopover: (spec: ShellPopoverSpec, ownerPluginId?: string | null) => { close: () => void };
    showPrompt: (spec: ShellPromptSpec, ownerPluginId?: string | null) => Promise<string | null>;
}

/** Normalized radial context menu item descriptor produced by `normalizeRadialMenuItems`. */
interface RadialMenuItem {
    actionId?: string;
    angle: number | null;
    checked: boolean;
    children: RadialMenuItem[] | null;
    danger: boolean;
    disabled: boolean;
    icon: string | null;
    isOverflowSubmenu?: boolean;
    label: string;
    onSelect: (() => void) | null;
    shortLabel: string;
    shortcut: string;
}

/** Positioned wedge slot inside a computed radial ring layout. */
interface RadialRingSlot {
    angleDeg: number;
    index: number;
    item: RadialMenuItem;
    sectorEndDeg: number;
    sectorStartDeg: number;
    x: number;
    y: number;
}

/** Computed geometry for one active radial pie menu ring. */
interface RadialRingLayout {
    backAngleDeg: number | null;
    backSector: Readonly<{ angleDeg: number; endDeg: number; startDeg: number }> | null;
    centerX: number;
    centerY: number;
    radiusPx: number;
    slots: ReadonlyArray<Readonly<RadialRingSlot>>;
}

/** Sector hit-test outcome for a pointer coordinate relative to a radial ring. */
interface RadialHitResult {
    angleDeg: number;
    distance: number;
    index: number;
    kind: "back" | "center" | "item";
    slot: Readonly<RadialRingSlot> | null;
}

/** Custom radial context menu slice kind persisted in `global:context-menus`. */
type ContextMenuNodeKind = "action" | "context_slot" | "submenu";

/** One persisted slice node inside a custom radial context menu profile. */
interface ContextMenuNode {
    actionId?: string;
    angle?: number;
    children?: ContextMenuNode[];
    icon?: string;
    id: string;
    kind: ContextMenuNodeKind;
    label?: string;
    shortLabel?: string;
}

/** Named radial context menu profile stored in `global:context-menus`. */
interface ContextMenuProfile {
    items: ContextMenuNode[];
}

/** User-defined custom radial context menus configuration stored in `global:context-menus`. */
interface ContextMenusConfig {
    profiles: Record<string, ContextMenuProfile>;
    version: number;
}

/** Resolved snapshot wrapper for custom radial context menu editor save and reset callbacks. */
interface ContextMenusSnapshot {
    config: ContextMenusConfig | null;
    updatedUtc: string | null;
}

/** Reusable safe-DOM context menu controller owned by the App Shell. */
interface ContextMenuController {
    close: () => void;
    closeForOwner?: (ownerPluginId: string) => void;
    containsNode: (node: Node | null | undefined) => boolean;
    dispose: () => void;
    isOpen: () => boolean;
    open: (
        clientX: number,
        clientY: number,
        items: ContextMenuItem[],
        ownerPluginId?: string | null,
        trigger?: Readonly<ContextMenuTriggerInfo> | null,
        contextKind?: string | null
    ) => void;
}

/** Unified Shell context menu host switching between classic and radial presentations. */
interface ShellContextMenuHost extends ContextMenuController {
    bindGlobalTriggers: (targetDocument?: Document) => () => void;
    getActivePresentation: () => "classic" | "radial" | null;
    openPreviewRadial?: (items: ContextMenuItem[]) => void;
}

/* =========================================================================
   Tile App Shell Geometry, BSP Tree, Window Shell, & Workspace Store
   ========================================================================= */

/** Binary space partition split orientation. */
type BspAxis = "row" | "column";

/** BSP leaf node representing a single tiled plugin window. */
interface BspLeafNode {
    id: string;
    type: "leaf";
    windowId: string;
}

/** BSP internal split node subdividing space between two child subtrees. */
interface BspSplitNode {
    axis: BspAxis;
    first: BspNode;
    id: string;
    preserveSplit?: boolean;
    ratio: number;
    second: BspNode;
    type: "split";
}

/** Immutable Binary Space Partitioning tree node. */
type BspNode = BspLeafNode | BspSplitNode;

/** Rectangle in stage-local CSS pixels. */
interface TileRect {
    height: number;
    width: number;
    x: number;
    y: number;
}

/** Interactive split gutter descriptor emitted by `computeStageLayout`. */
interface TileGutterDescriptor {
    axis: BspAxis;
    bounds: TileRect;
    height: number;
    ratio: number;
    splitId: string;
    width: number;
    x: number;
    y: number;
}

/** Computed geometry output produced by `computeStageLayout`. */
interface TileStageLayout {
    exceedsStageBounds: boolean;
    gutters: TileGutterDescriptor[];
    leafRects: Map<string, TileRect>;
    requiredSize: { height: number; width: number };
    splitRects: Map<string, TileRect>;
}

/** Resolved drop target for window drag-and-drop tiling or workspace transfer. */
type TileDropTarget =
    | {
          kind: "workspace";
          workspaceId: number;
      }
    | {
          kind: "root";
          placement: "root-bottom" | "root-left" | "root-right" | "root-top";
          previewRect: TileRect;
      }
    | {
          kind: "leaf";
          placement: "bottom" | "center" | "left" | "right" | "top";
          previewRect: TileRect;
          targetWindowId: string;
      };

/** Resolved responsive presentation policy for the Tile App Shell. */
interface TilePresentationPolicy {
    autoMaximizeReason: "mobile" | "overflow" | null;
    breakpoint: "desktop" | "mobile" | "tablet" | "ultrawide";
    effectiveMode: "maximized-auto" | "maximized-user" | "tiled";
    gapPx: number;
    gutterHitPx: number;
    headerMode: "hover-reveal" | "pinned" | "touch-bar";
    hoverFocusEnabled: boolean;
    outerGapPx: number;
    ribbonPlacement: "bottom" | "left";
    softKeyboardShrinkActive: boolean;
    splitWidthMultiplier: number;
}

/** Per-window opt-in drawer side identifier. */
type WindowDrawerSide = "bottom" | "left" | "right";

/** Per-window-type latest Shell drawer open/closed flags. */
interface WindowDrawerOpenState {
    bottomOpen: boolean;
    leftOpen: boolean;
    rightOpen: boolean;
}

/** Optional update flags passed to `TileWorkspaceStore.updateWindowDrawerState`. */
interface WindowDrawerStateUpdateOptions {
    recordLastDrawerOpenState?: boolean;
}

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

/** Sanitized keyboard chord forwarded from a focused external plugin iframe to the host shell. */
interface SandboxShortcutPayload {
    altKey: boolean;
    code: string;
    ctrlKey: boolean;
    key: string;
    metaKey: boolean;
    shiftKey: boolean;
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

/** Normalized and deeply frozen drag spec stored by the Shell transfer broker. */
interface NormalizedWindowTransferDragSpec {
    allowedEffects: ReadonlyArray<WindowTransferEffect>;
    dataByType: Readonly<Record<string, unknown>> | null;
    hints: Record<string, unknown> | null;
    itemCount: number;
    payload: unknown;
    preview: Readonly<{ count: number | null; icon: string | null; label: string }>;
    samePluginMeta: Record<string, unknown> | null;
    thresholdPx: number;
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

/** Normalized default-deny hover evaluation returned by `onDragOver`. */
interface WindowDropEvaluation {
    accepted: boolean;
    effect: WindowTransferEffect | "none";
    label: string | null;
}

/** Normalized default-deny commit result returned by `onDrop`. */
interface WindowDropCommitResult {
    accepted: boolean;
    effect: WindowTransferEffect | "none";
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

/** Internal registered drop target record stored per `WindowShell`. */
interface RegisteredWindowDropTarget {
    accepts: ReadonlyArray<string>;
    onDragLeave: (() => void) | null;
    onDragOver: WindowDropTargetSpec["onDragOver"];
    onDrop: WindowDropTargetSpec["onDrop"];
}

/** Final frozen outcome resolved by `windowShell.startDrag(...)`. */
interface WindowTransferResult {
    accepted: boolean;
    cancelled: boolean;
    effect: WindowTransferEffect | "none";
    targetWindowId: string | null;
}

/** Host-side transfer bridge handle registered for one external sandboxed plugin window. */
interface ExternalTransferWindowBridge {
    getIframeElement: () => HTMLIFrameElement | null;
    notifyComplete: (sessionId: number, result: Readonly<WindowTransferResult>) => boolean;
    notifyLeave: (sessionId: number) => boolean;
    requestDrop: (
        sessionId: number,
        transfer: Readonly<WindowTransferDropPayload>,
        timeoutMs?: number
    ) => Promise<unknown>;
    requestOver: (
        sessionId: number,
        offer: Readonly<WindowTransferOffer>,
        timeoutMs?: number
    ) => Promise<unknown>;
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

type ClipboardPayload = ClipboardReadResult;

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

/** Read-only metadata snapshot for a registered clipboard `Paste as` action. */
interface ClipboardRegisteredActionSnapshot {
    readonly accepts: ReadonlyArray<string>;
    readonly actionId: string;
    readonly icon: string | null;
    readonly id: string;
    readonly isCore: boolean;
    readonly label: string;
    readonly pluginId: string;
    readonly priority: number;
    readonly surfaces: ReadonlyArray<string>;
}

/** Internal Shell clipboard broker controller owned by `createShellHost`. */
interface ShellClipboardController {
    clear: () => boolean;
    consumeCut: (consumedByPluginId?: string | null, expectedItemId?: string | null) => boolean;
    dispatchCopyToFocusedWindow: (mode?: ClipboardEffect) => Promise<boolean>;
    dispatchPasteToFocusedWindow: (
        surfaceContext?: Record<string, any>
    ) => Promise<Readonly<ClipboardPasteResult>>;
    getCutState: (requestingPluginId?: string | null) => Readonly<ClipboardCutState>;
    dispose: () => void;
    executeAction: (
        actionId: string,
        surfaceContext?: Record<string, any>
    ) => Promise<Readonly<ClipboardPasteResult>>;
    getDiagnosticsSnapshot?: () => Map<
        string,
        { clipboardActions: number; clipboardTargets: number }
    >;
    getInfo: () => Readonly<ClipboardInfo>;
    listRegisteredActions?: () => ReadonlyArray<Readonly<ClipboardRegisteredActionSnapshot>>;
    onVaultEpochChanged: (nextVaultEpoch: number) => void;
    read: (requestingPluginId?: string | null) => Promise<Readonly<ClipboardReadResult> | null>;
    registerAction: (
        pluginId: string,
        isCore: boolean,
        spec: ClipboardActionSpec
    ) => () => void;
    registerClipboardTarget: (
        windowId: string,
        pluginId: string,
        spec: ClipboardTargetSpec
    ) => () => void;
    resolvePasteMenu: (
        surfaceContext?: Record<string, any>
    ) => Promise<ReadonlyArray<Readonly<ClipboardPasteMenuItem>>>;
    resolvePasteMenuSync: (
        surfaceContext?: Record<string, any>
    ) => ReadonlyArray<Readonly<ClipboardPasteMenuItem>>;
    syncFromOs: () => Promise<Readonly<ClipboardInfo>>;
    unregisterPlugin: (pluginId: string) => void;
    unregisterWindow: (windowId: string) => void;
    write: (
        rawSpec: unknown,
        writerContext: { sourcePluginId: string | null; sourceWindowId?: string | null }
    ) => Promise<Readonly<ClipboardInfo> | null>;
    writeImage?: (pngBase64: string) => Promise<boolean>;
    writeText: (
        text: string,
        writerContext?: { sourcePluginId: string | null; sourceWindowId?: string | null }
    ) => Promise<boolean>;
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

/** Mounted per-window mini-shell controller owned by `tiling/stage.js`. */
interface MountedWindowShell {
    applyGeometry: (
        rect: TileRect,
        optionsSnapshot?: { headerMode?: string; isMaximized?: boolean }
    ) => void;
    canClose: () => Promise<boolean>;
    captureCloseState: () => unknown;
    closeOverlayDrawers: () => boolean;
    deliverExternalFileDrop: (payload: ExternalFileDropEvent) => boolean;
    dispose: () => void;
    focusTile?: () => void;
    getAcceptedDropTypes?: () => ReadonlyArray<string>;
    getBodyClientRect?: () => DOMRect | null;
    getDrawerAvailability: () => { bottom: boolean; left: boolean; right: boolean };
    getDrawerState: () => WindowDrawerState;
    getDropTargets?: () => ReadonlyArray<RegisteredWindowDropTarget>;
    getPresentationMode?: () => WindowPresentationMode;
    hasExternalFileDropHandlers?: () => boolean;
    mountPlugin: (
        typeSpec: TileWindowTypeRegistration | null,
        workspaceId: number,
        mountExtras?: { launchParams?: Record<string, unknown> | null; restoredState?: unknown }
    ) => void;
    root: HTMLElement;
    setDragSourceKeepAlive?: (active: boolean) => void;
    setDrawerHeightLive: (nextHeightPx: number) => number;
    setDrawerWidthLive: (side: "left" | "right", nextWidthPx: number) => number;
    setExternalDrawerMirror: (
        mirrorConfig: {
            availability: { bottom: boolean; left: boolean; right: boolean };
            drawerMode?: "docked" | "overlay";
            onCommand: (command: {
                open?: boolean;
                shellToggle?: boolean;
                side: WindowDrawerSide;
                type: "activate-view" | "set-open" | "toggle";
                viewId?: string;
            }) => void;
            state: { bottomOpen: boolean; leftOpen: boolean; rightOpen: boolean };
        } | null
    ) => void;
    setFocused: (focused: boolean) => void;
    setHidden: (hidden: boolean) => void;
    setPresentationModeState?: (
        nextMode: WindowPresentationMode,
        previousMode?: WindowPresentationMode
    ) => void;
    setTransferDropState?: (state: "rejected" | "valid" | null) => void;
    syncRecord: (nextRecord: TileWindowRecord) => void;
    toggleDrawer: (side: WindowDrawerSide, explicitOpen?: boolean | null) => boolean;
    typeId: string;
    windowId: string;
    windowShellApi: Readonly<WindowShellApi>;
}

/** Live tiled window instance metadata tracked in `TileWorkspaceStore`. */
interface TileWindowRecord {
    badge: { text: string; tone: string } | null;
    dirty: boolean;
    drawerState: WindowDrawerState;
    icon: string;
    launchParams?: Record<string, unknown> | null;
    pluginId: string;
    restoredState?: unknown;
    subtitle?: string | null;
    title: string;
    typeId: string;
    windowId: string;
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

/** Registered plugin window type specification stored in `TileWorkspaceStore`. */
interface TileWindowTypeRegistration {
    canRestore: (() => boolean) | null;
    capabilities: string[];
    default: boolean;
    description: string;
    findWindowForVaultFile?: ((relativePath: string) => string | null) | null;
    icon: string;
    minHeightPx: number;
    minWidthPx: number;
    mobileLabel?: string | null;
    mount: ((context: Readonly<WindowMountContext>) => (() => void) | { dispose: () => void } | void) | null;
    onOpenEntity:
        | ((payload: {
              blockId: string | null;
              entityId: string;
              newWindow: boolean;
              windowId: string;
          }) => void)
        | null;
    onOpenLink?: ((payload: ShellOpenLinkPayload) => void) | null;
    onOpenSystemFile?: ((payload: ShellOpenSystemFilePayload) => void) | null;
    onOpenVaultFile:
        | ((payload: {
              newWindow: boolean;
              opened?: (OpenedVaultFile & { alwaysOpenExternally?: boolean }) | null;
              relativePath: string;
              siblings?: string[] | null;
              windowId: string;
          }) => void)
        | null;
    order: number;
    origin: string;
    placement: "bottom" | "none" | "top";
    pluginId: string;
    ribbonVisible: boolean | (() => boolean);
    singleton: boolean;
    title: string;
    typeId: string;
    windowMode: TileWindowMode;
}

/** Single numbered workspace record (`1..=9`) stored in `TileWorkspaceStore`. */
interface TileWorkspaceRecord {
    focusedWindowId: string | null;
    id: number;
    label: string | null;
    layoutMode: "maximized" | "tiled";
    mruWindowIds: string[];
    root: BspNode | null;
}

/** Pure multi-workspace tiling state store interface returned by `createWorkspaceStore`. */
interface TileWorkspaceStore {
    applyLayoutPreset?: (presetIdOrName: string, workspaceId?: number) => boolean;
    balanceWorkspace: (workspaceId?: number) => boolean;
    canRedo?: () => boolean;
    canUndo: () => boolean;
    closeWindow: (
        windowId: string,
        closeOptions?: { capturedState?: unknown; recordUndo?: boolean }
    ) => boolean;
    deleteLayoutPreset?: (presetIdOrName: string) => boolean;
    expandWorkspaces: () => number;
    findEntityHostWindowType: () => TileWindowTypeRegistration | null;
    findVaultFileHostWindowType: () => TileWindowTypeRegistration | null;
    focusSpatialNeighbor: (
        direction: string,
        stageRect: TileRect,
        focusOptions?: {
            canFocus?: (currentWindowId: string | null, nextWindowId: string) => boolean;
        } | null
    ) => string | null;
    focusWindow: (windowId: string, focusOptions?: { switchWorkspace?: boolean }) => boolean;
    getActiveWorkspace: () => TileWorkspaceRecord;
    getActiveWorkspaceId: () => number;
    getAllWindows: () => TileWindowRecord[];
    getDefaultWindowType: () => TileWindowTypeRegistration | null;
    getHeaderVisibility: () => "auto" | "pinned";
    getLastDrawerOpenState?: (typeId: string) => WindowDrawerOpenState;
    getLayoutPresets?: () => Array<Record<string, any>>;
    getMinSizeMap: () => Map<string, { height: number; width: number }>;
    getVisibleWorkspaceCount: () => number;
    getWindow: (windowId: string) => TileWindowRecord | null;
    getWindowCountByType: (typeId: string, workspaceId?: number | null) => number;
    getWindowType: (typeId: string) => TileWindowTypeRegistration | null;
    getWindowTypes: () => TileWindowTypeRegistration[];
    getWorkspace: (workspaceId: number) => TileWorkspaceRecord | null;
    getWorkspaceWindowIds?: (workspaceId?: number) => string[];
    getWorkspaceWindows: (workspaceId?: number) => TileWindowRecord[];
    hydrateState: (
        rawSnapshot: unknown,
        hydrateOptions?: {
            isWindowEligible?: (
                item: Record<string, any>,
                typeSpec: TileWindowTypeRegistration
            ) => boolean;
            preserveHeaderVisibility?: boolean;
            preserveLastDrawerOpenState?: boolean;
            preserveLiveWindowMeta?: boolean;
        }
    ) => boolean;
    launchFromRibbon: (
        typeId: string,
        launchOptions?: { forceNew?: boolean } & Record<string, any>
    ) => TileWindowRecord | null;
    moveOrSwapWindow: (
        sourceWindowId: string,
        dropTarget: TileDropTarget,
        moveOptions?: { follow?: boolean; stageRect?: TileRect }
    ) => boolean;
    moveWindowToWorkspace: (
        windowId: string,
        targetWorkspaceId: number,
        moveOptions?: { follow?: boolean; splitWidthMultiplier?: number; stageRect?: TileRect }
    ) => boolean;
    redoLastLayoutAction?: () => boolean;
    registerWindowType: (registration: Record<string, any>) => void;
    renameWorkspace: (workspaceId: number, label: string) => boolean;
    resetToEmpty: () => void;
    resizeFocusedWindow?: (direction: "down" | "left" | "right" | "up", delta?: number) => boolean;
    saveLayoutPreset?: (name: string, workspaceId?: number) => Record<string, any> | null;
    serializeState: () => Record<string, unknown>;
    setHeaderVisibility: (mode: "auto" | "pinned") => void;
    setLayoutMode: (workspaceId: number, mode: "maximized" | "tiled") => boolean;
    setSplitRatio: (workspaceId: number, splitId: string, nextRatio: number) => boolean;
    shrinkWorkspaces?: () => boolean;
    spawnWindow: (
        typeId: string,
        spawnOptions?: Record<string, any>
    ) => TileWindowRecord | null;
    subscribe: (listener: (change: { reason: string; workspaceId: number }) => void) => () => void;
    swapSpatialNeighbor: (direction: string, stageRect: TileRect) => boolean;
    swapWorkspaces?: (workspaceIdA: number, workspaceIdB: number) => boolean;
    switchWorkspace: (workspaceId: number) => boolean;
    toggleMaximizeMode: (workspaceId?: number) => boolean;
    toggleSplitAxis: (windowId: string) => boolean;
    trimMemory?: () => number;
    undoLastLayoutAction: () => boolean;
    unloadPluginWindows: (pluginId: string) => number;
    unregisterWindowType: (typeId: string) => boolean;
    updateWindowDrawerState: (
        windowId: string,
        patch: Partial<WindowDrawerState>,
        updateOptions?: WindowDrawerStateUpdateOptions
    ) => boolean;
    updateWindowMeta: (
        windowId: string,
        patch: { badge?: { text: string; tone: string } | null; dirty?: boolean; icon?: string; title?: string }
    ) => boolean;
}

/* =========================================================================
   .nom Handlers, Sandboxed External Plugins, & Shell Plugin Capability APIs
   ========================================================================= */

/** Mounted `.nom` entity or block handler Web Component contract. */
interface NomPluginHostElement extends HTMLElement {
    disconnectedCallback?: () => void;
    pluginContext?: NomPluginContext;
    setPluginContext?: (context: NomPluginContext) => void;
    trimMemory?: () => void;
    updateNomContext?: (nomContext: Readonly<NomHandlerViewContext>) => void;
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

/** Frozen context object delivered to a mounted `.nom` `entity_handler` or `block_handler` element. */
interface NomPluginContext {
    clipboard?: Readonly<Partial<ShellClipboardApi>> | null;
    files?: Readonly<PluginFilesApi> | null;
    handler: Readonly<EntityHandlerSpec | BlockHandlerSpec>;
    log: Readonly<PluginLogApi>;
    nom: Readonly<NomHandlerViewContext>;
    onEvent?: (topic: string, handler: (payload?: any) => void) => () => void;
    pluginId: string;
    previews?: Readonly<PluginPreviewsApi>;
    resolveAssetUrl: (assetPath: string) => string | null;
    settings: Readonly<PluginSettingsApi>;
    readonly signal: AbortSignal;
    thumbnails?: Readonly<PluginThumbnailsApi>;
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
    clipboard?: Readonly<Partial<ShellClipboardApi>> | null;
    entrySource?: string;
    fetchAssetText?: (
        rawAssetUrl: string,
        options?: { baseHref?: string | null; signal?: AbortSignal | null }
    ) => Promise<string>;
    getPluginDescriptor?: (() => PluginDescriptor | null | undefined) | null;
    getVaultEpoch?: () => number;
    globalObject?: StratomiconGlobalObject;
    handshakeTimeoutMs?: number;
    importModule?: (url: string) => Promise<unknown>;
    isCurrentEpoch?: () => boolean;
    isModalOpen?: () => boolean;
    isPluginActive?: (pluginId: string) => boolean;
    onBridgeDiagnostic?: PluginBridgeDiagnosticsCollector | null;
    onFocusFromSandbox?: () => void;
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
    onSandboxShortcut?: (shortcut: SandboxShortcutPayload) => void;
    onShellEvent?: (eventName: string, handler: (payload?: any) => void) => () => void;
    onTransferCancel?: (payload: Record<string, any>) => void;
    onTransferChannelClosed?: () => void;
    onTransferEnd?: (payload: Record<string, any>) => void;
    onTransferMove?: (payload: Record<string, any>) => void;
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

/** Single metadata-only `plugin-bridge/1` RPC, denial, or lifecycle telemetry entry. */
interface BridgeDiagnosticsEntry {
    durationMs: number;
    errorCode: string | null;
    inflightCount: number;
    kind: "denial" | "lifecycle" | "rpc";
    method: string;
    payloadBytes: number;
    pluginId: string;
    rateCount: number;
    rateLimit: number;
    reason: string | null;
    seq: number;
    slotId: string | null;
    status: "denied" | "error" | "lifecycle" | "ok" | "rate_limited" | "timeout";
    surface: string;
    timestampMs: number;
    windowId: string | null;
}

/** Per-plugin aggregated bridge, resource, registration, and sandbox telemetry summary. */
interface BridgeDiagnosticsPluginSummary {
    activeFrames: number;
    clipboardActions: number;
    clipboardTargets: number;
    commands: number;
    denialCount: number;
    devMode: boolean;
    devTrustActive: boolean;
    dropTargets: number;
    errorCount: number;
    inflightCount: number;
    lastActivityMs: number;
    maxInflight: number;
    moduleBlobUrls: number;
    origin: string;
    peakReqPerSec: number;
    pluginId: string;
    rateLimit: number;
    rateLimitHits: number;
    reqPerSec: number;
    stateBytes: number;
    stateQuotaBytes: number;
    thumbnailBlobUrls: number;
    thumbnailPoolEntries: number;
    totalCalls: number;
}

/** Aggregate totals across all tracked plugins inside a Bridge Inspector snapshot. */
interface BridgeDiagnosticsTotals {
    activeFrames: number;
    denialCount: number;
    entryCount: number;
    errorCount: number;
    inflightCount: number;
    maxEntries: number;
    moduleBlobUrls: number;
    pluginCount: number;
    rateLimitHits: number;
    reqPerSec: number;
    stateBytes: number;
    stateQuotaBytes: number;
    thumbnailBlobUrls: number;
    thumbnailPoolEntries: number;
    totalCalls: number;
}

/** Frozen point-in-time snapshot returned by `shell.getBridgeDiagnosticsSnapshot()`. */
interface BridgeDiagnosticsSnapshot {
    entries: ReadonlyArray<Readonly<BridgeDiagnosticsEntry>>;
    generatedAtMs: number;
    plugins: ReadonlyArray<Readonly<BridgeDiagnosticsPluginSummary>>;
    totals: Readonly<BridgeDiagnosticsTotals>;
}

/** Metadata-only RPC telemetry payload accepted by `PluginBridgeDiagnosticsCollector.recordRpc`. */
interface PluginBridgeDiagnosticRpcEvent {
    durationMs?: number;
    errorCode?: string | null;
    inflightCount?: number;
    maxInflight?: number;
    method: string;
    payloadBytes?: number;
    pluginId: string;
    rateCount?: number;
    rateLimit?: number;
    reason?: string | null;
    slotId?: string | null;
    status?: "denied" | "error" | "ok" | "rate_limited" | "timeout";
    surface?: string;
    timestampMs?: number;
    windowId?: string | null;
}

/** Metadata-only denial payload accepted by `PluginBridgeDiagnosticsCollector.recordDenial`. */
interface PluginBridgeDiagnosticDenialEvent {
    method: string;
    pluginId: string;
    reason: string;
    slotId?: string | null;
    surface?: string;
    timestampMs?: number;
    windowId?: string | null;
}

/** Metadata-only lifecycle payload accepted by `PluginBridgeDiagnosticsCollector.recordLifecycle`. */
interface PluginBridgeDiagnosticLifecycleEvent {
    detail?: string | null;
    event: string;
    pluginId: string;
    slotId?: string | null;
    surface?: string;
    timestampMs?: number;
    windowId?: string | null;
}

/** Bounded circular-buffer collector returned by `createPluginBridgeDiagnosticsCollector`. */
interface PluginBridgeDiagnosticsCollector {
    clear: () => void;
    getSnapshot: () => Readonly<BridgeDiagnosticsSnapshot>;
    recordDenial: (event: PluginBridgeDiagnosticDenialEvent) => void;
    recordLifecycle: (event: PluginBridgeDiagnosticLifecycleEvent) => void;
    recordRpc: (event: PluginBridgeDiagnosticRpcEvent) => void;
}

/** Live `blob:` object URL and thumbnail pool counts reported by one sandboxed iframe. */
interface SandboxBlobCounts {
    mediaBlobUrls?: number;
    moduleBlobUrls: number;
    thumbnailBlobUrls: number;
    thumbnailPoolEntries: number;
}

/** Sandbox frame inventory and live blob-handle probe returned per loaded external plugin. */
interface PluginSandboxDiagnostics {
    activeFrames: ReadonlyArray<
        Readonly<{
            frameId: string | null;
            initialized: boolean;
            pluginId: string;
            slotId: string | null;
            surface: string;
            windowId: string | null;
        }>
    >;
    probeBlobCounts: (timeoutMs?: number) => Promise<SandboxBlobCounts>;
}

/** Validated pointer movement detail forwarded from a sandboxed window iframe on hover. */
interface SandboxHoverPointerDetail {
    clientX: number;
    clientY: number;
    movementX?: number | null;
    movementY?: number | null;
    pointerId?: number | null;
    screenX?: number | null;
    screenY?: number | null;
    translatedToHost?: boolean;
}

/** Host options passed to `mountSandboxedPluginIframe`. */
interface MountSandboxedPluginIframeOptions {
    beforeCloseTimeoutMs?: number;
    documentObject?: Document;
    entryPath?: string | null;
    entrySource?: string;
    fetchAssetText?: (
        rawAssetUrl: string,
        options?: { baseHref?: string | null; signal?: AbortSignal | null }
    ) => Promise<string>;
    fileCallbacks?: { onOpenExternally?: () => void } | null;
    fileContext?: Record<string, unknown> | null;
    getHoverFocusEnabled?: (() => boolean) | null;
    getPluginDescriptor?: (() => PluginDescriptor | null | undefined) | null;
    getVaultEpoch?: () => number;
    getWindowFocused?: (() => boolean) | null;
    globalObject?: StratomiconGlobalObject;
    handler?: Record<string, unknown> | null;
    handshakeTimeoutMs?: number;
    initialDrawerState?: WindowDrawerState | null;
    initialHoverFocusEnabled?: boolean;
    initialWindowFocused?: boolean;
    isAlive?: () => boolean;
    isAuthorizedInteractive?: () => boolean;
    isCurrentEpoch?: () => boolean;
    isModalOpen?: () => boolean;
    isPluginActive?: () => boolean;
    launchParams?: Record<string, unknown> | null;
    maxInflight?: number;
    maxPayloadBytes?: number;
    maxRequestsPerSecond?: number;
    nomCallbacks?: Record<string, unknown> | null;
    nomContext?: NomHandlerViewContext | null;
    now?: () => number;
    onBridgeDiagnostic?: PluginBridgeDiagnosticsCollector | null;
    onCustomShellEvent?: (eventName: string, payload: unknown) => void;
    onFocusFromSandbox?: () => void;
    onHoverFromSandbox?: (pointerDetail: SandboxHoverPointerDetail) => void;
    onHoverLeaveFromSandbox?: () => void;
    stateSaveDebounceMs?: number;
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
    onIframeReplaced?: (iframe: HTMLIFrameElement) => void;
    onPluginError?: (message: string) => void;
    onSandboxShortcut?: (shortcut: SandboxShortcutPayload) => void;
    onShellEvent?: (eventName: string, handler: (payload?: any) => void) => () => void;
    onTransferCancel?: (payload: Record<string, any>) => void;
    onTransferChannelClosed?: () => void;
    onTransferEnd?: (payload: Record<string, any>) => void;
    onTransferMove?: (payload: Record<string, any>) => void;
    plugin:
        | PluginDescriptor
        | {
              approvedHostPermissions?: string[];
              globalReadDomains?: string[];
              globalWriteDomains?: string[];
              id: string;
              name?: string;
              origin?: string;
              packageSha256?: string | null;
              permissions?: string[];
              ui?: UiSpec | null;
              uiSlots?: UiSlotSpec[];
              version?: string;
          };
    restoredState?: unknown;
    restoreWorkspaceState?: boolean;
    rpcTimeoutMs?: number;
    scopedFiles?: Readonly<PluginFilesApi> | null;
    scopedLog?: Readonly<PluginLogApi>;
    scopedPreviews?: Readonly<PluginPreviewsApi> | null;
    scopedCache?: Readonly<PluginCacheApi> | null;
    scopedSecrets?: Readonly<PluginSecretsApi> | null;
    scopedSettings?: Readonly<PluginSettingsApi>;
    scopedState?: Readonly<PluginStateApi> | null;
    scopedSystemFs?: Readonly<SystemFsHostApi> | null;
    scopedThumbnailRpc?: ((params: Record<string, any>) => Promise<ThumbnailResolution>) | null;
    scopedTransport?: Readonly<ScopedPluginTransport>;
    sharedModalState?: { activeCount: number } | null;
    shellApi?: Readonly<ShellPluginApi> | null;
    slotId?: string | null;
    stylesPath?: string | null;
    stylesSource?: string | null;
    surface?: string;
    tagName?: string | null;
    title?: string;
    transport?: StratomiconTransport | Readonly<ScopedPluginTransport> | null;
    uiKitStylesSource?: string | null;
    unmountTimeoutMs?: number;
    vaultEpoch?: number;
    windowId?: string | null;
    windowShellCallbacks?: {
        close?: () => void;
        exitPresentationMode?: () => Promise<WindowPresentationMode>;
        focus?: () => void;
        getMetrics?: () => WindowMetrics;
        getPresentationMode?: () => WindowPresentationMode;
        setBeforeCloseGuardActive?: (active: boolean) => void;
        setClipboardTargetConfig?: (config: {
            accepts: ReadonlyArray<string>;
            active: boolean;
            hasCopy?: boolean;
            hasCut?: boolean;
            hasPaste?: boolean;
            hasProbe?: boolean;
            priority?: number;
        }) => void;
        setDirty?: (dirty: boolean) => void;
        setDropTargetConfig?: (config: { accepts: ReadonlyArray<string>; active: boolean }) => void;
        setHeaderActions?: (actions: WindowHeaderActionDescriptor[]) => void;
        setHeaderBadge?: (text: string | null, tone?: string) => void;
        setIcon?: (iconName: string) => void;
        setPresentationMode?: (mode: WindowPresentationMode) => Promise<WindowPresentationMode>;
        setSubtitle?: (subtitle: string | null) => void;
        setTitle?: (title: string) => void;
        startTransferDrag?: (payload: Record<string, any>) => {
            reason?: string;
            sessionId: number | null;
        };
        syncDrawers?: (payload: Record<string, any>) => void;
    } | null;
    workspaceId?: number;
}

/** Mounted isolated `<iframe>` sandbox handle returned by `mountSandboxedPluginIframe`. */
interface SandboxedIframeMountHandle {
    dispose: (disposeOptions?: { immediate?: boolean; reason?: string }) => void;
    disposeAsync: (disposeOptions?: { immediate?: boolean; reason?: string }) => Promise<void>;
    element: HTMLIFrameElement;
    getDiagnosticsMeta?: () => Readonly<{
        frameId: string | null;
        initialized: boolean;
        pluginId: string;
        slotId: string | null;
        surface: string;
        windowId: string | null;
    }>;
    isDisposed: () => boolean;
    readonly isInitialized: boolean;
    probeBlobCounts?: (timeoutMs?: number) => Promise<SandboxBlobCounts>;
    ready: Promise<boolean>;
    requestBeforeClose: (timeoutMs?: number) => Promise<boolean>;
    requestClipboardAction?: (
        actionId: string,
        payload: unknown,
        surfaceContext: Record<string, any>,
        timeoutMs?: number
    ) => Promise<unknown>;
    requestClipboardTarget?: (
        operation: "copy" | "cut" | "paste" | "probe",
        args?: Record<string, any>,
        timeoutMs?: number
    ) => Promise<unknown>;
    requestTransferDrop: (
        sessionId: number,
        transfer: Readonly<WindowTransferDropPayload>,
        timeoutMs?: number
    ) => Promise<unknown>;
    requestTransferOver: (
        sessionId: number,
        offer: Readonly<WindowTransferOffer>,
        timeoutMs?: number
    ) => Promise<unknown>;
    retry: () => Promise<boolean>;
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
    trimMemory?: () => void;
    update: (nextNomContext: NomHandlerViewContext) => void;
}

/** Mount options forwarded by `shell.nomViews.mountBlockView` and `mountEntityView`. */
interface ShellNomViewMountOptions {
    fetchAssetText?: MountNomPluginElementOptions["fetchAssetText"];
    globalObject?: StratomiconGlobalObject;
    importModule?: (url: string) => Promise<unknown>;
    isCurrentEpoch?: () => boolean;
    onIframeMounted?: MountNomPluginElementOptions["onIframeMounted"];
    onShellEvent?: (eventName: string, handler: (payload?: any) => void) => () => void;
    transport?: StratomiconTransport | Readonly<ScopedPluginTransport> | null;
}

/** `.nom` entity and block Web Component host API exposed to UI plugins via `shell.nomViews`. */
interface ShellNomViewsApi {
    mountBlockView: (
        container: HTMLElement,
        entityDirective: string,
        blockDirective: string,
        nomContext: NomHandlerViewContext,
        mountOptions?: ShellNomViewMountOptions
    ) => Promise<MountedNomPluginViewHandle | null>;
    mountEntityView: (
        container: HTMLElement,
        entityDirective: string,
        nomContext: NomHandlerViewContext,
        mountOptions?: ShellNomViewMountOptions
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
    withRetainedStylesheets?: <T>(callback: () => T) => T;
}

/** Mounted plugin custom element contract supporting context injection and teardown. */
interface PluginHostElement extends HTMLElement {
    disconnectedCallback?: () => void;
    pluginContext?: PluginFileHostContext;
    setPluginContext?: (context: PluginFileHostContext) => void;
}

/** Context payload passed to a mounted non-`.nom` plugin file viewer Web Component. */
interface PluginFileHostContext {
    file: {
        fileName: string;
        relativePath: string;
        sizeBytes: number;
    };
    files?: Readonly<PluginFilesApi>;
    handler: Readonly<FileHandlerSpec>;
    hasWasm: boolean;
    log: Readonly<PluginLogApi>;
    openExternally?: () => Promise<boolean>;
    pluginId: string;
    previews?: Readonly<PluginPreviewsApi>;
    settings: Readonly<PluginSettingsApi>;
    readonly signal?: AbortSignal;
    syncRules: ResolvedSyncRules | null;
    thumbnails?: Readonly<PluginThumbnailsApi>;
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
        options?: {
            importModule?: (url: string) => Promise<unknown>;
            onOpenExternally?: (path: string) => void;
            transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null;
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
        callbacks?: {
            onOpenExternally?: (relativePath: string) => void;
            onToggleAlwaysOpenExternally?: (
                extension: string,
                enabled: boolean,
                checkboxElement: HTMLInputElement
            ) => void;
        } | null
    ) => void;
    renderRawTextFileView: (
        container: HTMLElement,
        openedFile: {
            content: string;
            fileName: string;
            relativePath: string;
            sizeBytes: number;
        },
        callbacks?: {
            onBlur?: (content: string) => void;
            onInput?: (content: string) => void;
            onOpenExternally?: (relativePath: string) => void;
        } | null
    ) => {
        getContent: () => string;
        isDirty: () => boolean;
        markSaved: (savedContent: string, savedSizeBytes?: number) => void;
        textarea: HTMLTextAreaElement;
    } | null;
    setAlwaysOpenExternally?: (
        extension: string,
        enabled: boolean
    ) => Promise<FileHandlerPreference[]>;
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

/** Plugin-scoped vault file mutation helper attached to `pluginContext.files`. */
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
    | {
          displayPath?: string;
          fileName?: string;
          fileUrl?: string | null;
          kind: "system";
          maxBase64Bytes?: number;
          mimeType?: string;
          readBase64?: (() => Promise<{ bytesBase64?: string; mimeType?: string } | null>) | null;
          validateDecodedBytes?:
              | ((bytes: Uint8Array, payloadMimeType?: string | null) => string | null)
              | null;
      };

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

/** Sanitized, frozen public action context stripped of `ownerData` and non-primitive fields. */
interface SanitizedPublicActionContext {
    data: Readonly<Record<string, boolean | number | string | null>>;
    kind: string;
    ownerPluginId: string | null;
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

/** Host-internal window type registrar used strictly by declarative views and manifest slot bridging. */
type HostWindowTypeRegistrar = (spec: {
    canRestore?: () => boolean;
    capabilities?: string[];
    default?: boolean;
    description?: string;
    findWindowForVaultFile?: (relativePath: string) => string | null;
    icon?: string;
    id: string;
    minHeight?: number;
    minWidth?: number;
    mobileLabel?: string;
    mount: WindowSlotMountFunction;
    onOpenEntity?: WindowSlotMountOptions["onOpenEntity"];
    onOpenLink?: WindowSlotMountOptions["onOpenLink"];
    onOpenSystemFile?: WindowSlotMountOptions["onOpenSystemFile"];
    onOpenVaultFile?: WindowSlotMountOptions["onOpenVaultFile"];
    order?: number;
    placement?: "bottom" | "none" | "top";
    ribbonVisible?: boolean | (() => boolean);
    title?: string;
    windowMode?: TileWindowMode;
}) => () => void;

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

/** Unified read-only catalog entry merging commands, context actions, ribbon actions, clipboard actions, and parameterized shortcuts. */
interface ShellActionCatalogEntry {
    readonly canExecuteGlobally: boolean;
    readonly category: string;
    readonly contexts: ReadonlyArray<string>;
    readonly danger: boolean;
    readonly description: string;
    readonly hasDynamicCondition: boolean;
    readonly icon: string;
    readonly id: string;
    readonly keywords: ReadonlyArray<string>;
    readonly menuGroup: string;
    readonly menuOrder: number;
    readonly origin: "core" | "external" | "shell";
    readonly placements: ReadonlyArray<string>;
    readonly pluginId: string | null;
    readonly routing: "focused_window" | "spawn_or_focus" | null;
    readonly shortLabel: string;
    readonly shortcut: string;
    readonly shortcuts: ReadonlyArray<string>;
    readonly sourceKind:
        | "clipboard_action"
        | "command"
        | "context_action"
        | "ribbon_action"
        | "shortcut";
    readonly title: string;
    readonly windowTypeId: string | null;
}

/** Filter parameters accepted by `listAllActions` and `shell.listActions`. */
interface ShellActionListFilter {
    category?: string;
    context?: string;
    pluginId?: string;
}

/** Resolved contextual action ready to render into classic or radial context menus. */
interface ResolvedShellAction {
    actionId: string;
    category: string;
    checked: boolean;
    contextKind: string;
    danger: boolean;
    disabled: boolean;
    icon: string;
    isCrossPlugin: boolean;
    label: string;
    menuGroup: string;
    menuOrder: number;
    pluginId: string | null;
    run: () => boolean;
    shortLabel: string;
    shortcut: string;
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

/** Internal entry shape stored by `createShellActionRegistry`. */
interface InternalActionEntry {
    category: string;
    contextSet: ReadonlySet<string>;
    contexts: ReadonlyArray<string>;
    danger: boolean;
    description: string;
    icon: string;
    id: string;
    isBuiltIn: boolean;
    isChecked: ((actionContext?: Readonly<ShellActionContext> | null) => boolean) | null;
    isCore: boolean;
    isDisabled: ((actionContext?: Readonly<ShellActionContext> | null) => boolean) | null;
    keywords: ReadonlyArray<string>;
    menuGroup: string;
    menuOrder: number;
    permissions: ReadonlyArray<string> | null;
    pluginId: string | null;
    resolveLabel: ((actionContext: Readonly<ShellActionContext>) => string) | null;
    routing: "focused_window" | "spawn_or_focus" | null;
    run: (actionContext?: Readonly<ShellActionContext> | null) => Promise<unknown> | unknown;
    shortLabel: string;
    shortcut: string;
    shortcuts: ReadonlyArray<string>;
    title: string;
    when: ((actionContext?: Readonly<ShellActionContext> | null) => boolean) | null;
    whenContext: Readonly<Record<string, boolean | number | string>> | null;
    windowTypeId: string | null;
}

/** Unified Shell Action and Command Registry returned by `createShellActionRegistry`. */
interface ShellActionRegistry {
    executeAction: (actionId: string, actionContext?: ShellActionContext | null) => boolean;
    executeCommand: (commandId: string) => boolean;
    getCommands: () => ReadonlyArray<Readonly<ShellCommandSnapshot>>;
    getVersion?: () => number;
    listAllActions: (filter?: ShellActionListFilter) => ReadonlyArray<Readonly<ShellActionSnapshot>>;
    registerAction: (
        pluginId: string | null,
        spec: ShellActionSpec,
        registerOptions?: {
            declaredWindowSlotIds?: ReadonlySet<string> | null;
            isBuiltIn?: boolean;
            isCore?: boolean;
            permissions?: ReadonlyArray<string> | null;
        }
    ) => () => void;
    registerCommand: (
        pluginId: string | null,
        spec: ShellActionSpec,
        registerOptions?: {
            declaredWindowSlotIds?: ReadonlySet<string> | null;
            isBuiltIn?: boolean;
            isCore?: boolean;
            permissions?: ReadonlyArray<string> | null;
        }
    ) => () => void;
    resolveContextActions: (
        contexts: ShellActionContext | ReadonlyArray<ShellActionContext> | null | undefined,
        resolveOptions?: {
            excludeActionIds?: ReadonlySet<string> | ReadonlyArray<string>;
            includeGlobal?: boolean;
        }
    ) => ReadonlyArray<Readonly<ResolvedShellAction>>;
    subscribe: (listener: (version: number) => void) => () => void;
    syncPresetCommands?: () => void;
    unregisterPluginCommands: (pluginId: string) => number;
    readonly version: number;
}

/** Backward-compatible alias for `ShellActionRegistry`. */
type ShellCommandRegistry = ShellActionRegistry;

/** Entity-blind metadata describing the currently focused `.nom` entity across tiled windows. */
interface ShellActiveEntityInfo {
    entityId: string;
    relativePath: string | null;
    title: string | null;
    windowId: string;
}

/** Frozen snapshot describing the single active Media Link session across Stratomicon. */
interface MediaLinkSnapshot {
    readonly canNext: boolean;
    readonly canPrevious: boolean;
    readonly canSeek: boolean;
    readonly currentTimeSeconds: number;
    readonly durationSeconds: number;
    readonly kind: "audio" | "video";
    readonly playbackRate: number;
    readonly playing: boolean;
    readonly pluginId: string;
    readonly sessionId: string;
    readonly subtitle: string;
    readonly title: string;
    readonly windowId: string | null;
    readonly workspaceId: number | null;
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

/** Internal record tracked by `createShellMediaLinkController`. */
interface InternalMediaSessionRecord {
    canNext: boolean;
    canPrevious: boolean;
    canSeek: boolean;
    currentTimeSeconds: number;
    durationSeconds: number;
    kind: "audio" | "video";
    onFocusSource: (() => void) | null;
    onNext: (() => Promise<void> | void) | null;
    onPause: (() => void) | null;
    onPlay: (() => void) | null;
    onPrevious: (() => Promise<void> | void) | null;
    onSeekTo: ((seconds: number) => void) | null;
    onStop: (() => void) | null;
    playbackRate: number;
    playing: boolean;
    pluginId: string;
    sessionId: string;
    subtitle: string;
    title: string;
    windowId: string | null;
    workspaceId: number | null;
}

/** Shell-owned global Media Link coordinator interface returned by `createShellMediaLinkController`. */
interface ShellMediaLinkController {
    clearAll: () => void;
    dispose: () => void;
    getActiveSnapshot: () => Readonly<MediaLinkSnapshot> | null;
    getPublicActiveSessionForPlugin: (pluginId: string) => Readonly<PublicMediaLinkSnapshot> | null;
    jumpToActiveSource: () => boolean;
    next: () => boolean;
    pause: () => boolean;
    play: () => boolean;
    previous: () => boolean;
    registerSession: (
        owner: { isCore: boolean; pluginId: string },
        spec: MediaLinkSessionSpec
    ) => Readonly<MediaLinkSessionHandle> | null;
    seekBy: (deltaSeconds: number) => boolean;
    seekTo: (targetSeconds: number) => boolean;
    stop: () => boolean;
    subscribe: (listener: (snapshot: Readonly<MediaLinkSnapshot> | null) => void) => () => void;
    syncWithWorkspaceStore: () => void;
    togglePlayback: () => boolean;
    unregisterPlugin: (pluginId: string) => void;
    unregisterWindow: (windowId: string) => void;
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
    clearBridgeDiagnostics?: () => boolean;
    clipboard?: Readonly<ShellClipboardApi>;
    closeSettings: () => void;
    closeWindow: (windowId: string) => Promise<boolean>;
    copyText: (text: string) => Promise<boolean>;
    createIcon: (iconName: string, extraClass?: string) => SVGElement;
    emit: (eventName: string, payload?: unknown) => void;
    fileViews: Readonly<ShellFileViewsApi>;
    focusWindow: (windowId: string) => boolean;
    getActiveEntity?: () => Readonly<ShellActiveEntityInfo> | null;
    getBridgeDiagnosticsSnapshot?: () => Promise<Readonly<BridgeDiagnosticsSnapshot> | null> | null;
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
    nomViews: Readonly<ShellNomViewsApi>;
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

/** Registered ribbon action descriptor tracked by the App Shell host. */
interface ShellRibbonActionEntry {
    icon: string;
    id: string;
    isActive: (() => boolean) | null;
    onClick: () => void;
    order: number;
    placement: "bottom" | "top";
    pluginId: string;
    title: string;
    tooltip: string;
}

/** Registered Top Bar plugin status item tracked by the App Shell host. */
interface ShellTopBarItemEntry {
    container: HTMLElement;
    id: string;
    order: number;
    pluginId: string;
}

/** Loaded UI plugin runtime handle stored in `ShellHostState.loadedPlugins`. */
interface ShellLoadedPluginHandle {
    abortController?: AbortController;
    dispose: (() => void) | { dispose: () => void } | null;
    getSandboxDiagnostics?: (() => PluginSandboxDiagnostics) | null;
    hostPermissionsKey?: string;
    origin: string;
    packageSha256?: string | null;
    registrationDisposers?: Set<(() => void) & { isRevocation?: boolean }>;
    styleLink: HTMLLinkElement | null;
    trimMemory?: (() => void) | null;
}

/** Privacy-safe primitive snapshot of a hover `pointermove` event for diagnostics. */
interface HoverPointerSnapshot {
    hitWindowId: string | null;
    mvX: number | null;
    mvY: number | null;
    pid: number | null;
    prevX: number | null;
    prevY: number | null;
    primary: number;
    scrX: number | null;
    scrY: number | null;
    trusted: number;
    x: number;
    y: number;
}

/** Monomorphic mutable state object owned by `createShellHost`. */
interface ShellHostState {
    activeEntity: Readonly<ShellActiveEntityInfo> | null;
    activeVaultEpoch: number;
    contextMenuMode: "classic" | "radial_default" | "radial_trigger";
    coreEventUnsubscribe: CoreEventSubscriptionDispose | null;
    customContextMenus: ContextMenusConfig | null;
    disposed: boolean;
    eventListeners: Map<string, Set<(payload?: unknown) => void>>;
    externalFileDropUnsubscribe: (() => void) | null;
    externalPluginSessionGeneration: number;
    language: "de" | "en" | "en-GB";
    lastCoreEventSeq: number;
    linkHandlers: LinkHandlerPreference[];
    loadedPlugins: Map<string, ShellLoadedPluginHandle>;
    loadingPlugins: Set<string>;
    loggingEnabled: boolean;
    loggingLevel: "debug" | "error" | "info" | "trace" | "warn";
    loggingPolicySynced: boolean;
    openingVaultPath: string | null;
    openingVaultToken: symbol | null;
    osMediaSessionCommandUnsubscribe: (() => void) | null;
    pendingFocusTraceMeta: { targetClass: string; targetTag: string; trigger: string } | null;
    pendingFocusTrigger: string | null;
    pendingHoverPointerSnapshot: HoverPointerSnapshot | null;
    platformCapabilities: PlatformCapabilities | null;
    pluginDescriptors: Map<string, PluginDescriptor>;
    pluginRuntimeErrors: Map<string, string>;
    pluginSessionGeneration: number;
    radialMarkingMode: boolean;
    radialMenuTrigger: string;
    reducedMotion: "no-preference" | "reduce" | "system";
    restoreWorkspaceState: boolean;
    ribbonActions: ShellRibbonActionEntry[];
    ribbonBottomActions: ShellRibbonActionEntry[];
    ribbonOrder: string[];
    systemFsJobProgressUnsubscribe: (() => void) | null;
    theme: string;
    themePreference: "dark" | "light" | "system";
    topBarItems: ShellTopBarItemEntry[];
    transport: StratomiconTransport | null;
    vaultSnapshot: VaultSnapshot | null;
    vaultTransitionGeneration: number;
    vaultWatchEnabled: boolean;
    windowActiveEntities: Map<string, Readonly<ShellActiveEntityInfo>>;
    windowCloseRequestedUnsubscribe: (() => void) | null;
    windowHeaderMode: "auto" | "pinned";
    windowHoverFocus: boolean;
    windowState: WindowState;
    windowStateChangedUnsubscribe: (() => void) | null;
}

/** Shell Settings controller interface returned by `createShellSettingsController`. */
interface ShellSettingsController {
    closeSettings: () => void;
    dispose: () => void;
    getActiveSectionPluginId: () => string | null;
    openSettings: (tabId?: string) => void;
    refreshFileHandlers: () => Promise<FileHandlerPreference[]>;
    refreshLinkHandlers?: () => Promise<LinkHandlerPreference[]>;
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
            title?: string;
        },
        sectionOptions?: { isCore?: boolean }
    ) => () => void;
    setContextMenuMode?: (mode: "classic" | "radial_default" | "radial_trigger") => void;
    setCustomContextMenus?: (config: ContextMenusConfig | null) => void;
    setExternalPluginErrors?: (
        errors: ReadonlyArray<ExternalPluginLoadError> | null | undefined
    ) => void;
    setExternalPluginsPath: (nextPath: string | null) => void;
    setFileHandlers: (entries: FileHandlerPreference[]) => void;
    setLinkHandlers?: (entries: LinkHandlerPreference[]) => void;
    setPluginPolicy: (policy: {
        allowExternalPlugins?: boolean;
        globalWasmEnabled?: boolean;
    }) => void;
    setPluginRuntimeErrors?: (
        errorMap: Map<string, string> | Record<string, string> | null | undefined
    ) => void;
    setPlugins: (plugins: PluginDescriptor[]) => void;
    setRadialMarkingMode?: (enabled: boolean) => void;
    setRadialMenuTrigger?: (trigger: string) => void;
    setReducedMotion?: (mode: string) => void;
    setRestoreWorkspaceState?: (enabled: boolean, hasActiveVault?: boolean) => void;
    setTheme: (theme: string) => void;
    setThumbnailLimits?: (limits: {
        maxCacheMb?: number;
        maxSourceFileMb?: number;
    }) => void;
    setTransport: (transport: StratomiconTransport | null) => void;
    setImageTagStorage?: (
        mode: "sidecar" | "embedded",
        hasActiveVault?: boolean,
        vaultKey?: string | null
    ) => void;
    setVaultExcludedPaths?: (
        patterns: string[],
        hasActiveVault?: boolean,
        vaultKey?: string | null
    ) => void;
    setVaultWatchEnabled?: (enabled: boolean, hasActiveVault?: boolean) => void;
    setVaultWatchSupported?: (supported: boolean) => void;
    setWindowHeaderMode?: (mode: "auto" | "pinned") => void;
    setWindowHoverFocus?: (enabled: boolean) => void;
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
        registrationDisposers?: Set<(() => void) & { isRevocation?: boolean }>,
        signal?: AbortSignal | null
    ) => Readonly<ShellPluginApi>;
    getSandboxDiagnosticsSnapshot?: () => Promise<
        Map<
            string,
            {
                activeFrames: number;
                mediaBlobUrls?: number;
                moduleBlobUrls: number;
                thumbnailBlobUrls: number;
                thumbnailPoolEntries: number;
            }
        >
    >;
    loadUiPlugins: (
        plugins: PluginDescriptor[],
        loadOptions?: { prefetchCoreModules?: boolean; skipDefaultWindow?: boolean }
    ) => Promise<void>;
    reconcileUiPlugins: (
        plugins: PluginDescriptor[],
        reconcileOptions?: { skipDefaultWindow?: boolean }
    ) => Promise<void>;
    trimLazyPluginRuntimes: () => void;
    unloadAllPlugins: () => void;
    unloadExternalUiPlugins: () => void;
    unloadPluginById: (pluginId: string) => boolean;
}

/** Internal context passed from `createShellHost` to `createShellPluginManager`. */
interface ShellPluginManagerContext {
    autoSaveDebounceMs?: number;
    bridgeDiagnostics?: PluginBridgeDiagnosticsCollector | null;
    cancelHoverFromSandbox?: (windowId: string) => void;
    clipboardController?: ShellClipboardController | null;
    closeWindowById: (windowId: string) => Promise<boolean>;
    commandRegistry?: ShellCommandRegistry;
    contextMenu: ContextMenuController;
    copyText?: (
        text: string,
        writerContext?: { sourcePluginId: string | null; sourceWindowId?: string | null }
    ) => Promise<boolean>;
    dataTransferBridge?: {
        beginExternalDrag: (
            windowId: string,
            payload: Record<string, any>
        ) => { reason?: string; sessionId: number | null };
        cancelExternalDrag: (windowId: string, payload: Record<string, any>) => void;
        finishExternalDrag: (windowId: string, payload: Record<string, any>) => void;
        getDiagnosticsSnapshot?: () => Map<string, { dropTargets: number }>;
        handleExternalWindowDisconnected: (windowId: string) => void;
        registerExternalWindow: (
            windowId: string,
            bridge: ExternalTransferWindowBridge
        ) => () => void;
        setExternalDropTargetConfig: (
            windowId: string,
            config: { accepts: ReadonlyArray<string>; active: boolean }
        ) => void;
        updateExternalDragMove: (windowId: string, payload: Record<string, any>) => void;
    };
    dispatchSandboxShortcut?: (shortcut: SandboxShortcutPayload) => void;
    documentObject: Document;
    elements: Record<string, any>;
    emit: (eventName: string, payload?: unknown) => void;
    ensureDefaultWindowOpen: () => void;
    fetchPluginAssetText?: MountSandboxedPluginIframeOptions["fetchAssetText"];
    focusWindowById: (windowId: string) => boolean;
    focusWindowFromSandbox?: (windowId: string) => void;
    getActiveEntity?: () => Readonly<ShellActiveEntityInfo> | null;
    getFocusedPluginId: () => string | null;
    getPluginManager?: () => ShellPluginManager | null;
    getWindowShell?: (windowId: string) => MountedWindowShell | null;
    globalObject: StratomiconGlobalObject;
    hoverWindowFromSandbox?: (
        windowId: string,
        pointerDetail?: SandboxHoverPointerDetail | null
    ) => void;
    importPluginModule: (url: string) => Promise<unknown>;
    isModalOpen?: () => boolean;
    isPluginSettingsTabActive?: (pluginId: string) => boolean;
    mediaLinkController?: ShellMediaLinkController | null;
    notify: (message: string, tone?: string, undoHandler?: (() => void) | null) => void;
    on: (eventName: string, handler: (payload?: any) => void) => () => void;
    onSandboxIframeMounted?: MountSandboxedPluginIframeOptions["onIframeMounted"];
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
    openSystemFile?: (
        callerPlugin: PluginDescriptor,
        absolutePath: string,
        openOptions?: ShellOpenSystemFileOptions,
        securityContext?: { hasActiveUserActivation?: boolean }
    ) => Promise<boolean>;
    openVaultFile: (
        relativePath: string,
        openOptions?: ShellOpenVaultFileOptions
    ) => Promise<boolean> | boolean;
    openVaultPath: (
        rawPath: string | null,
        openOptions?: { mustExist?: boolean; seedIfEmpty?: boolean; throwOnError?: boolean }
    ) => Promise<VaultSnapshot | null>;
    overlayController?: ShellOverlayController;
    reconcileShellView: () => void;
    registerWindowIframe?: (windowId: string, iframeElement: HTMLIFrameElement) => void;
    renderRibbon: () => void;
    renderTopBar: () => void;
    sessionStateController?: {
        clearWindowState: (
            pluginId: string,
            windowId: string,
            clearOptions?: { expectedVaultEpoch?: number | null }
        ) => Promise<boolean>;
        createPluginStateApi: (
            plugin: PluginDescriptor,
            registrationDisposers: Set<(() => void) & { isRevocation?: boolean }>,
            isAlive: () => boolean
        ) => Readonly<PluginStateApi>;
        flush?: (flushOptions?: {
            captureAll?: boolean;
            immediate?: boolean;
            keepalive?: boolean;
        }) => Promise<boolean>;
        getDiagnosticsSnapshot?: () => {
            perPluginQuotaBytes: number;
            plugins: Map<string, number>;
            totalBytes: number;
            totalQuotaBytes: number;
        };
        loadWindowState: (
            pluginId: string,
            windowId: string
        ) => Promise<WorkspaceStateEntry | null>;
        pruneWindowState: (pluginId: string, windowId: string) => void;
        registerWindowStateProvider: (
            pluginId: string,
            windowId: string,
            provider: WindowStateProvider,
            isAlive?: () => boolean
        ) => WindowStateProviderHandle;
        saveWindowState: (
            pluginId: string,
            windowId: string,
            entry: { data: unknown; version?: number },
            saveOptions?: { expectedVaultEpoch?: number | null; immediate?: boolean }
        ) => Promise<boolean>;
    };
    setTheme: (nextTheme: string) => void;
    setWindowActiveEntity?: (
        windowId: string,
        entityInfo: { entityId: string; relativePath?: string | null; title?: string | null } | null
    ) => boolean;
    settingsController: ShellSettingsController;
    spawnWindowByType: (
        typeId: string,
        spawnOptions?: Record<string, any>
    ) => TileWindowRecord | null;
    state: ShellHostState;
    toggleTheme: () => void;
    triggerRebuildIndex: () => Promise<IndexStats | null>;
    vaultController: ShellVaultController;
    workspaceStore: TileWorkspaceStore;
}

/** Root 3-Region Tile App Shell host instance returned by `createShellHost`. */
interface ShellHost {
    bootstrap: (transport: StratomiconTransport) => Promise<void>;
    commandRegistry?: ShellCommandRegistry;
    dispose: () => void;
    elements: Record<string, HTMLElement | null>;
    setBackendUnavailable: (
        error: unknown,
        onRetry?: (() => Promise<void> | void) | null
    ) => void;
    workspaceStore: TileWorkspaceStore;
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

declare var __stratomiconHandleBack: (() => boolean) | undefined;
