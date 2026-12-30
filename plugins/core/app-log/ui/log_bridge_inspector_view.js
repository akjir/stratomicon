// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Plugin Bridge Inspector view mounted inside the core `app-log` single window,
 * displaying per-plugin sandbox resource/rate/state/registration telemetry and a filterable
 * live `plugin-bridge/1` RPC and capability denial stream.
 */

const BYTES_PER_KIB = 1024;
const EVENT_FILTER_MODES = Object.freeze([
    ["all", "All"],
    ["errors", "Errors"],
    ["denials", "Denials"],
]);

/**
 * @typedef {{
 *   clearButton: HTMLButtonElement,
 *   eventList: HTMLDivElement,
 *   filterButtons: Map<"all" | "denials" | "errors", HTMLButtonElement>,
 *   pluginFilterSelect: HTMLSelectElement,
 *   pluginList: HTMLDivElement,
 *   refreshButton: HTMLButtonElement,
 *   root: HTMLDivElement,
 *   summaryStats: HTMLSpanElement,
 * }} LogBridgeInspectorElements
 */

/**
 * Builds the safe-DOM central Bridge Inspector view container for `app-log`.
 * @param {Document} documentObject DOM factory.
 * @returns {LogBridgeInspectorElements}
 */
export function buildBridgeInspectorViewDom(documentObject) {
    const root = documentObject.createElement("div");
    root.className = "log-bridge-inspector";
    root.id = "log-bridge-inspector";
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", "Plugin bridge inspector");
    root.hidden = true;

    const toolbar = documentObject.createElement("div");
    toolbar.className = "log-bridge-toolbar";

    const controlsGroup = documentObject.createElement("div");
    controlsGroup.className = "log-bridge-controls";

    const pluginFilterSelect = documentObject.createElement("select");
    pluginFilterSelect.className = "select-input log-bridge-plugin-select";
    pluginFilterSelect.id = "log-bridge-plugin-filter";
    pluginFilterSelect.setAttribute("aria-label", "Filter bridge events by plugin");
    const allOption = documentObject.createElement("option");
    allOption.value = "";
    allOption.textContent = "All plugins";
    pluginFilterSelect.appendChild(allOption);

    const filterGroup = documentObject.createElement("div");
    filterGroup.className = "log-bridge-filter-group";
    filterGroup.setAttribute("role", "group");
    filterGroup.setAttribute("aria-label", "Bridge event filter");

    /** @type {Map<"all" | "denials" | "errors", HTMLButtonElement>} */
    const filterButtons = new Map();
    for (const [mode, label] of EVENT_FILTER_MODES) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.id = `log-bridge-filter-${mode}`;
        button.className =
            mode === "all"
                ? "btn btn-xs log-bridge-filter-btn log-bridge-filter-btn-active"
                : "btn btn-xs log-bridge-filter-btn";
        button.setAttribute("data-bridge-filter", mode);
        button.setAttribute("aria-pressed", String(mode === "all"));
        button.textContent = label;
        filterButtons.set(/** @type {"all" | "denials" | "errors"} */ (mode), button);
        filterGroup.appendChild(button);
    }

    controlsGroup.append(pluginFilterSelect, filterGroup);

    const actionsGroup = documentObject.createElement("div");
    actionsGroup.className = "log-bridge-actions";

    const summaryStats = documentObject.createElement("span");
    summaryStats.className = "log-bridge-summary-stats";
    summaryStats.id = "log-bridge-summary-stats";
    summaryStats.textContent = "Sandboxes: 0 · RPCs: 0 · Denials: 0";

    const refreshButton = documentObject.createElement("button");
    refreshButton.type = "button";
    refreshButton.id = "log-bridge-refresh-button";
    refreshButton.className = "btn btn-xs";
    refreshButton.textContent = "Refresh";

    const clearButton = documentObject.createElement("button");
    clearButton.type = "button";
    clearButton.id = "log-bridge-clear-button";
    clearButton.className = "btn btn-danger btn-xs";
    clearButton.textContent = "Clear";

    actionsGroup.append(summaryStats, refreshButton, clearButton);
    toolbar.append(controlsGroup, actionsGroup);

    const pluginsSection = documentObject.createElement("section");
    pluginsSection.className = "log-bridge-section";
    const pluginsHeading = documentObject.createElement("h3");
    pluginsHeading.className = "log-bridge-section-title";
    pluginsHeading.textContent = "Active plugins and resource budgets";
    const pluginList = documentObject.createElement("div");
    pluginList.className = "log-bridge-plugin-grid";
    pluginList.id = "log-bridge-plugin-list";
    pluginsSection.append(pluginsHeading, pluginList);

    const streamSection = documentObject.createElement("section");
    streamSection.className = "log-bridge-section log-bridge-stream-section";
    const streamHeading = documentObject.createElement("h3");
    streamHeading.className = "log-bridge-section-title";
    streamHeading.textContent = "Bridge RPC and denial stream";
    const eventList = documentObject.createElement("div");
    eventList.className = "log-bridge-event-list";
    eventList.id = "log-bridge-event-list";
    eventList.setAttribute("role", "log");
    streamSection.append(streamHeading, eventList);

    root.append(toolbar, pluginsSection, streamSection);
    return {
        clearButton,
        eventList,
        filterButtons,
        pluginFilterSelect,
        pluginList,
        refreshButton,
        root,
        summaryStats,
    };
}

