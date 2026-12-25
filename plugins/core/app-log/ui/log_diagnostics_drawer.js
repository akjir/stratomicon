// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Right Diagnostics drawer displaying logger runtime buffer/rate-limit telemetry,
 * SQLite index health with rebuild action, and CoreBridge lock latency/contention metrics.
 */

import { formatByteSize } from "./log_filter_model.js";

const MAX_DISPLAYED_LOCK_OPERATIONS = 8;

/**
 * @typedef {{
 *   indexBody: HTMLDivElement,
 *   indexRebuildButton: HTMLButtonElement,
 *   indexRefreshButton: HTMLButtonElement,
 *   lockBody: HTMLDivElement,
 *   lockRefreshButton: HTMLButtonElement,
 *   lockResetButton: HTMLButtonElement,
 *   revealFolderButton: HTMLButtonElement,
 *   root: HTMLDivElement,
 *   runtimeBody: HTMLDivElement,
 * }} LogDiagnosticsDrawerElements
 */

/**
 * Builds the safe-DOM Right Diagnostics drawer container for `app-log`.
 * @param {Document} documentObject DOM factory.
 * @returns {LogDiagnosticsDrawerElements}
 */
export function buildLogDiagnosticsDrawerDom(documentObject) {
    const root = documentObject.createElement("div");
    root.className = "log-diagnostics-drawer";
    root.id = "log-diagnostics-drawer";

    const runtimeCard = buildDiagnosticSection(documentObject, {
        title: "Logger runtime",
    });
    const revealFolderButton = documentObject.createElement("button");
    revealFolderButton.className = "btn btn-subtle btn-xs";
    revealFolderButton.id = "log-diag-reveal-folder-button";
    revealFolderButton.type = "button";
    revealFolderButton.textContent = "Open folder";
    revealFolderButton.hidden = true;
    runtimeCard.actions.appendChild(revealFolderButton);

    const indexCard = buildDiagnosticSection(documentObject, {
        title: "SQLite index health",
    });
    const indexRefreshButton = documentObject.createElement("button");
    indexRefreshButton.className = "btn btn-subtle btn-xs";
    indexRefreshButton.id = "log-diag-index-refresh-button";
    indexRefreshButton.type = "button";
    indexRefreshButton.textContent = "Refresh";

    const indexRebuildButton = documentObject.createElement("button");
    indexRebuildButton.className = "btn btn-subtle btn-xs";
    indexRebuildButton.id = "log-diag-index-rebuild-button";
    indexRebuildButton.type = "button";
    indexRebuildButton.textContent = "Rebuild index";
    indexCard.actions.append(indexRefreshButton, indexRebuildButton);

    const lockCard = buildDiagnosticSection(documentObject, {
        title: "Core lock telemetry",
    });
    const lockRefreshButton = documentObject.createElement("button");
    lockRefreshButton.className = "btn btn-subtle btn-xs";
    lockRefreshButton.id = "log-diag-lock-refresh-button";
    lockRefreshButton.type = "button";
    lockRefreshButton.textContent = "Refresh";

    const lockResetButton = documentObject.createElement("button");
    lockResetButton.className = "btn btn-subtle btn-xs";
    lockResetButton.id = "log-diag-lock-reset-button";
    lockResetButton.type = "button";
    lockResetButton.textContent = "Reset";
    lockCard.actions.append(lockRefreshButton, lockResetButton);

    root.append(runtimeCard.section, indexCard.section, lockCard.section);
    return {
        indexBody: indexCard.body,
        indexRebuildButton,
        indexRefreshButton,
        lockBody: lockCard.body,
        lockRefreshButton,
        lockResetButton,
        revealFolderButton,
        root,
        runtimeBody: runtimeCard.body,
    };
}

/**
 * Renders logger runtime stats, SQLite index health, and lock telemetry into the Diagnostics drawer.
 * @param {Document} documentObject DOM factory.
 * @param {LogDiagnosticsDrawerElements} elements Mounted drawer elements.
 * @param {{ indexHealth: IndexHealthSnapshot | null, lockTelemetry: LockTelemetrySnapshot | null, retainedFileCount: number, revealSupported: boolean, snapshot: LogSnapshot | null }} data Latest diagnostic data.
 */
export function renderLogDiagnosticsDrawer(documentObject, elements, data) {
    elements.revealFolderButton.hidden = !data.revealSupported;
    renderLoggerRuntimeSection(
        documentObject,
        elements.runtimeBody,
        data.snapshot,
        data.retainedFileCount
    );
    renderIndexHealthSection(documentObject, elements.indexBody, data.indexHealth);
    renderLockTelemetrySection(documentObject, elements.lockBody, data.lockTelemetry);
}

