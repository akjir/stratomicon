// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure safe-DOM layout builders for the core `app-log` single-window Diagnostic logs console
 * (central toolbar + metadata strip + live console surface, Left Filter drawer, and Bottom
 * structured Event detail drawer).
 */

import { buildBridgeInspectorViewDom } from "./log_bridge_inspector_view.js";

const CAPTURE_LEVEL_OPTIONS = Object.freeze([
    ["trace", "Capture: Trace"],
    ["debug", "Capture: Debug"],
    ["info", "Capture: Info"],
]);

const QUICK_FILTER_SPECS = Object.freeze([
    Object.freeze({ id: "all", label: "All", title: "Show all captured log levels" }),
    Object.freeze({ id: "warn", label: "Warn+", title: "Show warnings, errors, and crashes" }),
    Object.freeze({ id: "error", label: "Error+", title: "Show errors and crashes only" }),
    Object.freeze({ id: "perf", label: "Perf", title: "Show entries with duration timing" }),
    Object.freeze({
        id: "slow",
        label: "Slow >=50ms",
        title: "Show entries with duration >= 50ms (min_ms:50)",
    }),
]);

const TIME_WINDOW_OPTIONS = Object.freeze([
    ["all", "All time"],
    ["1m", "Last 1 min"],
    ["5m", "Last 5 min"],
    ["15m", "Last 15 min"],
    ["since_marker", "Since last marker"],
]);

const VIEWER_LEVEL_OPTIONS = Object.freeze([
    ["trace", "Trace"],
    ["debug", "Debug"],
    ["info", "Info"],
    ["warn", "Warn"],
    ["error", "Error"],
    ["crash", "Crash"],
]);

const VIEWER_LEVEL_RANK = new Map([
    ["trace", 0],
    ["debug", 1],
    ["info", 2],
    ["warn", 3],
    ["error", 4],
    ["crash", 5],
]);

/**
 * @typedef {{
 *   bridgeInspector: ReturnType<typeof buildBridgeInspectorViewDom>,
 *   bridgeModeButton: HTMLButtonElement,
 *   captureLevelSelect: HTMLSelectElement,
 *   clearButton: HTMLButtonElement,
 *   consoleBody: HTMLDivElement,
 *   consolePanel: HTMLDivElement,
 *   copyButton: HTMLButtonElement,
 *   copyButtonLabel: HTMLSpanElement,
 *   exportButton: HTMLButtonElement,
 *   fileSelect: HTMLSelectElement,
 *   followPillButton: HTMLButtonElement,
 *   logsModeButton: HTMLButtonElement,
 *   markerButton: HTMLButtonElement,
 *   metadataPerfStats: HTMLSpanElement,
 *   metadataStrip: HTMLDivElement,
 *   metadataSummary: HTMLSpanElement,
 *   nextErrorButton: HTMLButtonElement,
 *   prevErrorButton: HTMLButtonElement,
 *   quickFilterButtons: Map<"all" | "error" | "perf" | "slow" | "warn", HTMLButtonElement>,
 *   quickFilterGroup: HTMLDivElement,
 *   refreshButton: HTMLButtonElement,
 *   root: HTMLElement,
 *   scrollBottomButton: HTMLButtonElement,
 *   selectionBar: HTMLDivElement,
 *   selectionClearButton: HTMLButtonElement,
 *   selectionCopyJsonlButton: HTMLButtonElement,
 *   selectionCopyTextButton: HTMLButtonElement,
 *   selectionCountLabel: HTMLSpanElement,
 *   selectionSelectAllButton: HTMLButtonElement,
 *   statsCounter: HTMLSpanElement,
 *   viewModeTabs: { dispose: () => void, setActiveId: (id: string) => void },
 *   wrapButton: HTMLButtonElement,
 * }} LogViewerSurfaceElements
 */

/**
 * @typedef {{
 *   caseSensitiveButton: HTMLButtonElement,
 *   levelSelect: HTMLSelectElement,
 *   pluginPills: HTMLDivElement,
 *   pluginsAllButton: HTMLButtonElement,
 *   pluginsNoneButton: HTMLButtonElement,
 *   resetFiltersButton: HTMLButtonElement,
 *   root: HTMLDivElement,
 *   searchInput: HTMLInputElement,
 *   subsystemPills: HTMLDivElement,
 *   subsystemsAllButton: HTMLButtonElement,
 *   subsystemsNoneButton: HTMLButtonElement,
 *   timeWindowSelect: HTMLSelectElement,
 * }} LogFilterDrawerElements
 */