/**
 * Filters bridge telemetry entries by plugin ID and event severity mode, returning newest entries first.
 * @param {ReadonlyArray<Readonly<BridgeDiagnosticsEntry>>} entries Raw snapshot entries.
 * @param {string} pluginFilter Selected plugin ID or `""` for all plugins.
 * @param {"all" | "denials" | "errors"} filterMode Event category filter.
 * @returns {Array<Readonly<BridgeDiagnosticsEntry>>}
 */
export function filterBridgeDiagnosticEntries(entries, pluginFilter, filterMode) {
    if (!Array.isArray(entries) || entries.length === 0) {
        return [];
    }
    /** @type {Array<Readonly<BridgeDiagnosticsEntry>>} */
    const filtered = [];
    for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (!entry) {
            continue;
        }
        if (pluginFilter.length > 0 && entry.pluginId !== pluginFilter) {
            continue;
        }
        if (filterMode === "denials") {
            const isDenial =
                entry.kind === "denial" ||
                entry.status === "denied" ||
                entry.errorCode === "permission_denied";
            if (!isDenial) {
                continue;
            }
        } else if (filterMode === "errors") {
            if (entry.status === "ok" || entry.status === "lifecycle") {
                continue;
            }
        }
        filtered.push(entry);
    }
    return filtered;
}

/**
 * Renders the latest aggregated `BridgeDiagnosticsSnapshot` into the Bridge Inspector DOM.
 * @param {Document} documentObject DOM factory.
 * @param {LogBridgeInspectorElements} elements Mounted inspector elements.
 * @param {{
 *   filterMode: "all" | "denials" | "errors",
 *   pluginFilter: string,
 *   snapshot: Readonly<BridgeDiagnosticsSnapshot> | null,
 *   unavailable?: boolean,
 * }} state Latest view state and snapshot.
 */
export function renderBridgeInspectorView(documentObject, elements, state) {
    for (const [mode, button] of elements.filterButtons.entries()) {
        const active = mode === state.filterMode;
        button.setAttribute("aria-pressed", String(active));
        button.className = active
            ? "btn btn-xs log-bridge-filter-btn log-bridge-filter-btn-active"
            : "btn btn-xs log-bridge-filter-btn";
    }

    const snapshot = state.snapshot;
    if (!snapshot) {
        elements.summaryStats.textContent = state.unavailable
            ? "Bridge diagnostics unavailable"
            : "Sandboxes: 0 · RPCs: 0 · Denials: 0";
        const emptyPlugins = documentObject.createElement("p");
        emptyPlugins.className = "muted-note log-bridge-empty";
        emptyPlugins.textContent = state.unavailable
            ? "Plugin bridge diagnostics require the host shell bridge collector."
            : "Click Refresh to inspect active plugin sandboxes and RPC traffic.";
        elements.pluginList.replaceChildren(emptyPlugins);

        const emptyEvents = documentObject.createElement("p");
        emptyEvents.className = "muted-note log-bridge-empty";
        emptyEvents.textContent = "No plugin-bridge/1 RPC or denial events recorded.";
        elements.eventList.replaceChildren(emptyEvents);
        return;
    }

    const totals = snapshot.totals;
    const totalBlobs = (totals.moduleBlobUrls ?? 0) + (totals.thumbnailBlobUrls ?? 0);
    elements.summaryStats.textContent =
        `Sandboxes: ${totals.activeFrames ?? 0} · RPCs: ${totals.totalCalls ?? 0} (${totals.reqPerSec ?? 0}/s) · ` +
        `Denials: ${totals.denialCount ?? 0} · Blobs: ${totalBlobs}`;

    syncPluginFilterSelect(documentObject, elements.pluginFilterSelect, snapshot, state.pluginFilter);

    const visiblePlugins =
        state.pluginFilter.length > 0
            ? snapshot.plugins.filter((entry) => entry.pluginId === state.pluginFilter)
            : snapshot.plugins;
    renderPluginCards(documentObject, elements.pluginList, visiblePlugins);

    const filteredEntries = filterBridgeDiagnosticEntries(
        snapshot.entries,
        state.pluginFilter,
        state.filterMode
    );
    renderEventStream(documentObject, elements.eventList, filteredEntries);
}