/**
 * Builds one labeled diagnostic card with a header action slot and content body.
 * @param {Document} documentObject DOM factory.
 * @param {{ title: string }} descriptor Card metadata.
 * @returns {{ actions: HTMLDivElement, body: HTMLDivElement, section: HTMLElement }}
 */
function buildDiagnosticSection(documentObject, descriptor) {
    const section = documentObject.createElement("section");
    section.className = "log-diag-card";

    const header = documentObject.createElement("div");
    header.className = "log-diag-card-header";

    const title = documentObject.createElement("h2");
    title.className = "log-diag-card-title";
    title.textContent = descriptor.title;

    const actions = documentObject.createElement("div");
    actions.className = "log-diag-card-actions";
    header.append(title, actions);

    const body = documentObject.createElement("div");
    body.className = "log-diag-card-body";

    section.append(header, body);
    return { actions, body, section };
}

/**
 * Creates one two-column key/value metric row inside a diagnostics card.
 * @param {Document} documentObject DOM factory.
 * @param {string} label Metric label.
 * @param {string} value Metric value.
 * @param {string} [toneClass] Optional semantic value tone CSS class.
 * @returns {HTMLDivElement}
 */
function createMetricRow(documentObject, label, value, toneClass = "") {
    const row = documentObject.createElement("div");
    row.className = "log-diag-kv-row";

    const keyNode = documentObject.createElement("span");
    keyNode.className = "log-diag-kv-key";
    keyNode.textContent = label;

    const valueNode = documentObject.createElement("span");
    valueNode.className = toneClass ? `log-diag-kv-val ${toneClass}` : "log-diag-kv-val";
    valueNode.textContent = value;

    row.append(keyNode, valueNode);
    return row;
}

/**
 * Formats a latency duration in milliseconds concisely.
 * @param {number | null | undefined} valueMs Latency in milliseconds.
 * @returns {string}
 */
function formatLatencyMs(valueMs) {
    const num = Number(valueMs);
    if (!Number.isFinite(num) || num <= 0) {
        return "0.0 ms";
    }
    if (num < 10) {
        return `${num.toFixed(2)} ms`;
    }
    return `${num.toFixed(1)} ms`;
}

/**
 * Populates the SQLite index health diagnostic section.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} container Section body.
 * @param {IndexHealthSnapshot | null} indexHealth Latest index health snapshot.
 */