/**
 * @typedef {{
 *   chipsRow: HTMLDivElement,
 *   copyButton: HTMLButtonElement,
 *   copyJsonButton: HTMLButtonElement,
 *   fieldsList: HTMLDivElement,
 *   fieldsSection: HTMLDivElement,
 *   filterEventButton: HTMLButtonElement,
 *   filterSourceButton: HTMLButtonElement,
 *   metaLabel: HTMLSpanElement,
 *   pre: HTMLPreElement,
 *   root: HTMLDivElement,
 * }} LogDetailDrawerElements
 */

/**
 * Builds the safe-DOM diagnostic log console mounted in the window central surface.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<ShellPluginApi>} shell Host shell API.
 * @param {{
 *   onViewModeChange?: (mode: "bridge" | "logs") => void,
 *   signal?: AbortSignal | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} [options] Optional UI kit and lifecycle options.
 * @returns {LogViewerSurfaceElements}
 */
export function buildLogViewerSurfaceDom(documentObject, shell, options = {}) {
    const ui = options.ui ?? null;
    const signal = options.signal ?? null;
    const root = documentObject.createElement("section");
    root.className = "log-viewer-view";
    root.id = "app-log-viewer";
    root.setAttribute("aria-label", "Diagnostic logs");

    const toolbarParts = buildLogViewerToolbar(documentObject, shell, {
        onViewModeChange: options.onViewModeChange,
        signal,
        ui,
    });
    const metadataParts = buildMetadataStrip(documentObject);
    const consoleParts = buildConsolePanel(documentObject);
    const bridgeInspector = buildBridgeInspectorViewDom(documentObject, ui, signal);

    root.append(
        toolbarParts.toolbar,
        metadataParts.metadataStrip,
        consoleParts.consolePanel,
        bridgeInspector.root
    );

    return {
        bridgeInspector,
        bridgeModeButton: toolbarParts.bridgeModeButton,
        captureLevelSelect: toolbarParts.captureLevelSelect,
        clearButton: toolbarParts.clearButton,
        consoleBody: consoleParts.consoleBody,
        consolePanel: consoleParts.consolePanel,
        copyButton: toolbarParts.copyButton,
        copyButtonLabel: toolbarParts.copyButtonLabel,
        exportButton: toolbarParts.exportButton,
        fileSelect: toolbarParts.fileSelect,
        followPillButton: toolbarParts.followPillButton,
        logsModeButton: toolbarParts.logsModeButton,
        markerButton: toolbarParts.markerButton,
        metadataPerfStats: metadataParts.metadataPerfStats,
        metadataStrip: metadataParts.metadataStrip,
        metadataSummary: metadataParts.metadataSummary,
        nextErrorButton: toolbarParts.nextErrorButton,
        prevErrorButton: toolbarParts.prevErrorButton,
        quickFilterButtons: toolbarParts.quickFilterButtons,
        quickFilterGroup: toolbarParts.quickFilterGroup,
        refreshButton: toolbarParts.refreshButton,
        root,
        scrollBottomButton: toolbarParts.scrollBottomButton,
        selectionBar: consoleParts.selectionBar,
        selectionClearButton: consoleParts.selectionClearButton,
        selectionCopyJsonlButton: consoleParts.selectionCopyJsonlButton,
        selectionCopyTextButton: consoleParts.selectionCopyTextButton,
        selectionCountLabel: consoleParts.selectionCountLabel,
        selectionSelectAllButton: consoleParts.selectionSelectAllButton,
        statsCounter: metadataParts.statsCounter,
        viewModeTabs: toolbarParts.viewModeTabs,
        wrapButton: toolbarParts.wrapButton,
    };
}

/**
 * Builds the Left Filter drawer DOM containing severity select, structured search input,
 * case sensitivity toggle, reset button, and source pills.
 * @param {Document} documentObject DOM factory.
 * @returns {LogFilterDrawerElements}
 */