function createPluginMetricRow(documentObject, label, value, toneClass = "") {
    const row = documentObject.createElement("div");
    row.className = "log-bridge-metric-row";

    const keyNode = documentObject.createElement("span");
    keyNode.className = "log-bridge-metric-key";
    keyNode.textContent = label;

    const valueNode = documentObject.createElement("span");
    valueNode.className = toneClass
        ? `log-bridge-metric-val ${toneClass}`
        : "log-bridge-metric-val";
    valueNode.textContent = value;

    row.append(keyNode, valueNode);
    return row;
}

function formatEventTime(timestampMs) {
    if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
        return "--:--:--";
    }
    const date = new Date(timestampMs);
    const hours = String(date.getUTCHours()).padStart(2, "0");
    const minutes = String(date.getUTCMinutes()).padStart(2, "0");
    const seconds = String(date.getUTCSeconds()).padStart(2, "0");
    const millis = String(date.getUTCMilliseconds()).padStart(3, "0");
    return `${hours}:${minutes}:${seconds}.${millis}`;
}

function formatKiB(bytes) {
    const safeBytes = typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    const kib = safeBytes / BYTES_PER_KIB;
    if (kib === 0) {
        return "0 KiB";
    }
    return kib < 10 ? `${kib.toFixed(1)} KiB` : `${Math.round(kib)} KiB`;
}

