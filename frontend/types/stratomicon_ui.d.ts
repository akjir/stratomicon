// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Ambient TypeScript contracts for the built-in `STRAT-UI` kit (`context.ui`).
 */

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
    readonly onAccent: string;
    readonly onDanger: string;
    readonly radius: string;
    readonly radiusSm: string;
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
    setDisabled: (disabled: boolean) => void;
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
    attach: (documentObject: Document, signal?: AbortSignal | null) => void;
    getSections: () => UiOverlayShortcutSection[];
    handleKeyDown: (event: KeyboardEvent) => boolean;
}

/** Structured location payload accepted and stored by `context.ui.splitWorkspace`. */
type UiWorkspaceLocationData = Record<string, unknown> | ReadonlyArray<unknown>;

/** Caller input describing a generic tab location for `context.ui.splitWorkspace`. */
interface UiWorkspaceLocationInput {
    data?: UiWorkspaceLocationData | null;
    icon?: string | null;
    key: string;
    kind?: string;
    title?: string;
    tooltip?: string;
}

/** Normalized domain-agnostic tab location stored by `context.ui.splitWorkspace`. */
interface UiWorkspaceLocation {
    data: UiWorkspaceLocationData | null;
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
    cloneLocationData?: (data: UiWorkspaceLocationData) => UiWorkspaceLocationData | null;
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

/** Dual-pane slot identifier used by `context.ui.splitWorkspace`. */
type ViewportPaneId = "left" | "right";

/** Single tab descriptor produced by `context.ui.splitWorkspace.buildShellTabsPayload`. */
interface ShellTabEntry {
    closable?: boolean;
    dirty?: boolean;
    icon?: string;
    id: string;
    kind?: string;
    title: string;
    tooltip?: string;
}

/** Alias for a tab descriptor used inside tabbed workspace plugins. */
type ShellTabDescriptor = ShellTabEntry;

/** Single pane tab list and active tab ID inside `ShellTabsState.panes`. */
interface ShellTabPaneState {
    activeTabId: string | null;
    tabs: ShellTabEntry[];
}

/** Tab move or reorder request payload for `context.ui.splitWorkspace`. */
interface ShellTabMoveRequest {
    sourcePaneId: ViewportPaneId;
    tabId: string;
    targetIndex: number;
    targetPaneId: ViewportPaneId;
}

/** Pane-aware tab bar projection returned by `context.ui.splitWorkspace.buildShellTabsPayload`. */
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
                data: UiWorkspaceLocationData | null,
                location: UiWorkspaceLocation
            ) => UiWorkspaceLocationData | null;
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