export function buildLogFilterDrawerDom(documentObject) {
    const root = documentObject.createElement("div");
    root.className = "log-filter-drawer";

    const levelLabel = documentObject.createElement("label");
    levelLabel.className = "log-filter-label";
    levelLabel.setAttribute("for", "log-viewer-level-select");
    levelLabel.textContent = "Minimum level";

    const levelSelect = documentObject.createElement("select");
    levelSelect.className = "select-input";
    levelSelect.id = "log-viewer-level-select";
    levelSelect.setAttribute("aria-label", "Minimum level");
    syncViewerLevelSelectOptions(documentObject, levelSelect, "info");

    const timeWindowLabel = documentObject.createElement("label");
    timeWindowLabel.className = "log-filter-label";
    timeWindowLabel.setAttribute("for", "log-viewer-time-window-select");
    timeWindowLabel.textContent = "Time window";

    const timeWindowSelect = documentObject.createElement("select");
    timeWindowSelect.className = "select-input";
    timeWindowSelect.id = "log-viewer-time-window-select";
    timeWindowSelect.setAttribute("aria-label", "Time window");
    for (const [value, text] of TIME_WINDOW_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = value;
        option.textContent = text;
        timeWindowSelect.appendChild(option);
    }

    const searchHeader = documentObject.createElement("div");
    searchHeader.className = "log-pill-header";

    const searchLabel = documentObject.createElement("label");
    searchLabel.className = "log-filter-label";
    searchLabel.setAttribute("for", "log-viewer-search-input");
    searchLabel.textContent = "Filter text";

    const caseSensitiveButton = documentObject.createElement("button");
    caseSensitiveButton.className = "btn btn-xs log-case-toggle";
    caseSensitiveButton.id = "log-viewer-case-sensitive-button";
    caseSensitiveButton.type = "button";
    caseSensitiveButton.setAttribute("aria-pressed", "false");
    caseSensitiveButton.title = "Match case";
    caseSensitiveButton.textContent = "Aa";
    searchHeader.append(searchLabel, caseSensitiveButton);

    const searchInput = documentObject.createElement("input");
    searchInput.className = "text-input";
    searchInput.id = "log-viewer-search-input";
    searchInput.type = "search";
    searchInput.placeholder = "Filter event:, source:, key=val, min_ms:200, -exclude";
    searchInput.setAttribute("aria-label", "Filter log text");

    const searchHint = documentObject.createElement("p");
    searchHint.className = "muted-note log-search-hint";
    searchHint.textContent =
        "Supports event:<name>, source:<tag>, level:<lvl>, key=val, min_ms:<N>, -exclude";

    const subsystemSection = buildPillFilterSection(documentObject, {
        allButtonId: "log-filter-subsystems-all",
        containerId: "log-filter-subsystems",
        label: "Core subsystems",
        noneButtonId: "log-filter-subsystems-none",
    });
    const pluginSection = buildPillFilterSection(documentObject, {
        allButtonId: "log-filter-plugins-all",
        containerId: "log-filter-plugins",
        label: "Plugins",
        noneButtonId: "log-filter-plugins-none",
    });

    const resetRow = documentObject.createElement("div");
    resetRow.className = "log-filter-reset-row";
    const resetFiltersButton = documentObject.createElement("button");
    resetFiltersButton.className = "btn btn-xs";
    resetFiltersButton.id = "log-viewer-reset-filters-button";
    resetFiltersButton.type = "button";
    resetFiltersButton.textContent = "Reset filters";
    resetRow.appendChild(resetFiltersButton);

    root.append(
        levelLabel,
        levelSelect,
        timeWindowLabel,
        timeWindowSelect,
        searchHeader,
        searchInput,
        searchHint,
        subsystemSection.section,
        pluginSection.section,
        resetRow
    );

    return {
        caseSensitiveButton,
        levelSelect,
        pluginPills: pluginSection.pillsContainer,
        pluginsAllButton: pluginSection.allButton,
        pluginsNoneButton: pluginSection.noneButton,
        resetFiltersButton,
        root,
        searchInput,
        subsystemPills: subsystemSection.pillsContainer,
        subsystemsAllButton: subsystemSection.allButton,
        subsystemsNoneButton: subsystemSection.noneButton,
        timeWindowSelect,
    };
}

/**
 * Builds the Bottom Event detail drawer DOM displaying structured metadata chips,
 * copyable key-value fields, quick filter actions, and the full canonical raw line.
 * @param {Document} documentObject DOM factory.
 * @returns {LogDetailDrawerElements}
 */
