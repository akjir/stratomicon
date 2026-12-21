// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM diagnostic log console builder, line filter/classifier helpers, and viewer controller
 * for the core `app-log` plugin.
 */

const CORE_SUBSYSTEMS = Object.freeze([
    "CORE",
    "NOM",
    "INDEX",
    "SYNC",
    "MCP",
    "PLUGIN",
    "TRANSPORT",
    "UI",
]);
const DEFAULT_VIRTUAL_VIEWPORT_PX = 600;
const LEVEL_RANK = new Map([
    ["debug", 0],
    ["info", 1],
    ["warn", 2],
    ["error", 3],
    ["crash", 4],
]);
const LOG_VIEWER_STATE_VERSION = 1;
const MAX_LOG_FILTER_SEARCH_LENGTH = 512;
const MAX_LOG_FILTER_PLUGINS = 128;
const LOG_ROW_STRIDE_PX = 24;
const SCROLL_END_PROXIMITY_PX = 24;
const VIEWER_LEVEL_OPTIONS = Object.freeze([
    ["debug", "Debug"],
    ["info", "Info"],
    ["warn", "Warn"],
    ["error", "Error"],
    ["crash", "Crash"],
]);
const VIRTUAL_OVERSCAN_ROWS = 16;
const VIRTUAL_WINDOW_THRESHOLD = 80;

/**
 * @typedef {{
 *   clearButton: HTMLButtonElement,
 *   consoleBody: HTMLDivElement,
 *   copyAllButton: HTMLButtonElement,
 *   copyFilteredButton: HTMLButtonElement,
 *   levelSelect: HTMLSelectElement,
 *   metadataSummary: HTMLSpanElement,
 *   pluginPills: HTMLDivElement,
 *   pluginsAllButton: HTMLButtonElement,
 *   pluginsNoneButton: HTMLButtonElement,
 *   refreshButton: HTMLButtonElement,
 *   root: HTMLElement,
 *   scrollBottomButton: HTMLButtonElement,
 *   searchInput: HTMLInputElement,
 *   statsCounter: HTMLSpanElement,
 *   subsystemPills: HTMLDivElement,
 *   subsystemsAllButton: HTMLButtonElement,
 *   subsystemsNoneButton: HTMLButtonElement,
 * }} LogViewerElements
 */

/**
 * @typedef {{
 *   autoFollow: boolean,
 *   filteredLines: Array<LogLineEntry>,
 *   hasCustomPluginSelection: boolean,
 *   knownPluginIds: Set<string>,
 *   lastPillsSignature: string,
 *   lastVirtualRange: { endIndex: number, startIndex: number, totalCount: number } | null,
 *   minimumLevel: string,
 *   searchText: string,
 *   selectedPlugins: Set<string>,
 *   selectedSubsystems: Set<string>,
 *   viewportElements: LogViewerElements | null,
 *   viewportMounted: boolean,
 * }} LogViewerState
 */

/**
 * Builds the safe-DOM diagnostic log viewer layout inside the main Viewport.
 * @param {Document} documentObject DOM factory.
 * @param {ShellPluginApi} shell Host shell API.
 * @returns {LogViewerElements}
 */
