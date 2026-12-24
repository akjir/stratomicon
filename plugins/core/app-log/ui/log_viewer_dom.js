// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure safe-DOM layout builders for the core `app-log` single-window Diagnostic logs console
 * (central live console surface, Left Filter drawer, and Bottom Event detail drawer).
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
 *   metadataSummary: HTMLSpanElement,
 *   refreshButton: HTMLButtonElement,
 *   root: HTMLElement,
 *   scrollBottomButton: HTMLButtonElement,
 *   statsCounter: HTMLSpanElement,
 * }} LogViewerSurfaceElements
 */

/**
 * @typedef {{
 *   levelSelect: HTMLSelectElement,
 *   pluginPills: HTMLDivElement,
 *   pluginsAllButton: HTMLButtonElement,
 *   pluginsNoneButton: HTMLButtonElement,
 *   root: HTMLDivElement,
 *   searchInput: HTMLInputElement,
 *   subsystemPills: HTMLDivElement,
 *   subsystemsAllButton: HTMLButtonElement,
 *   subsystemsNoneButton: HTMLButtonElement,
 * }} LogFilterDrawerElements
 */

/**
 * @typedef {{
 *   copyButton: HTMLButtonElement,
 *   metaLabel: HTMLSpanElement,
 *   pre: HTMLPreElement,
 *   root: HTMLDivElement,
 * }} LogDetailDrawerElements
 */

/**
 * Builds the safe-DOM diagnostic log console mounted in the window central surface.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<ShellPluginApi>} shell Host shell API.
 * @returns {LogViewerSurfaceElements}
 */
export function buildLogViewerSurfaceDom(documentObject, shell) {
    const root = documentObject.createElement("section");
    root.className = "log-viewer-view";
    root.id = "app-log-viewer";
    root.setAttribute("aria-label", "Diagnostic logs");

    const headerParts = buildLogViewerHeader(documentObject, shell);
    const metadataParts = buildMetadataStrip(documentObject);
    const consoleParts = buildConsolePanel(documentObject);

    root.append(headerParts.header, metadataParts.metadataStrip, consoleParts.consolePanel);

    return {
        clearButton: headerParts.clearButton,
        consoleBody: consoleParts.consoleBody,
        copyAllButton: headerParts.copyAllButton,
        copyFilteredButton: headerParts.copyFilteredButton,
        metadataSummary: metadataParts.metadataSummary,
        refreshButton: headerParts.refreshButton,
        root,
        scrollBottomButton: headerParts.scrollBottomButton,
        statsCounter: metadataParts.statsCounter,
    };
}

/**
 * Builds the Left Filter drawer DOM containing severity select, search input, and source pills.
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

    root.append(
        levelLabel,
        levelSelect,
        searchLabel,
        searchInput,
        subsystemSection.section,
        pluginSection.section
    );

    return {
        levelSelect,
        pluginPills: pluginSection.pillsContainer,
        pluginsAllButton: pluginSection.allButton,
        pluginsNoneButton: pluginSection.noneButton,
        root,
        searchInput,
        subsystemPills: subsystemSection.pillsContainer,
        subsystemsAllButton: subsystemSection.allButton,
        subsystemsNoneButton: subsystemSection.noneButton,
    };
}

/**
 * Builds the Bottom Event detail drawer DOM displaying the full text of the selected log entry.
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

    const copyButton = documentObject.createElement("button");
    copyButton.type = "button";
    copyButton.className = "btn btn-subtle btn-xs";
    copyButton.textContent = "Copy line";
    copyButton.disabled = true;

    bar.append(metaLabel, copyButton);

    const pre = documentObject.createElement("pre");
    pre.className = "log-detail-pre";
    pre.textContent = "No event selected.";

    root.append(bar, pre);
    return { copyButton, metaLabel, pre, root };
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
 * @param {Readonly<ShellPluginApi>} shell Host shell API.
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

function buildMetadataStrip(documentObject) {
    const metadataStrip = documentObject.createElement("div");
    metadataStrip.className = "log-metadata-strip log-metadata-card";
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