export function buildLogDetailDrawerDom(documentObject) {
    const root = documentObject.createElement("div");
    root.className = "log-detail-drawer";

    const bar = documentObject.createElement("div");
    bar.className = "log-detail-bar";

    const metaLabel = documentObject.createElement("span");
    metaLabel.className = "log-detail-meta";
    metaLabel.textContent = "Click any log line to inspect its full payload.";

    const actions = documentObject.createElement("div");
    actions.className = "log-detail-actions";

    const filterSourceButton = documentObject.createElement("button");
    filterSourceButton.type = "button";
    filterSourceButton.id = "log-detail-filter-source-button";
    filterSourceButton.className = "btn btn-xs";
    filterSourceButton.textContent = "Filter source";
    filterSourceButton.disabled = true;

    const filterEventButton = documentObject.createElement("button");
    filterEventButton.type = "button";
    filterEventButton.id = "log-detail-filter-event-button";
    filterEventButton.className = "btn btn-xs";
    filterEventButton.textContent = "Filter event";
    filterEventButton.disabled = true;

    const copyButton = documentObject.createElement("button");
    copyButton.type = "button";
    copyButton.id = "log-detail-copy-line-button";
    copyButton.className = "btn btn-xs";
    copyButton.textContent = "Copy line";
    copyButton.disabled = true;

    const copyJsonButton = documentObject.createElement("button");
    copyJsonButton.type = "button";
    copyJsonButton.id = "log-detail-copy-json-button";
    copyJsonButton.className = "btn btn-xs";
    copyJsonButton.textContent = "Copy JSON";
    copyJsonButton.disabled = true;

    actions.append(filterSourceButton, filterEventButton, copyButton, copyJsonButton);
    bar.append(metaLabel, actions);

    const chipsRow = documentObject.createElement("div");
    chipsRow.className = "log-detail-chips";
    chipsRow.hidden = true;

    const fieldsSection = documentObject.createElement("div");
    fieldsSection.className = "log-detail-fields-section";
    fieldsSection.hidden = true;

    const fieldsList = documentObject.createElement("div");
    fieldsList.className = "log-detail-fields-grid";
    fieldsList.id = "log-detail-fields-grid";
    fieldsSection.appendChild(fieldsList);

    const pre = documentObject.createElement("pre");
    pre.className = "log-detail-pre";
    pre.textContent = "No event selected.";

    root.append(bar, chipsRow, fieldsSection, pre);
    return {
        chipsRow,
        copyButton,
        copyJsonButton,
        fieldsList,
        fieldsSection,
        filterEventButton,
        filterSourceButton,
        metaLabel,
        pre,
        root,
    };
}

/**
 * Builds one labeled multi-select pill filter section with All and None actions.
 * @param {Document} documentObject DOM factory.
 * @param {{ allButtonId: string, containerId: string, label: string, noneButtonId: string }} sectionConfiguration Section metadata.
 * @returns {{ allButton: HTMLButtonElement, noneButton: HTMLButtonElement, pillsContainer: HTMLDivElement, section: HTMLDivElement }}
 */
export function buildPillFilterSection(documentObject, sectionConfiguration) {
    const section = documentObject.createElement("div");
    section.className = "log-pill-section";

    const headerRow = documentObject.createElement("div");
    headerRow.className = "log-pill-header";

    const label = documentObject.createElement("span");
    label.className = "log-filter-label";
    label.textContent = sectionConfiguration.label;

    const quickActions = documentObject.createElement("div");
    quickActions.className = "log-pill-quick-actions";

    const allButton = documentObject.createElement("button");
    allButton.className = "btn btn-xs";
    allButton.id = sectionConfiguration.allButtonId;
    allButton.type = "button";
    allButton.textContent = "All";

    const noneButton = documentObject.createElement("button");
    noneButton.className = "btn btn-xs";
    noneButton.id = sectionConfiguration.noneButtonId;
    noneButton.type = "button";
    noneButton.textContent = "None";

    quickActions.append(allButton, noneButton);
    headerRow.append(label, quickActions);

    const pillsContainer = documentObject.createElement("div");
    pillsContainer.className = "log-pill-list";
    pillsContainer.id = sectionConfiguration.containerId;

    section.append(headerRow, pillsContainer);
    return { allButton, noneButton, pillsContainer, section };
}

/**
 * Creates a compact toolbar button with optional SVG icon.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<ShellPluginApi>} shell Host shell API.
 * @param {{ className: string, icon?: string, id: string, label: string, title?: string }} buttonDescriptor Button descriptor.
 * @returns {HTMLButtonElement}
 */