function renderEventStream(documentObject, container, entries) {
    if (entries.length === 0) {
        const note = documentObject.createElement("p");
        note.className = "muted-note log-bridge-empty";
        note.textContent = "No bridge RPC or denial events match the active filter.";
        container.replaceChildren(note);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    for (const entry of entries) {
        const row = documentObject.createElement("div");
        row.className = `log-bridge-event-row log-bridge-status-${entry.status}`;
        row.setAttribute("data-plugin-id", entry.pluginId);
        row.setAttribute("data-method", entry.method);
        row.setAttribute("data-status", entry.status);

        const timeNode = documentObject.createElement("span");
        timeNode.className = "log-bridge-event-time";
        timeNode.textContent = formatEventTime(entry.timestampMs);

        const pluginNode = documentObject.createElement("span");
        pluginNode.className = "log-bridge-event-plugin";
        pluginNode.textContent = entry.pluginId;

        const methodNode = documentObject.createElement("span");
        methodNode.className = "log-bridge-event-method";
        methodNode.textContent = entry.method;

        const statusNode = documentObject.createElement("span");
        statusNode.className = `log-bridge-status-pill log-bridge-status-pill-${entry.status}`;
        statusNode.textContent = entry.status;

        const detailText =
            entry.reason && entry.errorCode && entry.reason !== entry.errorCode
                ? `${entry.errorCode} (${entry.reason})`
                : (entry.reason ?? entry.errorCode ?? "");
        const reasonNode = documentObject.createElement("span");
        reasonNode.className = "log-bridge-event-reason";
        reasonNode.textContent = detailText;

        const metricsNode = documentObject.createElement("span");
        metricsNode.className = "log-bridge-event-metrics";
        metricsNode.textContent =
            entry.kind === "rpc"
                ? `${entry.durationMs} ms · ${entry.payloadBytes} B`
                : entry.surface;

        row.append(timeNode, pluginNode, methodNode, statusNode, reasonNode, metricsNode);
        fragment.appendChild(row);
    }
    container.replaceChildren(fragment);
}

function renderPluginCards(documentObject, container, plugins) {
    if (plugins.length === 0) {
        const note = documentObject.createElement("p");
        note.className = "muted-note log-bridge-empty";
        note.textContent = "No active plugin sandboxes or bridge activity recorded.";
        container.replaceChildren(note);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    for (const plugin of plugins) {
        const card = documentObject.createElement("article");
        card.className = "log-bridge-plugin-card";
        card.setAttribute("data-plugin-id", plugin.pluginId);

        const header = documentObject.createElement("div");
        header.className = "log-bridge-plugin-header";

        const titleGroup = documentObject.createElement("div");
        titleGroup.className = "log-bridge-plugin-title-group";

        const idNode = documentObject.createElement("span");
        idNode.className = "log-bridge-plugin-id";
        idNode.textContent = plugin.pluginId;
        titleGroup.appendChild(idNode);

        if (plugin.devMode) {
            const devBadge = documentObject.createElement("span");
            devBadge.className = "log-bridge-dev-badge";
            devBadge.setAttribute("data-role", "bridge-dev-badge");
            devBadge.textContent = "DEV";
            titleGroup.appendChild(devBadge);
        }

        const framesBadge = documentObject.createElement("span");
        framesBadge.className = "log-bridge-frames-badge";
        framesBadge.textContent =
            plugin.activeFrames === 1 ? "1 iframe" : `${plugin.activeFrames} iframes`;

        header.append(titleGroup, framesBadge);

        const metrics = documentObject.createElement("div");
        metrics.className = "log-bridge-plugin-metrics";
        const totalBlobs = (plugin.moduleBlobUrls ?? 0) + (plugin.thumbnailBlobUrls ?? 0);
        const stateQuota = plugin.stateQuotaBytes > 0 ? plugin.stateQuotaBytes : 65_536;
        const stateTone = plugin.stateBytes >= stateQuota * 0.85 ? "log-diag-tone-warn" : "";
        const rateTone = plugin.rateLimitHits > 0 ? "log-diag-tone-warn" : "";
        const denialTone = plugin.denialCount > 0 ? "log-diag-tone-error" : "";

        metrics.append(
            createPluginMetricRow(
                documentObject,
                "RPC rate",
                `${plugin.reqPerSec} / ${plugin.rateLimit}/s (peak ${plugin.peakReqPerSec}/s · ${plugin.totalCalls} calls)`,
                rateTone
            ),
            createPluginMetricRow(
                documentObject,
                "Context state",
                `${formatKiB(plugin.stateBytes)} / ${formatKiB(stateQuota)}`,
                stateTone
            ),
            createPluginMetricRow(
                documentObject,
                "Open blob handles",
                `${totalBlobs} (${plugin.moduleBlobUrls} mod · ${plugin.thumbnailBlobUrls} thumb · ${plugin.thumbnailPoolEntries} pool)`
            ),
            createPluginMetricRow(
                documentObject,
                "Registrations",
                `${plugin.commands} cmd · ${plugin.clipboardActions} clip-act · ${plugin.clipboardTargets} clip-tgt · ${plugin.dropTargets} drop`
            ),
            createPluginMetricRow(
                documentObject,
                "Denials and limits",
                `${plugin.denialCount} denials · ${plugin.rateLimitHits} rate hits · ${plugin.errorCount} errors`,
                denialTone || rateTone
            )
        );

        card.append(header, metrics);
        fragment.appendChild(card);
    }
    container.replaceChildren(fragment);
}

function syncPluginFilterSelect(documentObject, selectElement, snapshot, selectedPluginId) {
    const pluginIds = new Set();
    for (const plugin of snapshot.plugins) {
        if (plugin.pluginId) {
            pluginIds.add(plugin.pluginId);
        }
    }
    for (const entry of snapshot.entries) {
        if (entry.pluginId) {
            pluginIds.add(entry.pluginId);
        }
    }
    const sorted = [...pluginIds].sort((left, right) => left.localeCompare(right));
    const fragment = documentObject.createDocumentFragment();
    const allOption = documentObject.createElement("option");
    allOption.value = "";
    allOption.textContent = "All plugins";
    fragment.appendChild(allOption);
    for (const id of sorted) {
        const option = documentObject.createElement("option");
        option.value = id;
        option.textContent = id;
        fragment.appendChild(option);
    }
    selectElement.replaceChildren(fragment);
    selectElement.value = sorted.includes(selectedPluginId) ? selectedPluginId : "";
}
