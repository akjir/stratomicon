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