export function createToolbarButton(documentObject, shell, buttonDescriptor) {
    const button = documentObject.createElement("button");
    button.className = buttonDescriptor.className;
    button.id = buttonDescriptor.id;
    button.type = "button";
    if (buttonDescriptor.title) {
        button.title = buttonDescriptor.title;
    }
    if (buttonDescriptor.icon && typeof shell.createIcon === "function") {
        button.appendChild(shell.createIcon(buttonDescriptor.icon, "ui-icon-xs"));
    }
    const labelSpan = documentObject.createElement("span");
    labelSpan.textContent = buttonDescriptor.label;
    button.appendChild(labelSpan);
    return button;
}

/**
 * Renders an interactive row of toggleable source filter pills with optional abort signal cleanup.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} container Target container node.
 * @param {readonly string[]} items Ordered item identifiers.
 * @param {Set<string>} selectedSet Active selection set.
 * @param {(item: string) => void} onToggle Toggle callback.
 * @param {AbortSignal | null} [signal] Optional abort signal to clean up listeners on rebuild/unmount.
 */
export function renderTogglePillRow(
    documentObject,
    container,
    items,
    selectedSet,
    onToggle,
    signal = null
) {
    const fragment = documentObject.createDocumentFragment();
    for (const item of items) {
        const active = selectedSet.has(item);
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = active ? "log-filter-pill log-filter-pill-active" : "log-filter-pill";
        button.setAttribute("aria-pressed", String(active));
        button.setAttribute("data-filter-token", item);
        button.textContent = item;
        if (signal) {
            button.addEventListener("click", () => onToggle(item), { signal });
        } else {
            button.addEventListener("click", () => onToggle(item));
        }
        fragment.appendChild(button);
    }
    container.replaceChildren(fragment);
}

/**
 * Synchronizes the Left Filter `Minimum level` select options so `Trace` and `Debug` appear only
 * when active capture (or the loaded archive file) reaches that severity floor.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLSelectElement} levelSelect Target `<select>` control.
 * @param {string} minAllowedLevel Lowest selectable viewer level (`trace`, `debug`, or `info`).
 */
export function syncViewerLevelSelectOptions(documentObject, levelSelect, minAllowedLevel) {
    const normalizedMin =
        minAllowedLevel === "trace" || minAllowedLevel === "debug" ? minAllowedLevel : "info";
    const optionCount = levelSelect.options?.length ?? levelSelect.children?.length ?? 0;
    if (levelSelect.dataset?.minAllowedLevel === normalizedMin && optionCount > 0) {
        return;
    }
    const minRank = VIEWER_LEVEL_RANK.get(normalizedMin) ?? 2;
    const fragment = documentObject.createDocumentFragment();
    for (const [value, text] of VIEWER_LEVEL_OPTIONS) {
        if ((VIEWER_LEVEL_RANK.get(value) ?? 2) < minRank) {
            continue;
        }
        const option = documentObject.createElement("option");
        option.value = value;
        option.textContent = text;
        fragment.appendChild(option);
    }
    levelSelect.replaceChildren(fragment);
    if (levelSelect.dataset) {
        levelSelect.dataset.minAllowedLevel = normalizedMin;
    }
}