export function buildLogViewerDom(documentObject, shell) {
    const root = documentObject.createElement("section");
    root.className = "log-viewer-view";
    root.id = "app-log-viewer";
    root.setAttribute("aria-label", "Diagnostic logs");

    const headerParts = buildLogViewerHeader(documentObject, shell);
    const controlParts = buildLogControlPanel(documentObject);
    const consoleParts = buildConsolePanel(documentObject);

    root.append(headerParts.header, controlParts.controlPanel, consoleParts.consolePanel);

    return {
        clearButton: headerParts.clearButton,
        consoleBody: consoleParts.consoleBody,
        copyAllButton: headerParts.copyAllButton,
        copyFilteredButton: headerParts.copyFilteredButton,
        levelSelect: controlParts.levelSelect,
        metadataSummary: controlParts.metadataSummary,
        pluginPills: controlParts.pluginSection.pillsContainer,
        pluginsAllButton: controlParts.pluginSection.allButton,
        pluginsNoneButton: controlParts.pluginSection.noneButton,
        refreshButton: headerParts.refreshButton,
        root,
        scrollBottomButton: headerParts.scrollBottomButton,
        searchInput: controlParts.searchInput,
        statsCounter: controlParts.statsCounter,
        subsystemPills: controlParts.subsystemSection.pillsContainer,
        subsystemsAllButton: controlParts.subsystemSection.allButton,
        subsystemsNoneButton: controlParts.subsystemSection.noneButton,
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
    allButton.className = "btn btn-subtle btn-xs";
    allButton.id = sectionConfiguration.allButtonId;
    allButton.type = "button";
    allButton.textContent = "All";

    const noneButton = documentObject.createElement("button");
    noneButton.className = "btn btn-subtle btn-xs";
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
 * Returns the CSS class string styling a single log line row by severity or header status.
 * @param {{ isHeader?: boolean, level?: string | null }} entry Parsed log line entry.
 * @returns {string}
 */
export function classifyRowClassName(entry) {
    if (entry.isHeader) {
        return "log-line-row log-line-header";
    }
    switch (entry.level) {
        case "crash":
            return "log-line-row log-line-crash";
        case "error":
            return "log-line-row log-line-error";
        case "warn":
            return "log-line-row log-line-warn";
        case "debug":
            return "log-line-row log-line-debug";
        default:
            return "log-line-row";
    }
}

/**
 * Creates the mount, filter, render, and toolbar controller for the Diagnostic logs viewport.
 * @param {{ documentObject: Document, getSnapshot: () => LogSnapshot | null, globalObject: StratomiconGlobalObject, onClearLogs: () => Promise<void> | void, onMounted: () => void, onRefresh: () => void, onStateChanged?: () => void, onUnmounted: () => void, shell: ShellPluginApi }} options Controller dependencies.
 * @returns {{ applyFilterState: (saved: { data: unknown, version: number }) => boolean, getFilterState: () => Record<string, unknown>, isMounted: () => boolean, mount: (container: HTMLElement) => () => void, registerPluginIds: (pluginIds: Iterable<string>) => void, render: () => void, resetFilterState: () => void }}
 */
export function createLogViewerController(options) {
    /** @type {LogViewerState} */
    const viewerState = {
        autoFollow: true,
        filteredLines: [],
        hasCustomPluginSelection: false,
        knownPluginIds: new Set(),
        lastPillsSignature: "",
        lastVirtualRange: null,
        minimumLevel: "debug",
        searchText: "",
        selectedPlugins: new Set(),
        selectedSubsystems: new Set(CORE_SUBSYSTEMS),
        viewportElements: null,
        viewportMounted: false,
    };

    const notifyStateChanged = () => {
        if (typeof options.onStateChanged === "function") {
            options.onStateChanged();
        }
    };

    const isMounted = () => viewerState.viewportMounted;

    const registerPluginIds = (pluginIds) => {
        for (const pluginId of pluginIds ?? []) {
            if (typeof pluginId !== "string" || pluginId.length === 0) {
                continue;
            }
            if (!viewerState.knownPluginIds.has(pluginId)) {
                viewerState.knownPluginIds.add(pluginId);
                if (!viewerState.hasCustomPluginSelection) {
                    viewerState.selectedPlugins.add(pluginId);
                }
            }
        }
    };

    const render = () => {
        const elements = viewerState.viewportElements;
        if (!elements) {
            return;
        }
        const snapshot = options.getSnapshot();
        elements.metadataSummary.textContent =
            snapshot?.headerSummary ?? "Diagnostic logging is initializing.";
        elements.metadataSummary.title = snapshot?.activeFilePath ?? snapshot?.activeFileName ?? "";

        const totalEntries = snapshot?.totalEntries ?? 0;
        const warningCount = snapshot?.warningCount ?? 0;
        const errorCount = snapshot?.errorCount ?? 0;
        elements.statsCounter.textContent =
            `Entries: ${totalEntries} · Warnings: ${warningCount} · Errors: ${errorCount}`;

        elements.levelSelect.value = viewerState.minimumLevel;
        if (elements.searchInput.value !== viewerState.searchText) {
            elements.searchInput.value = viewerState.searchText;
        }
        renderFilterPills(
            options.documentObject,
            elements,
            viewerState,
            render,
            notifyStateChanged
        );
        renderConsoleLines(
            options.documentObject,
            elements,
            viewerState,
            snapshot,
            collectFilteredLines(viewerState, snapshot)
        );
    };

    const getFilterState = () => ({
        autoFollow: Boolean(viewerState.autoFollow),
        minimumLevel: viewerState.minimumLevel,
        searchText: viewerState.searchText.slice(0, MAX_LOG_FILTER_SEARCH_LENGTH),
        selectedPlugins: viewerState.hasCustomPluginSelection
            ? [...viewerState.selectedPlugins].sort().slice(0, MAX_LOG_FILTER_PLUGINS)
            : null,
        selectedSubsystems: [...viewerState.selectedSubsystems].sort(),
    });

    const resetFilterState = () => {
        viewerState.autoFollow = true;
        viewerState.hasCustomPluginSelection = false;
        viewerState.minimumLevel = "debug";
        viewerState.searchText = "";
        viewerState.selectedSubsystems = new Set(CORE_SUBSYSTEMS);
        viewerState.selectedPlugins = new Set(viewerState.knownPluginIds);
        viewerState.lastPillsSignature = "";
        if (viewerState.viewportMounted) {
            render();
        }
    };

    const applyFilterState = (saved) => {
        const parsed = validateLogViewerFilterState(saved);
        if (parsed === null) {
            return false;
        }
        viewerState.autoFollow = parsed.autoFollow;
        viewerState.minimumLevel = parsed.minimumLevel;
        viewerState.searchText = parsed.searchText;
        viewerState.selectedSubsystems = new Set(parsed.selectedSubsystems);
        if (parsed.selectedPlugins === null) {
            viewerState.hasCustomPluginSelection = false;
            viewerState.selectedPlugins = new Set(viewerState.knownPluginIds);
        } else {
            viewerState.hasCustomPluginSelection = true;
            viewerState.selectedPlugins = new Set(parsed.selectedPlugins);
        }
        viewerState.lastPillsSignature = "";
        if (viewerState.viewportMounted) {
            render();
        }
        return true;
    };

    const mount = (container) => {
        const disposers = [];
        const elements = buildLogViewerDom(options.documentObject, options.shell);
        container.replaceChildren(elements.root);
        viewerState.viewportElements = elements;
        viewerState.viewportMounted = true;
        viewerState.lastPillsSignature = "";
        viewerState.lastVirtualRange = null;

        bindViewerToolbarListeners(disposers, elements, viewerState, options, notifyStateChanged);
        bindViewerFilterListeners(
            disposers,
            options.documentObject,
            elements,
            viewerState,
            render,
            notifyStateChanged
        );

        render();
        options.onMounted();

        return () => {
            options.onUnmounted();
            viewerState.viewportMounted = false;
            viewerState.viewportElements = null;
            viewerState.filteredLines = [];
            viewerState.lastPillsSignature = "";
            viewerState.lastVirtualRange = null;
            disposeListenerList(disposers);
        };
    };

    return {
        applyFilterState,
        getFilterState,
        isMounted,
        mount,
        registerPluginIds,
        render,
        resetFilterState,
    };
}

/**
 * Creates a compact toolbar button with optional SVG icon.
 * @param {Document} documentObject DOM factory.
 * @param {ShellPluginApi} shell Host shell API.
 * @param {{ className: string, icon?: string, id: string, label: string }} buttonDescriptor Button descriptor.
 * @returns {HTMLButtonElement}
 */
export function createToolbarButton(documentObject, shell, buttonDescriptor) {
    const button = documentObject.createElement("button");
    button.className = buttonDescriptor.className;
    button.id = buttonDescriptor.id;
    button.type = "button";
    if (buttonDescriptor.icon && typeof shell.createIcon === "function") {
        button.appendChild(shell.createIcon(buttonDescriptor.icon, "ui-icon-xs"));
    }
    const labelSpan = documentObject.createElement("span");
    labelSpan.textContent = buttonDescriptor.label;
    button.appendChild(labelSpan);
    return button;
}

/**
 * Formats an unknown error into a concise Sentence-case status message.
 * @param {unknown} error Caught error object.
 * @returns {string}
 */
export function formatLogError(error) {
    if (error instanceof Error && error.message.length > 0) {
        return error.message;
    }
    return "Log operation failed.";
}

/**
 * Evaluates whether a single log line matches active severity, source, and text filters.
 * @param {{ isHeader?: boolean, level?: string | null, sourceLabel?: string | null, text: string }} entry Log line.
 * @param {{ allPluginsSelected: boolean, allSubsystemsSelected: boolean, minRank: number, normalizedQuery: string, selectedPlugins: Set<string>, selectedSubsystems: Set<string> }} criteria Filter state.
 * @returns {boolean}
 */
export function matchesLogLine(entry, criteria) {
    const minimumRank = criteria.minRank ?? 0;
    if (entry.isHeader) {
        if (criteria.normalizedQuery.length > 0) {
            return entry.text.toLowerCase().includes(criteria.normalizedQuery);
        }
        return minimumRank === 0 && criteria.allSubsystemsSelected && criteria.allPluginsSelected;
    }

    const lineRank = LEVEL_RANK.get(entry.level ?? "info") ?? 1;
    if (entry.level !== "crash" && lineRank < minimumRank) {
        return false;
    }

    const sourceLabel = entry.sourceLabel ?? "";
    if (sourceLabel.startsWith("PLUGIN:")) {
        const pluginId = sourceLabel.slice(7);
        if (!criteria.selectedPlugins.has(pluginId)) {
            return false;
        }
    } else if (sourceLabel.length > 0 && !criteria.selectedSubsystems.has(sourceLabel)) {
        return false;
    }

    if (
        criteria.normalizedQuery.length > 0 &&
        !entry.text.toLowerCase().includes(criteria.normalizedQuery)
    ) {
        return false;
    }
    return true;
}

/**
 * Renders an interactive row of toggleable source filter pills.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} container Target container node.
 * @param {readonly string[]} items Ordered item identifiers.
 * @param {Set<string>} selectedSet Active selection set.
 * @param {(item: string) => void} onToggle Toggle callback.
 */
export function renderTogglePillRow(documentObject, container, items, selectedSet, onToggle) {
    const fragment = documentObject.createDocumentFragment();
    for (const item of items) {
        const active = selectedSet.has(item);
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = active ? "log-filter-pill log-filter-pill-active" : "log-filter-pill";
        button.setAttribute("aria-pressed", String(active));
        button.setAttribute("data-filter-token", item);
        button.textContent = item;
        button.addEventListener("click", () => onToggle(item));
        fragment.appendChild(button);
    }
    container.replaceChildren(fragment);
}

/**
 * Toggles membership of `value` inside `targetSet`.
 * @param {Set<string>} targetSet Mutable selection set.
 * @param {string} value Token to toggle.
 */
export function toggleSetEntry(targetSet, value) {
    if (targetSet.has(value)) {
        targetSet.delete(value);
    } else {
        targetSet.add(value);
    }
}

/**
 * Binds filter input, select, bulk-pill, and console auto-follow / virtual scroll listeners.
 * @param {Array<() => void>} disposers Disposer collection.
 * @param {Document} documentObject DOM factory.
 * @param {LogViewerElements} elements Mounted log viewer elements.
 * @param {LogViewerState} viewerState Mutable viewer filter and scroll state.
 * @param {() => void} render Re-render callback.
 * @param {() => void} notifyStateChanged State mutation callback.
 */
function bindViewerFilterListeners(
    disposers,
    documentObject,
    elements,
    viewerState,
    render,
    notifyStateChanged
) {
    registerDomListener(disposers, elements.levelSelect, "change", () => {
        viewerState.minimumLevel = elements.levelSelect.value || "debug";
        render();
        notifyStateChanged();
    });
    registerDomListener(disposers, elements.searchInput, "input", () => {
        viewerState.searchText = elements.searchInput.value ?? "";
        render();
        notifyStateChanged();
    });
    registerDomListener(disposers, elements.subsystemsAllButton, "click", () => {
        viewerState.selectedSubsystems = new Set(CORE_SUBSYSTEMS);
        render();
        notifyStateChanged();
    });
    registerDomListener(disposers, elements.subsystemsNoneButton, "click", () => {
        viewerState.selectedSubsystems.clear();
        render();
        notifyStateChanged();
    });
    registerDomListener(disposers, elements.pluginsAllButton, "click", () => {
        viewerState.hasCustomPluginSelection = false;
        viewerState.selectedPlugins = new Set(viewerState.knownPluginIds);
        render();
        notifyStateChanged();
    });
    registerDomListener(disposers, elements.pluginsNoneButton, "click", () => {
        viewerState.hasCustomPluginSelection = true;
        viewerState.selectedPlugins.clear();
        render();
        notifyStateChanged();
    });
    registerDomListener(disposers, elements.consoleBody, "scroll", () => {
        const previousAutoFollow = viewerState.autoFollow;
        const totalHeight =
            viewerState.filteredLines.length > VIRTUAL_WINDOW_THRESHOLD
                ? viewerState.filteredLines.length * LOG_ROW_STRIDE_PX
                : elements.consoleBody.scrollHeight;
        const viewportHeight = resolveConsoleViewportHeight(elements.consoleBody);
        const distanceFromEnd = totalHeight - elements.consoleBody.scrollTop - viewportHeight;
        viewerState.autoFollow = distanceFromEnd <= SCROLL_END_PROXIMITY_PX;
        if (viewerState.autoFollow !== previousAutoFollow) {
            notifyStateChanged();
        }
        if (viewerState.filteredLines.length > VIRTUAL_WINDOW_THRESHOLD) {
            renderVirtualizedConsoleWindow(documentObject, elements, viewerState, false);
        }
    });
}

/**
 * Binds toolbar action buttons for refresh, clipboard copy, scroll-to-bottom, and log clear.
 * @param {Array<() => void>} disposers Disposer collection.
 * @param {LogViewerElements} elements Mounted log viewer elements.
 * @param {LogViewerState} viewerState Mutable viewer state.
 * @param {{ documentObject: Document, getSnapshot: () => LogSnapshot | null, globalObject: StratomiconGlobalObject, onClearLogs: () => Promise<void> | void, onRefresh: () => void, shell: ShellPluginApi }} options Toolbar dependencies.
 * @param {() => void} notifyStateChanged State mutation callback.
 */
function bindViewerToolbarListeners(disposers, elements, viewerState, options, notifyStateChanged) {
    registerDomListener(disposers, elements.refreshButton, "click", () => {
        options.onRefresh();
    });
    registerDomListener(disposers, elements.copyFilteredButton, "click", () => {
        const text = collectFilteredLines(viewerState, options.getSnapshot())
            .map((entry) => entry.text)
            .join("\n");
        void copyTextToClipboard(
            options.globalObject,
            options.shell,
            viewerState,
            text,
            "Copied filtered diagnostic logs to clipboard."
        );
    });
    registerDomListener(disposers, elements.copyAllButton, "click", () => {
        const text = (options.getSnapshot()?.lines ?? [])
            .map((entry) => entry.text)
            .join("\n");
        void copyTextToClipboard(
            options.globalObject,
            options.shell,
            viewerState,
            text,
            "Copied complete diagnostic logs to clipboard."
        );
    });
    registerDomListener(disposers, elements.scrollBottomButton, "click", () => {
        const wasAutoFollow = viewerState.autoFollow;
        viewerState.autoFollow = true;
        if (!wasAutoFollow) {
            notifyStateChanged();
        }
        if (viewerState.filteredLines.length > VIRTUAL_WINDOW_THRESHOLD) {
            const totalHeight = viewerState.filteredLines.length * LOG_ROW_STRIDE_PX;
            const viewportHeight = resolveConsoleViewportHeight(elements.consoleBody);
            elements.consoleBody.scrollTop = Math.max(0, totalHeight - viewportHeight);
            renderVirtualizedConsoleWindow(options.documentObject, elements, viewerState, true);
        } else {
            elements.consoleBody.scrollTop = elements.consoleBody.scrollHeight;
        }
    });
    registerDomListener(disposers, elements.clearButton, "click", () => {
        void options.onClearLogs();
    });
}

/**
 * Builds the scrollable live diagnostic console container.
 * @param {Document} documentObject DOM factory.
 * @returns {{ consoleBody: HTMLDivElement, consolePanel: HTMLDivElement }}
 */
function buildConsolePanel(documentObject) {
    const consolePanel = documentObject.createElement("div");
    consolePanel.className = "log-console-panel";

    const consoleBody = documentObject.createElement("div");
    consoleBody.className = "log-console-body";
    consoleBody.id = "log-viewer-console";
    consoleBody.setAttribute("role", "log");
    consoleBody.setAttribute("aria-live", "polite");
    consolePanel.appendChild(consoleBody);

    return { consoleBody, consolePanel };
}

/**
 * Builds the narrow left filter column containing minimum severity select and search input.
 * @param {Document} documentObject DOM factory.
 * @returns {{ leftColumn: HTMLDivElement, levelSelect: HTMLSelectElement, searchInput: HTMLInputElement }}
 */
function buildFilterControlsColumn(documentObject) {
    const leftColumn = documentObject.createElement("div");
    leftColumn.className = "log-filter-column log-filter-column-narrow";

    const levelLabel = documentObject.createElement("label");
    levelLabel.className = "log-filter-label";
    levelLabel.setAttribute("for", "log-viewer-level-select");
    levelLabel.textContent = "Minimum level";

    const levelSelect = documentObject.createElement("select");
    levelSelect.className = "select-input";
    levelSelect.id = "log-viewer-level-select";
    levelSelect.setAttribute("aria-label", "Minimum level");
    for (const [value, text] of VIEWER_LEVEL_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = value;
        option.textContent = text;
        levelSelect.appendChild(option);
    }

    const searchLabel = documentObject.createElement("label");
    searchLabel.className = "log-filter-label";
    searchLabel.setAttribute("for", "log-viewer-search-input");
    searchLabel.textContent = "Filter text";

    const searchInput = documentObject.createElement("input");
    searchInput.className = "text-input";
    searchInput.id = "log-viewer-search-input";
    searchInput.type = "search";
    searchInput.placeholder = "Filter event, message, or key=value";
    searchInput.setAttribute("aria-label", "Filter log text");

    leftColumn.append(levelLabel, levelSelect, searchLabel, searchInput);
    return { leftColumn, levelSelect, searchInput };
}

/**
 * Computes a deterministic signature for filter pill state so redundant DOM rebuilds are skipped.
 * @param {LogViewerState} viewerState Active viewer filter state.
 * @param {Array<string>} sortedPlugins Sorted known plugin identifiers.
 * @returns {string}
 */
function buildFilterPillsSignature(viewerState, sortedPlugins) {
    const subsystems = [...viewerState.selectedSubsystems].sort().join(",");
    const plugins = [...viewerState.selectedPlugins].sort().join(",");
    return `${subsystems}|${sortedPlugins.join(",")}|${plugins}`;
}

/**
 * Builds the metadata summary strip and two-column filter grid.
 * @param {Document} documentObject DOM factory.
 * @returns {{ controlPanel: HTMLDivElement, levelSelect: HTMLSelectElement, metadataSummary: HTMLSpanElement, pluginSection: { allButton: HTMLButtonElement, noneButton: HTMLButtonElement, pillsContainer: HTMLDivElement, section: HTMLDivElement }, searchInput: HTMLInputElement, statsCounter: HTMLSpanElement, subsystemSection: { allButton: HTMLButtonElement, noneButton: HTMLButtonElement, pillsContainer: HTMLDivElement, section: HTMLDivElement } }}
 */
function buildLogControlPanel(documentObject) {
    const controlPanel = documentObject.createElement("div");
    controlPanel.className = "log-control-panel";

    const metadataParts = buildMetadataStrip(documentObject);
    const filterGrid = documentObject.createElement("div");
    filterGrid.className = "log-filter-grid";

    const leftColumnParts = buildFilterControlsColumn(documentObject);
    const rightColumn = documentObject.createElement("div");
    rightColumn.className = "log-filter-column log-filter-column-wide";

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
    rightColumn.append(subsystemSection.section, pluginSection.section);
    filterGrid.append(leftColumnParts.leftColumn, rightColumn);
    controlPanel.append(metadataParts.metadataStrip, filterGrid);

    return {
        controlPanel,
        levelSelect: leftColumnParts.levelSelect,
        metadataSummary: metadataParts.metadataSummary,
        pluginSection,
        searchInput: leftColumnParts.searchInput,
        statsCounter: metadataParts.statsCounter,
        subsystemSection,
    };
}

/**
 * Builds the log viewer toolbar button group.
 * @param {Document} documentObject DOM factory.
 * @param {ShellPluginApi} shell Host shell API.
 * @returns {{ actions: HTMLDivElement, clearButton: HTMLButtonElement, copyAllButton: HTMLButtonElement, copyFilteredButton: HTMLButtonElement, refreshButton: HTMLButtonElement, scrollBottomButton: HTMLButtonElement }}
 */
function buildLogViewerActions(documentObject, shell) {
    const actions = documentObject.createElement("div");
    actions.className = "log-viewer-actions";

    const refreshButton = createToolbarButton(documentObject, shell, {
        className: "btn btn-subtle btn-xs",
        icon: "refresh",
        id: "log-viewer-refresh-button",
        label: "Refresh",
    });
    const copyFilteredButton = createToolbarButton(documentObject, shell, {
        className: "btn btn-subtle btn-xs",
        id: "log-viewer-copy-filtered-button",
        label: "Copy filtered",
    });
    const copyAllButton = createToolbarButton(documentObject, shell, {
        className: "btn btn-subtle btn-xs",
        id: "log-viewer-copy-all-button",
        label: "Copy all",
    });
    const scrollBottomButton = createToolbarButton(documentObject, shell, {
        className: "btn btn-subtle btn-xs",
        id: "log-viewer-scroll-bottom-button",
        label: "Scroll to bottom",
    });
    const clearButton = createToolbarButton(documentObject, shell, {
        className: "btn btn-danger btn-xs",
        id: "log-viewer-clear-button",
        label: "Clear log",
    });
    actions.append(
        refreshButton,
        copyFilteredButton,
        copyAllButton,
        scrollBottomButton,
        clearButton
    );

    return {
        actions,
        clearButton,
        copyAllButton,
        copyFilteredButton,
        refreshButton,
        scrollBottomButton,
    };
}

/**
 * Builds the log viewer title heading and toolbar action buttons.
 * @param {Document} documentObject DOM factory.
 * @param {ShellPluginApi} shell Host shell API.
 * @returns {{ clearButton: HTMLButtonElement, copyAllButton: HTMLButtonElement, copyFilteredButton: HTMLButtonElement, header: HTMLElement, refreshButton: HTMLButtonElement, scrollBottomButton: HTMLButtonElement }}
 */
function buildLogViewerHeader(documentObject, shell) {
    const header = documentObject.createElement("header");
    header.className = "log-viewer-header";

    const titleGroup = documentObject.createElement("div");
    titleGroup.className = "log-viewer-title-group";
    const heading = documentObject.createElement("h1");
    heading.className = "log-viewer-heading";
    heading.textContent = "Diagnostic logs";
    titleGroup.appendChild(heading);

    const actionParts = buildLogViewerActions(documentObject, shell);
    header.append(titleGroup, actionParts.actions);

    return {
        clearButton: actionParts.clearButton,
        copyAllButton: actionParts.copyAllButton,
        copyFilteredButton: actionParts.copyFilteredButton,
        header,
        refreshButton: actionParts.refreshButton,
        scrollBottomButton: actionParts.scrollBottomButton,
    };
}

/**
 * Builds the log viewer metadata and entry-counter strip.
 * @param {Document} documentObject DOM factory.
 * @returns {{ metadataStrip: HTMLDivElement, metadataSummary: HTMLSpanElement, statsCounter: HTMLSpanElement }}
 */
function buildMetadataStrip(documentObject) {
    const metadataStrip = documentObject.createElement("div");
    metadataStrip.className = "log-metadata-strip";
    metadataStrip.id = "log-viewer-metadata";

    const metadataSummary = documentObject.createElement("span");
    metadataSummary.className = "log-metadata-summary";
    metadataSummary.id = "log-viewer-metadata-summary";
    metadataSummary.textContent = "Diagnostic logging";

    const statsCounter = documentObject.createElement("span");
    statsCounter.className = "log-metadata-stats";
    statsCounter.id = "log-viewer-stats";
    statsCounter.textContent = "Entries: 0 · Warnings: 0 · Errors: 0";
    metadataStrip.append(metadataSummary, statsCounter);

    return { metadataStrip, metadataSummary, statsCounter };
}

/**
 * Returns true when every currently known plugin ID is included in the active plugin filter set.
 * @param {LogViewerState} viewerState Active viewer filter state.
 * @returns {boolean}
 */
function areAllKnownPluginsSelected(viewerState) {
    if (!viewerState.hasCustomPluginSelection) {
        return true;
    }
    if (viewerState.knownPluginIds.size === 0) {
        return false;
    }
    for (const pluginId of viewerState.knownPluginIds) {
        if (!viewerState.selectedPlugins.has(pluginId)) {
            return false;
        }
    }
    return true;
}

/**
 * Filters snapshot log lines against the active viewer severity, source, and search criteria.
 * @param {LogViewerState} viewerState Active viewer filter state.
 * @param {{ lines?: Array<LogLineEntry> } | null | undefined} snapshot Latest diagnostic log snapshot.
 * @returns {Array<LogLineEntry>}
 */
function collectFilteredLines(viewerState, snapshot) {
    const allLines = snapshot?.lines ?? [];
    const minimumRank = LEVEL_RANK.get(viewerState.minimumLevel) ?? 0;
    const normalizedQuery = viewerState.searchText.trim().toLowerCase();
    const allSubsystemsSelected = viewerState.selectedSubsystems.size === CORE_SUBSYSTEMS.length;
    const allPluginsSelected = areAllKnownPluginsSelected(viewerState);
    const results = [];

    for (const entry of allLines) {
        if (
            matchesLogLine(entry, {
                allPluginsSelected,
                allSubsystemsSelected,
                minRank: minimumRank,
                normalizedQuery,
                selectedPlugins: viewerState.selectedPlugins,
                selectedSubsystems: viewerState.selectedSubsystems,
            })
        ) {
            results.push(entry);
        }
    }
    return results;
}

/**
 * Copies diagnostic log text to the system clipboard and updates shell status when still mounted.
 * @param {StratomiconGlobalObject} globalObject Host window/global scope.
 * @param {ShellPluginApi} shell Host shell API.
 * @param {LogViewerState} viewerState Active viewer lifecycle state.
 * @param {string} text Formatted log text to copy.
 * @param {string} successMessage Status message shown after copying.
 */
async function copyTextToClipboard(globalObject, shell, viewerState, text, successMessage) {
    if (!viewerState.viewportMounted) {
        return;
    }
    if (typeof text !== "string" || text.length === 0) {
        shell.setStatus("No diagnostic log entries to copy.", "info");
        return;
    }
    if (typeof shell?.copyText === "function") {
        let copied = false;
        try {
            copied = Boolean(await shell.copyText(text));
        } catch {
            copied = false;
        }
        if (!viewerState.viewportMounted) {
            return;
        }
        shell.setStatus(
            copied ? successMessage : "Could not copy diagnostic logs to clipboard.",
            copied ? "success" : "warn"
        );
        return;
    }
    const clipboard = globalObject?.navigator?.clipboard;
    if (!clipboard || typeof clipboard.writeText !== "function") {
        shell.setStatus("Could not copy diagnostic logs to clipboard.", "warn");
        return;
    }
    try {
        await clipboard.writeText(text);
        if (viewerState.viewportMounted) {
            shell.setStatus(successMessage, "success");
        }
    } catch (error) {
        if (viewerState.viewportMounted) {
            shell.setStatus(formatLogError(error), "error");
        }
    }
}

/**
 * Invokes and clears all listener disposers recorded during mount.
 * @param {Array<() => void>} disposers Recorded disposer callbacks.
 */
function disposeListenerList(disposers) {
    for (const disposeListener of disposers) {
        disposeListener();
    }
    disposers.length = 0;
}

/**
 * Registers a DOM event listener and records its removal callback in `disposers`.
 * @param {Array<() => void>} disposers Disposer collection.
 * @param {EventTarget | null | undefined} target Target element.
 * @param {string} eventName DOM event name.
 * @param {(event: Event) => void} handler Event callback.
 */
function registerDomListener(disposers, target, eventName, handler) {
    if (target && typeof target.addEventListener === "function") {
        target.addEventListener(eventName, handler);
        disposers.push(() => target.removeEventListener(eventName, handler));
    }
}

/**
 * Renders filtered log rows into the console container using fixed-height row virtualization
 * above `VIRTUAL_WINDOW_THRESHOLD` rows while preserving auto-follow scroll.
 * @param {Document} documentObject DOM factory.
 * @param {LogViewerElements} elements Mounted viewer elements.
 * @param {LogViewerState} viewerState Viewer scroll and virtualization state.
 * @param {{ lines?: Array<LogLineEntry> } | null | undefined} snapshot Latest log snapshot.
 * @param {Array<LogLineEntry>} filteredLines Filtered log line entries.
 */
function renderConsoleLines(documentObject, elements, viewerState, snapshot, filteredLines) {
    viewerState.filteredLines = filteredLines;
    const totalLines = snapshot?.lines?.length ?? 0;
    if (filteredLines.length === 0) {
        viewerState.lastVirtualRange = null;
        const empty = documentObject.createElement("div");
        empty.className = "log-console-empty";
        empty.textContent =
            totalLines === 0
                ? "No diagnostic log entries recorded yet."
                : "No log lines match the active level, source, or search filters.";
        elements.consoleBody.replaceChildren(empty);
        return;
    }

    if (filteredLines.length > VIRTUAL_WINDOW_THRESHOLD) {
        if (viewerState.autoFollow) {
            const totalHeight = filteredLines.length * LOG_ROW_STRIDE_PX;
            const viewportHeight = resolveConsoleViewportHeight(elements.consoleBody);
            elements.consoleBody.scrollTop = Math.max(0, totalHeight - viewportHeight);
        }
        renderVirtualizedConsoleWindow(documentObject, elements, viewerState, true);
        return;
    }

    viewerState.lastVirtualRange = null;
    const fragment = documentObject.createDocumentFragment();
    for (const entry of filteredLines) {
        const row = documentObject.createElement("div");
        row.className = classifyRowClassName(entry);
        row.textContent = entry.text;
        fragment.appendChild(row);
    }
    elements.consoleBody.replaceChildren(fragment);

    if (viewerState.autoFollow) {
        elements.consoleBody.scrollTop = elements.consoleBody.scrollHeight;
    }
}

/**
 * Re-renders subsystem and plugin source filter pill rows only when known sources or selections change.
 * @param {Document} documentObject DOM factory.
 * @param {LogViewerElements} elements Mounted viewer elements.
 * @param {LogViewerState} viewerState Viewer source filter state.
 * @param {() => void} render Re-render callback.
 * @param {() => void} notifyStateChanged State mutation callback.
 */
function renderFilterPills(documentObject, elements, viewerState, render, notifyStateChanged) {
    const sortedPlugins = [...viewerState.knownPluginIds].sort((left, right) =>
        left.localeCompare(right)
    );
    const pillsSignature = buildFilterPillsSignature(viewerState, sortedPlugins);
    if (pillsSignature === viewerState.lastPillsSignature) {
        return;
    }
    viewerState.lastPillsSignature = pillsSignature;

    renderTogglePillRow(
        documentObject,
        elements.subsystemPills,
        CORE_SUBSYSTEMS,
        viewerState.selectedSubsystems,
        (subsystem) => {
            toggleSetEntry(viewerState.selectedSubsystems, subsystem);
            render();
            notifyStateChanged();
        }
    );

    if (sortedPlugins.length === 0) {
        const note = documentObject.createElement("span");
        note.className = "muted-note log-empty-plugin-note";
        note.textContent = "No plugins loaded.";
        elements.pluginPills.replaceChildren(note);
        return;
    }
    renderTogglePillRow(
        documentObject,
        elements.pluginPills,
        sortedPlugins,
        viewerState.selectedPlugins,
        (targetPluginId) => {
            viewerState.hasCustomPluginSelection = true;
            toggleSetEntry(viewerState.selectedPlugins, targetPluginId);
            render();
            notifyStateChanged();
        }
    );
}

/**
 * Renders only the visible slice + overscan of `viewerState.filteredLines` bounded by spacer elements.
 * @param {Document} documentObject DOM factory.
 * @param {LogViewerElements} elements Mounted viewer elements.
 * @param {LogViewerState} viewerState Viewer virtualization state.
 * @param {boolean} forceRender True when line contents changed even if slice bounds match.
 */
function renderVirtualizedConsoleWindow(documentObject, elements, viewerState, forceRender) {
    const lines = viewerState.filteredLines;
    const totalCount = lines.length;
    const viewportHeight = resolveConsoleViewportHeight(elements.consoleBody);
    const scrollTop = Math.max(0, Number(elements.consoleBody.scrollTop) || 0);
    const firstVisible = Math.floor(scrollTop / LOG_ROW_STRIDE_PX);
    const visibleCount = Math.max(1, Math.ceil(viewportHeight / LOG_ROW_STRIDE_PX));
    const startIndex = Math.max(0, firstVisible - VIRTUAL_OVERSCAN_ROWS);
    const endIndex = Math.min(totalCount, firstVisible + visibleCount + VIRTUAL_OVERSCAN_ROWS);

    const previous = viewerState.lastVirtualRange;
    if (
        !forceRender &&
        previous !== null &&
        previous.startIndex === startIndex &&
        previous.endIndex === endIndex &&
        previous.totalCount === totalCount
    ) {
        return;
    }
    viewerState.lastVirtualRange = { endIndex, startIndex, totalCount };

    const fragment = documentObject.createDocumentFragment();
    if (startIndex > 0) {
        const topSpacer = documentObject.createElement("div");
        topSpacer.className = "log-console-spacer";
        topSpacer.setAttribute("aria-hidden", "true");
        topSpacer.style.height = `${startIndex * LOG_ROW_STRIDE_PX}px`;
        fragment.appendChild(topSpacer);
    }
    for (let index = startIndex; index < endIndex; index += 1) {
        const entry = lines[index];
        const row = documentObject.createElement("div");
        row.className = classifyRowClassName(entry);
        row.textContent = entry.text;
        fragment.appendChild(row);
    }
    if (endIndex < totalCount) {
        const bottomSpacer = documentObject.createElement("div");
        bottomSpacer.className = "log-console-spacer";
        bottomSpacer.setAttribute("aria-hidden", "true");
        bottomSpacer.style.height = `${(totalCount - endIndex) * LOG_ROW_STRIDE_PX}px`;
        fragment.appendChild(bottomSpacer);
    }
    elements.consoleBody.replaceChildren(fragment);
}

/**
 * Resolves a positive console viewport height for virtualization math, defaulting cleanly in headless mocks.
 * @param {HTMLElement} consoleBody Scrollable console container.
 * @returns {number}
 */
function resolveConsoleViewportHeight(consoleBody) {
    const measured = Number(consoleBody?.clientHeight);
    return Number.isFinite(measured) && measured > 0 ? measured : DEFAULT_VIRTUAL_VIEWPORT_PX;
}

/**
 * Validates and normalizes persisted `app-log` filter state, returning `null` on invalid data.
 * @param {{ data: unknown, version: number } | null | undefined} saved Persisted state envelope entry.
 * @returns {{ autoFollow: boolean, minimumLevel: string, searchText: string, selectedPlugins: Array<string> | null, selectedSubsystems: Array<string> } | null}
 */
function validateLogViewerFilterState(saved) {
    if (
        !saved ||
        saved.version !== LOG_VIEWER_STATE_VERSION ||
        typeof saved.data !== "object" ||
        saved.data === null ||
        Array.isArray(saved.data)
    ) {
        return null;
    }
    const raw = /** @type {Record<string, unknown>} */ (saved.data);
    if (typeof raw.minimumLevel !== "string" || !LEVEL_RANK.has(raw.minimumLevel)) {
        return null;
    }
    if (raw.autoFollow !== undefined && typeof raw.autoFollow !== "boolean") {
        return null;
    }
    if (raw.searchText !== undefined && typeof raw.searchText !== "string") {
        return null;
    }
    if (!Array.isArray(raw.selectedSubsystems)) {
        return null;
    }
    const allowedSubsystems = new Set(CORE_SUBSYSTEMS);
    /** @type {Array<string>} */
    const selectedSubsystems = [];
    for (const token of raw.selectedSubsystems) {
        if (typeof token !== "string") {
            return null;
        }
        if (allowedSubsystems.has(token)) {
            selectedSubsystems.push(token);
        }
    }
    /** @type {Array<string> | null} */
    let selectedPlugins = null;
    if (raw.selectedPlugins !== null && raw.selectedPlugins !== undefined) {
        if (!Array.isArray(raw.selectedPlugins)) {
            return null;
        }
        selectedPlugins = [];
        for (const pluginToken of raw.selectedPlugins) {
            if (typeof pluginToken !== "string" || pluginToken.length === 0) {
                return null;
            }
            if (selectedPlugins.length < MAX_LOG_FILTER_PLUGINS) {
                selectedPlugins.push(pluginToken);
            }
        }
    }
    return {
        autoFollow: raw.autoFollow !== false,
        minimumLevel: raw.minimumLevel,
        searchText:
            typeof raw.searchText === "string"
                ? raw.searchText.slice(0, MAX_LOG_FILTER_SEARCH_LENGTH)
                : "",
        selectedPlugins,
        selectedSubsystems,
    };
}