function renderIndexHealthSection(documentObject, container, indexHealth) {
    if (!indexHealth) {
        const note = documentObject.createElement("p");
        note.className = "muted-note log-diag-empty";
        note.textContent = "Index health is unavailable when no vault is open.";
        container.replaceChildren(note);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    const statusTone =
        indexHealth.status === "current"
            ? "log-diag-tone-ok"
            : indexHealth.status === "degraded"
              ? "log-diag-tone-error"
              : "log-diag-tone-warn";
    fragment.append(
        createMetricRow(documentObject, "Status", String(indexHealth.status), statusTone),
        createMetricRow(documentObject, "Revision", String(indexHealth.revision ?? 0)),
        createMetricRow(
            documentObject,
            "Dirty paths",
            String(Array.isArray(indexHealth.dirtyPaths) ? indexHealth.dirtyPaths.length : 0)
        ),
        createMetricRow(
            documentObject,
            "Recovery required",
            indexHealth.recoveryRequired ? "Yes" : "No",
            indexHealth.recoveryRequired ? "log-diag-tone-warn" : ""
        )
    );
    if (indexHealth.lastError) {
        const errorNote = documentObject.createElement("p");
        errorNote.className = "log-diag-inline-error";
        errorNote.textContent = indexHealth.lastError;
        fragment.appendChild(errorNote);
    }
    container.replaceChildren(fragment);
}

/**
 * Populates the CoreBridge lock latency and contention section.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} container Section body.
 * @param {LockTelemetrySnapshot | null} telemetry Latest lock telemetry snapshot.
 */
function renderLockTelemetrySection(documentObject, container, telemetry) {
    if (!telemetry) {
        const note = documentObject.createElement("p");
        note.className = "muted-note log-diag-empty";
        note.textContent = "Lock telemetry has not been loaded yet.";
        container.replaceChildren(note);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    const overall = telemetry.overall;
    const parallelReads = telemetry.parallelReads;
    const writerLockedReads = telemetry.writerLockedReads;
    const writes = telemetry.writes;

    fragment.append(
        createMetricRow(documentObject, "Total ops", String(overall?.count ?? 0)),
        createMetricRow(
            documentObject,
            "Parallel reads",
            String(parallelReads?.count ?? telemetry.reads?.count ?? 0)
        ),
        createMetricRow(
            documentObject,
            "Writer-locked reads",
            String(writerLockedReads?.count ?? 0)
        ),
        createMetricRow(documentObject, "Writes", String(writes?.count ?? 0)),
        createMetricRow(
            documentObject,
            "Wait p50 / p95 / p99",
            `${formatLatencyMs(overall?.p50WaitMs)} / ${formatLatencyMs(overall?.p95WaitMs)} / ${formatLatencyMs(overall?.p99WaitMs)}`
        ),
        createMetricRow(
            documentObject,
            "Hold p50 / p95 / p99",
            `${formatLatencyMs(overall?.p50HoldMs)} / ${formatLatencyMs(overall?.p95HoldMs)} / ${formatLatencyMs(overall?.p99HoldMs)}`
        ),
        createMetricRow(
            documentObject,
            "Waits >5ms / >20ms",
            `${overall?.waitOver5msCount ?? 0} / ${overall?.waitOver20msCount ?? 0}`,
            (overall?.waitOver20msCount ?? 0) > 0 ? "log-diag-tone-warn" : ""
        )
    );

    const operations = Array.isArray(telemetry.operations)
        ? [...telemetry.operations]
              .sort((left, right) => (right.p95WaitMs + right.p95HoldMs) - (left.p95WaitMs + left.p95HoldMs))
              .slice(0, MAX_DISPLAYED_LOCK_OPERATIONS)
        : [];
    if (operations.length > 0) {
        const listHeading = documentObject.createElement("div");
        listHeading.className = "log-diag-subhead";
        listHeading.textContent = "Slowest operations (p95 wait / hold)";
        fragment.appendChild(listHeading);

        const list = documentObject.createElement("div");
        list.className = "log-diag-ops-list";
        for (const operation of operations) {
            const row = documentObject.createElement("div");
            row.className = "log-diag-op-row";

            const name = documentObject.createElement("span");
            name.className = "log-diag-op-name";
            name.textContent = `${operation.operation} (${operation.accessKind})`;

            const stats = documentObject.createElement("span");
            stats.className = "log-diag-op-stats";
            stats.textContent = `${operation.count}x · ${formatLatencyMs(operation.p95WaitMs)} / ${formatLatencyMs(operation.p95HoldMs)}`;

            row.append(name, stats);
            list.appendChild(row);
        }
        fragment.appendChild(list);
    }

    container.replaceChildren(fragment);
}

/**
 * Populates the Logger runtime buffer and rate-limit statistics section.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} container Section body.
 * @param {LogSnapshot | null} snapshot Latest diagnostic log snapshot.
 * @param {number} retainedFileCount Number of retained log files on disk.
 */
function renderLoggerRuntimeSection(documentObject, container, snapshot, retainedFileCount) {
    if (!snapshot) {
        const note = documentObject.createElement("p");
        note.className = "muted-note log-diag-empty";
        note.textContent = "No active diagnostic log buffer loaded.";
        container.replaceChildren(note);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    const maxBytes = snapshot.maxFileBytes ?? 0;
    const maxLines = snapshot.maxLines ?? 0;
    const droppedCount = snapshot.droppedRateLimitedCount ?? 0;
    const bufferLabel =
        maxBytes > 0
            ? `${formatByteSize(snapshot.bufferBytes ?? 0)} / ${formatByteSize(maxBytes)}`
            : formatByteSize(snapshot.bufferBytes ?? 0);
    const linesLabel =
        maxLines > 0
            ? `${snapshot.totalEntries} / ${maxLines}`
            : String(snapshot.totalEntries ?? 0);

    fragment.append(
        createMetricRow(documentObject, "Active file", snapshot.activeFileName || "Live buffer"),
        createMetricRow(documentObject, "Retained files", String(retainedFileCount)),
        createMetricRow(documentObject, "Buffer size", bufferLabel),
        createMetricRow(documentObject, "Buffered entries", linesLabel),
        createMetricRow(documentObject, "Pruned entries", String(snapshot.prunedCount ?? 0)),
        createMetricRow(
            documentObject,
            "Rate-limited drops",
            String(droppedCount),
            droppedCount > 0 ? "log-diag-tone-warn" : ""
        )
    );

    const rateLimitedEntries = Object.entries(snapshot.rateLimitedPlugins ?? {});
    if (rateLimitedEntries.length > 0) {
        const subhead = documentObject.createElement("div");
        subhead.className = "log-diag-subhead";
        subhead.textContent = "Throttled plugins";
        fragment.appendChild(subhead);

        for (const [pluginId, drops] of rateLimitedEntries) {
            fragment.appendChild(
                createMetricRow(documentObject, pluginId, `${drops} dropped`, "log-diag-tone-warn")
            );
        }
    }
    container.replaceChildren(fragment);
}