function buildConsolePanel(documentObject) {
    const consolePanel = documentObject.createElement("div");
    consolePanel.className = "log-console-panel";

    const selectionBar = documentObject.createElement("div");
    selectionBar.className = "log-selection-bar";
    selectionBar.id = "log-viewer-selection-bar";
    selectionBar.hidden = true;

    const selectionCountLabel = documentObject.createElement("span");
    selectionCountLabel.className = "log-selection-count";
    selectionCountLabel.id = "log-selection-count";
    selectionCountLabel.textContent = "0 lines selected";

    const selectionActions = documentObject.createElement("div");
    selectionActions.className = "log-selection-actions";

    const selectionCopyTextButton = documentObject.createElement("button");
    selectionCopyTextButton.type = "button";
    selectionCopyTextButton.id = "log-selection-copy-text-button";
    selectionCopyTextButton.className = "btn btn-xs";
    selectionCopyTextButton.textContent = "Copy text";

    const selectionCopyJsonlButton = documentObject.createElement("button");
    selectionCopyJsonlButton.type = "button";
    selectionCopyJsonlButton.id = "log-selection-copy-jsonl-button";
    selectionCopyJsonlButton.className = "btn btn-xs";
    selectionCopyJsonlButton.textContent = "Copy JSONL";

    const selectionSelectAllButton = documentObject.createElement("button");
    selectionSelectAllButton.type = "button";
    selectionSelectAllButton.id = "log-selection-select-all-button";
    selectionSelectAllButton.className = "btn btn-xs";
    selectionSelectAllButton.textContent = "Select all visible";

    const selectionClearButton = documentObject.createElement("button");
    selectionClearButton.type = "button";
    selectionClearButton.id = "log-selection-clear-button";
    selectionClearButton.className = "btn btn-xs";
    selectionClearButton.textContent = "Clear";

    selectionActions.append(
        selectionCopyTextButton,
        selectionCopyJsonlButton,
        selectionSelectAllButton,
        selectionClearButton
    );
    selectionBar.append(selectionCountLabel, selectionActions);

    const consoleBody = documentObject.createElement("div");
    consoleBody.className = "log-console-body";
    consoleBody.id = "log-viewer-console";
    consoleBody.setAttribute("role", "listbox");
    consoleBody.setAttribute("aria-multiselectable", "true");
    consoleBody.setAttribute("aria-label", "Diagnostic log entries");
    consoleBody.tabIndex = 0;
    consolePanel.append(selectionBar, consoleBody);

    return {
        consoleBody,
        consolePanel,
        selectionBar,
        selectionClearButton,
        selectionCopyJsonlButton,
        selectionCopyTextButton,
        selectionCountLabel,
        selectionSelectAllButton,
    };
}

