// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure safe-DOM layout builders for the core `app-log` Diagnostic logs viewport.
 */

const VIEWER_LEVEL_OPTIONS = Object.freeze([
    ["debug", "Debug"],
    ["info", "Info"],
    ["warn", "Warn"],
    ["error", "Error"],
    ["crash", "Crash"],
]);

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