function buildLogViewerToolbar(documentObject, shell, options) {
    const ui = options?.ui ?? null;
    const signal = options?.signal ?? undefined;
    const onViewModeChange =
        typeof options?.onViewModeChange === "function" ? options.onViewModeChange : null;

    const streamGroup = documentObject.createElement("div");
    streamGroup.className = "log-viewer-stream-group";

    const viewModeSwitch = buildViewModeTabs(documentObject, ui, signal, onViewModeChange);

    const followPillButton = documentObject.createElement("button");
    followPillButton.className = "btn btn-xs log-follow-pill";
    followPillButton.id = "log-viewer-follow-pill";
    followPillButton.type = "button";
    followPillButton.dataset.followState = "live";
    followPillButton.title = "Toggle live auto-follow (F)";
    followPillButton.textContent = "Live";

    const captureLevelSelect = documentObject.createElement("select");
    captureLevelSelect.className = "select-input log-capture-select";
    captureLevelSelect.id = "log-viewer-capture-level-select";
    captureLevelSelect.setAttribute("aria-label", "Capture log level");
    captureLevelSelect.title = "Minimum severity captured into device-local settings and daily log files";
    for (const [value, text] of CAPTURE_LEVEL_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = value;
        option.textContent = text;
        captureLevelSelect.appendChild(option);
    }

    const fileSelect = documentObject.createElement("select");
    fileSelect.className = "select-input log-file-select";
    fileSelect.id = "log-viewer-file-select";
    fileSelect.setAttribute("aria-label", "Select log file");
    const liveOption = documentObject.createElement("option");
    liveOption.value = "";
    liveOption.textContent = "Live stream";
    fileSelect.appendChild(liveOption);

    const prevErrorButton = createToolbarButton(documentObject, shell, {
        className: "btn btn-xs",
        icon: "chevron-up",
        id: "log-viewer-prev-error-button",
        label: "Prev error",
        title: "Jump to previous error or crash",
    });
    const nextErrorButton = createToolbarButton(documentObject, shell, {
        className: "btn btn-xs",
        icon: "chevron-down",
        id: "log-viewer-next-error-button",
        label: "Next error",
        title: "Jump to next error or crash",
    });

    const quickFilterGroup = documentObject.createElement("div");
    quickFilterGroup.className = "log-quick-filters";
    quickFilterGroup.setAttribute("role", "group");
    quickFilterGroup.setAttribute("aria-label", "Quick filters");
    /** @type {Map<"all" | "error" | "perf" | "slow" | "warn", HTMLButtonElement>} */
    const quickFilterButtons = new Map();
    for (const spec of QUICK_FILTER_SPECS) {
        const filterButton = documentObject.createElement("button");
        filterButton.type = "button";
        filterButton.id = `log-quick-filter-${spec.id}`;
        filterButton.className = "btn btn-xs log-quick-filter-btn";
        filterButton.setAttribute("aria-pressed", spec.id === "all" ? "true" : "false");
        filterButton.title = spec.title;
        filterButton.textContent = spec.label;
        quickFilterButtons.set(
            /** @type {"all" | "error" | "perf" | "slow" | "warn"} */ (spec.id),
            filterButton
        );
        quickFilterGroup.appendChild(filterButton);
    }

    streamGroup.append(
        viewModeSwitch.root,
        followPillButton,
        captureLevelSelect,
        fileSelect,
        quickFilterGroup,
        prevErrorButton,
        nextErrorButton
    );

    const actions = documentObject.createElement("div");
    actions.className = "log-viewer-actions";

    const wrapButton = documentObject.createElement("button");
    wrapButton.className = "btn btn-xs log-wrap-toggle";
    wrapButton.id = "log-viewer-wrap-button";
    wrapButton.type = "button";
    wrapButton.setAttribute("aria-pressed", "false");
    wrapButton.title = "Toggle line wrapping";
    wrapButton.textContent = "Wrap";

    const copyButton = documentObject.createElement("button");
    copyButton.className = "btn btn-xs";
    copyButton.id = "log-viewer-copy-button";
    copyButton.type = "button";
    copyButton.title = "Copy selected or visible log lines";
    if (typeof shell.createIcon === "function") {
        copyButton.appendChild(shell.createIcon("copy", "ui-icon-xs"));
    }
    const copyButtonLabel = documentObject.createElement("span");
    copyButtonLabel.textContent = "Copy visible (0)";
    copyButton.appendChild(copyButtonLabel);

    const markerButton = createToolbarButton(documentObject, shell, {
        className: "btn btn-xs",
        id: "log-viewer-marker-button",
        label: "Marker",
        title: "Insert a diagnostic marker into the live log stream (M)",
    });
    const refreshButton = createToolbarButton(documentObject, shell, {
        className: "btn btn-xs",
        icon: "refresh",
        id: "log-viewer-refresh-button",
        label: "Refresh",
    });
    const exportButton = createToolbarButton(documentObject, shell, {
        className: "btn btn-xs",
        icon: "download",
        id: "log-viewer-export-button",
        label: "Export",
        title: "Copy or export logs and diagnostic reports",
    });
    const scrollBottomButton = createToolbarButton(documentObject, shell, {
        className: "btn btn-xs",
        id: "log-viewer-scroll-bottom-button",
        label: "Scroll to bottom",
    });
    const clearButton = createToolbarButton(documentObject, shell, {
        className: "btn btn-danger btn-xs",
        id: "log-viewer-clear-button",
        label: "Clear log",
    });
    actions.append(
        wrapButton,
        copyButton,
        markerButton,
        refreshButton,
        exportButton,
        scrollBottomButton,
        clearButton
    );

    const toolbar =
        typeof ui?.components?.createToolbar === "function"
            ? ui.components.createToolbar(documentObject, {
                  className: "log-viewer-header",
                  compact: true,
                  left: streamGroup,
                  right: actions,
              })
            : createFallbackLogToolbar(documentObject, streamGroup, actions);

    return {
        bridgeModeButton: viewModeSwitch.bridgeModeButton,
        captureLevelSelect,
        clearButton,
        copyButton,
        copyButtonLabel,
        exportButton,
        fileSelect,
        followPillButton,
        logsModeButton: viewModeSwitch.logsModeButton,
        markerButton,
        nextErrorButton,
        prevErrorButton,
        quickFilterButtons,
        quickFilterGroup,
        refreshButton,
        scrollBottomButton,
        toolbar,
        viewModeTabs: viewModeSwitch.tabsHandle,
        wrapButton,
    };
}

function buildViewModeTabs(documentObject, ui, signal, onViewModeChange) {
    if (typeof ui?.components?.createTabs === "function") {
        const handle = ui.components.createTabs(documentObject, {
            activeId: "logs",
            ariaLabel: "Diagnostic view mode",
            className: "log-view-mode-switch",
            onChange: (nextId) => {
                onViewModeChange?.(nextId === "bridge" ? "bridge" : "logs");
            },
            signal: signal ?? undefined,
            tabs: [
                { id: "logs", label: "Logs" },
                { id: "bridge", label: "Bridge inspector" },
            ],
            variant: "segmented",
        });
        const logsModeButton = /** @type {HTMLButtonElement} */ (
            handle.root.querySelector('[data-tab-id="logs"]')
        );
        const bridgeModeButton = /** @type {HTMLButtonElement} */ (
            handle.root.querySelector('[data-tab-id="bridge"]')
        );
        if (logsModeButton) {
            logsModeButton.id = "log-viewer-mode-logs";
        }
        if (bridgeModeButton) {
            bridgeModeButton.id = "log-viewer-mode-bridge";
        }
        return {
            bridgeModeButton,
            logsModeButton,
            root: handle.root,
            tabsHandle: {
                dispose: handle.dispose,
                setActiveId: handle.setActiveId,
            },
        };
    }

    const viewSwitch = documentObject.createElement("div");
    viewSwitch.className = "log-view-mode-switch";
    viewSwitch.setAttribute("role", "tablist");
    viewSwitch.setAttribute("aria-label", "Diagnostic view mode");

    const logsModeButton = documentObject.createElement("button");
    logsModeButton.className = "btn btn-xs log-view-mode-btn log-view-mode-btn-active";
    logsModeButton.id = "log-viewer-mode-logs";
    logsModeButton.type = "button";
    logsModeButton.setAttribute("role", "tab");
    logsModeButton.setAttribute("aria-selected", "true");
    logsModeButton.textContent = "Logs";

    const bridgeModeButton = documentObject.createElement("button");
    bridgeModeButton.className = "btn btn-xs log-view-mode-btn";
    bridgeModeButton.id = "log-viewer-mode-bridge";
    bridgeModeButton.type = "button";
    bridgeModeButton.setAttribute("role", "tab");
    bridgeModeButton.setAttribute("aria-selected", "false");
    bridgeModeButton.textContent = "Bridge inspector";

    const onLogsClick = () => onViewModeChange?.("logs");
    const onBridgeClick = () => onViewModeChange?.("bridge");
    logsModeButton.addEventListener("click", onLogsClick);
    bridgeModeButton.addEventListener("click", onBridgeClick);
    viewSwitch.append(logsModeButton, bridgeModeButton);

    return {
        bridgeModeButton,
        logsModeButton,
        root: viewSwitch,
        tabsHandle: {
            dispose() {
                logsModeButton.removeEventListener("click", onLogsClick);
                bridgeModeButton.removeEventListener("click", onBridgeClick);
            },
            setActiveId(nextId) {
                const isBridge = nextId === "bridge";
                logsModeButton.setAttribute("aria-selected", String(!isBridge));
                logsModeButton.className = !isBridge
                    ? "btn btn-xs log-view-mode-btn log-view-mode-btn-active"
                    : "btn btn-xs log-view-mode-btn";
                bridgeModeButton.setAttribute("aria-selected", String(isBridge));
                bridgeModeButton.className = isBridge
                    ? "btn btn-xs log-view-mode-btn log-view-mode-btn-active"
                    : "btn btn-xs log-view-mode-btn";
            },
        },
    };
}

function createFallbackLogToolbar(documentObject, streamGroup, actions) {
    const toolbar = documentObject.createElement("header");
    toolbar.className = "log-viewer-header";
    toolbar.append(streamGroup, actions);
    return toolbar;
}

function buildMetadataStrip(documentObject) {
    const metadataStrip = documentObject.createElement("div");
    metadataStrip.className = "log-metadata-strip log-metadata-card";
    metadataStrip.id = "log-viewer-metadata";

    const metadataSummary = documentObject.createElement("span");
    metadataSummary.className = "log-metadata-summary";
    metadataSummary.id = "log-viewer-metadata-summary";
    metadataSummary.textContent = "Diagnostic logging";

    const metadataCounters = documentObject.createElement("div");
    metadataCounters.className = "log-metadata-counters";

    const metadataPerfStats = documentObject.createElement("span");
    metadataPerfStats.className = "log-metadata-perf";
    metadataPerfStats.id = "log-viewer-perf-stats";
    metadataPerfStats.hidden = true;

    const statsCounter = documentObject.createElement("span");
    statsCounter.className = "log-metadata-stats";
    statsCounter.id = "log-viewer-stats";
    statsCounter.textContent = "Entries: 0 · Warnings: 0 · Errors: 0";

    metadataCounters.append(metadataPerfStats, statsCounter);
    metadataStrip.append(metadataSummary, metadataCounters);

    return { metadataPerfStats, metadataStrip, metadataSummary, statsCounter };
}
