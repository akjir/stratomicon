// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-window Right-drawer Document Version History view and snapshot diff/restore dialog
 * backed by `listDocumentHistory`, `getHistorySnapshot`, and `restoreDocumentVersion`.
 */

import { cloneNomFile } from "./editor_model.js";
import { buildIconButton, buildTextButton } from "./panel_dom.js";
import { computeUtf8ByteLength, formatErrorMessage } from "./workspace_helpers.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_pane_state.js").AppBasePaneRuntimeExtended} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

const MAX_DIFF_LINES = 600;
const MAX_HISTORY_LIST_ENTRIES = 100;

/**
 * Builds the Right-drawer `History` pane DOM inside `container`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Mount container.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {string} [idPrefix] Optional window-scoped element ID prefix.
 * @returns {{ countNode: HTMLElement, listNode: HTMLElement, refreshButton: HTMLButtonElement, statusNode: HTMLElement }}
 */
export function buildHistoryDrawerDom(documentObject, container, createIcon, idPrefix = "") {
    container.classList.add("right-view-pane", "history-view-pane");

    const headerRow = documentObject.createElement("div");
    headerRow.className = "right-view-header";

    const heading = documentObject.createElement("h2");
    heading.className = "section-heading";
    heading.textContent = "Version history";
    headerRow.appendChild(heading);

    const headerEnd = documentObject.createElement("div");
    headerEnd.className = "history-header-actions";

    const countNode = documentObject.createElement("span");
    countNode.className = "count-pill";
    countNode.id = `${idPrefix}history-count`;
    countNode.textContent = "0";
    headerEnd.appendChild(countNode);

    const refreshButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-xs",
        icon: "refresh",
        id: `${idPrefix}history-refresh-button`,
        label: "Refresh version history",
    });
    headerEnd.appendChild(refreshButton);
    headerRow.appendChild(headerEnd);

    const statusNode = documentObject.createElement("p");
    statusNode.className = "muted-note history-status-note";
    statusNode.id = `${idPrefix}history-status-note`;
    statusNode.hidden = true;

    const scrollWrap = documentObject.createElement("div");
    scrollWrap.className = "right-view-scroll";
    const listNode = documentObject.createElement("div");
    listNode.className = "history-list";
    listNode.id = `${idPrefix}history-list`;
    scrollWrap.appendChild(listNode);

    container.replaceChildren(headerRow, statusNode, scrollWrap);
    return { countNode, listNode, refreshButton, statusNode };
}

/**
 * Fetches and renders version history snapshots for the active document or text file in `paneId`
 * (or all mounted panes with a mounted History drawer when `paneId` is omitted).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | null} [paneId] Optional target window ID.
 * @returns {Promise<void>}
 */
export async function refreshHistoryDrawer(runtime, controllers, paneId = null) {
    const targetPanes =
        paneId === null || paneId === undefined
            ? runtime.getVisiblePanes()
            : typeof paneId === "string" && paneId.length > 0 && runtime.windows.has(paneId)
              ? [runtime.windows.get(paneId)]
              : [];
    await Promise.all(
        targetPanes.map((pane) =>
            pane?.drawers.history
                ? refreshHistoryForPane(runtime, controllers, pane)
                : Promise.resolve()
        )
    );
}

/**
 * Computes a bounded line diff between `beforeText` and `afterText` for snapshot inspection.
 * @param {string} beforeText Snapshot content.
 * @param {string} afterText Current document content.
 * @returns {Array<{ kind: "added" | "context" | "removed", text: string }>}
 */
export function computeLineDiff(beforeText, afterText) {
    const leftLines = String(beforeText ?? "").split("\n").slice(0, MAX_DIFF_LINES);
    const rightLines = String(afterText ?? "").split("\n").slice(0, MAX_DIFF_LINES);
    const leftLen = leftLines.length;
    const rightLen = rightLines.length;

    let prefix = 0;
    while (prefix < leftLen && prefix < rightLen && leftLines[prefix] === rightLines[prefix]) {
        prefix += 1;
    }
    let leftEnd = leftLen;
    let rightEnd = rightLen;
    while (
        leftEnd > prefix &&
        rightEnd > prefix &&
        leftLines[leftEnd - 1] === rightLines[rightEnd - 1]
    ) {
        leftEnd -= 1;
        rightEnd -= 1;
    }

    /** @type {Array<{ kind: "added" | "context" | "removed", text: string }>} */
    const result = [];
    for (let index = 0; index < prefix; index += 1) {
        result.push({ kind: "context", text: leftLines[index] });
    }
    for (let index = prefix; index < leftEnd; index += 1) {
        result.push({ kind: "removed", text: leftLines[index] });
    }
    for (let index = prefix; index < rightEnd; index += 1) {
        result.push({ kind: "added", text: rightLines[index] });
    }
    for (let index = leftEnd; index < leftLen; index += 1) {
        result.push({ kind: "context", text: leftLines[index] });
    }
    return result;
}

/**
 * Fetches and renders version history snapshots inside one window's Right `History` drawer.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @returns {Promise<void>}
 */
async function refreshHistoryForPane(runtime, controllers, pane) {
    const historyElements = pane.drawers.history;
    if (!historyElements) {
        return;
    }
    const { documentObject, state, transport } = runtime;
    const target = resolveHistoryTarget(pane);
    if (target === null) {
        historyElements.countNode.textContent = "0";
        historyElements.statusNode.hidden = true;
        renderEmptyHistoryMessage(
            documentObject,
            historyElements.listNode,
            "Open a document to inspect version history."
        );
        return;
    }
    if (typeof transport.listDocumentHistory !== "function") {
        historyElements.countNode.textContent = "0";
        historyElements.statusNode.hidden = true;
        renderEmptyHistoryMessage(
            documentObject,
            historyElements.listNode,
            "Version history is unavailable in this environment."
        );
        return;
    }

    const requestSeq = (pane.historyRequestSeq ?? 0) + 1;
    pane.historyRequestSeq = requestSeq;
    const expectedGeneration = state.vaultGeneration;

    try {
        const result = await transport.listDocumentHistory({
            entityId: target.entityId,
            limit: MAX_HISTORY_LIST_ENTRIES,
            relativePath: target.entityId === null ? target.relativePath : null,
        });
        if (
            runtime.disposed ||
            state.vaultGeneration !== expectedGeneration ||
            !runtime.windows.has(pane.paneId) ||
            pane.historyRequestSeq !== requestSeq ||
            !pane.drawers.history
        ) {
            return;
        }
        renderHistoryList(runtime, controllers, pane, result);
    } catch (error) {
        if (
            runtime.disposed ||
            state.vaultGeneration !== expectedGeneration ||
            pane.historyRequestSeq !== requestSeq ||
            !pane.drawers.history
        ) {
            return;
        }
        historyElements.countNode.textContent = "0";
        historyElements.statusNode.hidden = false;
        historyElements.statusNode.textContent = formatErrorMessage(error);
        renderEmptyHistoryMessage(
            documentObject,
            historyElements.listNode,
            "Could not load version history."
        );
    }
}

/**
 * Renders the snapshot list inside `pane.drawers.history`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {DocumentHistoryList} historyList Backend history listing DTO.
 */
function renderHistoryList(runtime, controllers, pane, historyList) {
    const historyElements = pane.drawers.history;
    if (!historyElements) {
        return;
    }
    const { documentObject } = runtime;
    const entries = Array.isArray(historyList?.entries) ? historyList.entries : [];
    historyElements.countNode.textContent = String(historyList?.totalCount ?? entries.length);

    if (historyList && historyList.enabled === false) {
        historyElements.statusNode.hidden = false;
        historyElements.statusNode.textContent =
            "Version history capture is disabled in Editor settings.";
    } else if (historyList?.truncated) {
        historyElements.statusNode.hidden = false;
        historyElements.statusNode.textContent = `Showing latest ${entries.length} of ${historyList.totalCount} snapshots.`;
    } else {
        historyElements.statusNode.hidden = true;
    }

    if (entries.length === 0) {
        renderEmptyHistoryMessage(
            documentObject,
            historyElements.listNode,
            "No saved snapshots for this file yet."
        );
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    for (const entry of entries) {
        const item = documentObject.createElement("button");
        item.type = "button";
        item.className = "history-entry-item";
        item.dataset.entryId = entry.entryId;

        const topRow = documentObject.createElement("div");
        topRow.className = "history-entry-top";

        const timeLabel = documentObject.createElement("span");
        timeLabel.className = "history-entry-time";
        timeLabel.textContent = formatSnapshotTimestamp(entry.capturedAt);
        topRow.appendChild(timeLabel);

        const originBadge = documentObject.createElement("span");
        originBadge.className = "badge history-origin-badge";
        originBadge.textContent = formatOriginLabel(entry.origin);
        topRow.appendChild(originBadge);
        item.appendChild(topRow);

        const metaRow = documentObject.createElement("div");
        metaRow.className = "history-entry-meta muted-note";
        const shortRev = String(entry.previousRevision ?? "").slice(0, 8);
        const sizeLabel = formatBytesCompact(entry.byteSize);
        metaRow.textContent = `${formatOperationLabel(entry.operation)} · ${sizeLabel}${shortRev ? ` · ${shortRev}` : ""}`;
        item.appendChild(metaRow);

        item.addEventListener("click", () => {
            void openHistorySnapshotDialog(runtime, controllers, pane, entry);
        });
        fragment.appendChild(item);
    }
    historyElements.listNode.replaceChildren(fragment);
}

/**
 * Loads `entry` snapshot content and opens a modal diff/preview + OCC restore dialog via `shell.showDialog`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {HistoryEntryMeta} entry Selected history entry metadata.
 * @returns {Promise<void>}
 */
async function openHistorySnapshotDialog(runtime, controllers, pane, entry) {
    const { documentObject, shell, state, transport } = runtime;
    if (typeof transport.getHistorySnapshot !== "function") {
        controllers.save.setNotice("History snapshot preview is unavailable.", "error");
        return;
    }
    const expectedGeneration = state.vaultGeneration;
    let snapshot;
    try {
        snapshot = await transport.getHistorySnapshot(entry.entryId);
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === expectedGeneration) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
        return;
    }
    if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
        return;
    }

    const snapshotText = typeof snapshot.content === "string" ? snapshot.content : "";
    const currentText = readCurrentLiveText(pane);
    let viewMode = "diff";

    const body = documentObject.createElement("div");
    body.className = "history-preview-dialog";

    const metaBar = documentObject.createElement("div");
    metaBar.className = "history-preview-meta";

    const summary = documentObject.createElement("p");
    summary.className = "muted-note";
    summary.textContent = `Captured ${formatSnapshotTimestamp(entry.capturedAt)} · ${formatOperationLabel(entry.operation)} (${formatOriginLabel(entry.origin)}) · ${formatBytesCompact(entry.byteSize || computeUtf8ByteLength(snapshotText))}`;
    metaBar.appendChild(summary);

    const modeGroup = documentObject.createElement("div");
    modeGroup.className = "inline-group";
    const diffBtn = buildTextButton(documentObject, "Diff vs current", "btn btn-subtle btn-xs");
    const sourceBtn = buildTextButton(documentObject, "Snapshot source", "btn btn-subtle btn-xs");
    diffBtn.setAttribute("aria-pressed", "true");
    sourceBtn.setAttribute("aria-pressed", "false");
    modeGroup.append(diffBtn, sourceBtn);
    metaBar.appendChild(modeGroup);
    body.appendChild(metaBar);

    const previewBox = documentObject.createElement("div");
    previewBox.className = "history-preview-code";
    body.appendChild(previewBox);

    const renderPreview = () => {
        diffBtn.setAttribute("aria-pressed", String(viewMode === "diff"));
        sourceBtn.setAttribute("aria-pressed", String(viewMode === "source"));
        if (!snapshot.isUtf8) {
            const binaryNote = documentObject.createElement("p");
            binaryNote.className = "muted-note";
            binaryNote.textContent = "Binary snapshot preview is unavailable. Restore will write the stored bytes.";
            previewBox.replaceChildren(binaryNote);
            return;
        }
        if (viewMode === "source") {
            const pre = documentObject.createElement("pre");
            pre.className = "history-source-pre";
            pre.textContent = snapshotText;
            previewBox.replaceChildren(pre);
            return;
        }
        const diffLines = computeLineDiff(snapshotText, currentText);
        const frag = documentObject.createDocumentFragment();
        for (const line of diffLines) {
            const row = documentObject.createElement("div");
            row.className = `history-diff-line history-diff-${line.kind}`;
            const prefix = line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " ";
            row.textContent = `${prefix} ${line.text}`;
            frag.appendChild(row);
        }
        previewBox.replaceChildren(frag);
    };

    diffBtn.addEventListener("click", () => {
        viewMode = "diff";
        renderPreview();
    });
    sourceBtn.addEventListener("click", () => {
        viewMode = "source";
        renderPreview();
    });
    renderPreview();

    const footer = documentObject.createElement("div");
    footer.className = "history-preview-footer inline-group";
    const restoreButton = buildTextButton(
        documentObject,
        "Restore this version",
        "btn btn-primary btn-sm"
    );
    const closeButton = buildTextButton(documentObject, "Close", "btn btn-subtle btn-sm");
    footer.append(restoreButton, closeButton);
    body.appendChild(footer);

    const dialogHandle =
        typeof shell.showDialog === "function"
            ? shell.showDialog({
                  body: (dialogBody) => {
                      dialogBody.appendChild(body);
                  },
                  title: "Version snapshot",
                  width: "lg",
              })
            : null;

    closeButton.addEventListener("click", () => {
        dialogHandle?.close();
    });
    restoreButton.addEventListener("click", async () => {
        if (typeof transport.restoreDocumentVersion !== "function") {
            controllers.save.setNotice("Restoring versions is unavailable.", "error");
            return;
        }
        if (!(await controllers.save.ensureActiveChangesSaved(pane.paneId))) {
            return;
        }
        const beforeFile = pane.activeDetail?.file ? cloneNomFile(pane.activeDetail.file) : null;
        const expectedRevision = resolveCurrentRevision(pane);
        restoreButton.disabled = true;
        try {
            const restored = await transport.restoreDocumentVersion({
                entryId: entry.entryId,
                expectedRevision,
            });
            if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
                return;
            }
            dialogHandle?.close();
            await controllers.navigation.loadActiveViewFromBackend(pane.paneId, false);
            if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
                return;
            }
            if (beforeFile !== null && pane.activeDetail?.file) {
                controllers.undo?.recordMutation?.({
                    afterFile: cloneNomFile(pane.activeDetail.file),
                    beforeFile,
                    entityId: pane.activeDetail.file.entity.id,
                    label: "version restore",
                });
            }
            await refreshHistoryDrawer(runtime, controllers, pane.paneId);
            controllers.save.setNotice(
                `Restored ${restored.relativePath} from ${formatSnapshotTimestamp(entry.capturedAt)}.`,
                "success"
            );
        } catch (error) {
            restoreButton.disabled = false;
            if (!runtime.disposed && state.vaultGeneration === expectedGeneration) {
                controllers.save.setNotice(formatErrorMessage(error), "error");
            }
        }
    });
}

/**
 * Formats byte size into a compact human-readable string.
 * @param {number} bytes Byte count.
 * @returns {string}
 */
function formatBytesCompact(bytes) {
    const safeBytes = Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
    if (safeBytes >= 1024 * 1024) {
        return `${(safeBytes / (1024 * 1024)).toFixed(1)} MiB`;
    }
    if (safeBytes >= 1024) {
        return `${(safeBytes / 1024).toFixed(1)} KiB`;
    }
    return `${safeBytes} B`;
}

/**
 * Formats a history operation identifier into concise Sentence-case text.
 * @param {string} operation Operation identifier.
 * @returns {string}
 */
function formatOperationLabel(operation) {
    const cleaned = String(operation ?? "edit").replace(/_/g, " ").trim();
    if (cleaned.length === 0) {
        return "Edit";
    }
    return cleaned[0].toUpperCase() + cleaned.slice(1);
}

/**
 * Formats a history origin token into a concise badge label.
 * @param {string} origin History origin token.
 * @returns {string}
 */
function formatOriginLabel(origin) {
    switch (origin) {
        case "mcp":
            return "MCP";
        case "sync":
            return "Sync";
        case "restore":
            return "Restore";
        case "plugin":
            return "Plugin";
        case "external_reconciliation":
            return "External";
        default:
            return "User";
    }
}

/**
 * Formats an ISO-8601 UTC timestamp for display in the history drawer.
 * @param {string} rawTimestamp ISO-8601 UTC timestamp.
 * @returns {string}
 */
function formatSnapshotTimestamp(rawTimestamp) {
    const text = String(rawTimestamp ?? "").trim();
    if (text.length === 0) {
        return "Unknown time";
    }
    return text.replace("T", " ").replace(/\.\d+Z$/, "Z");
}

/**
 * Reads the live text content currently open in `pane` for diff comparison.
 * @param {AppBasePaneRuntime} pane Active window runtime.
 * @returns {string}
 */
function readCurrentLiveText(pane) {
    if (pane.activeDetail !== null) {
        return pane.activeDetail.rawNom ?? "";
    }
    if (pane.activeInvalidNom !== null) {
        return pane.activeInvalidNom.rawNom ?? "";
    }
    if (pane.activeVaultFile?.kind === "raw_text") {
        return pane.rawTextEditor?.getContent?.() ?? pane.activeVaultFile.content ?? "";
    }
    return "";
}

/**
 * Renders a concise empty-state note inside the history list container.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} listNode Target list container.
 * @param {string} message Empty-state text.
 */
function renderEmptyHistoryMessage(documentObject, listNode, message) {
    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent = message;
    listNode.replaceChildren(note);
}

/**
 * Resolves the current OCC revision string for the resource active in `pane`, or `null`.
 * @param {AppBasePaneRuntime} pane Active window runtime.
 * @returns {string | null}
 */
function resolveCurrentRevision(pane) {
    if (pane.activeDetail?.revision) {
        return pane.activeDetail.revision;
    }
    if (pane.activeInvalidNom?.revision) {
        return pane.activeInvalidNom.revision;
    }
    if (pane.activeVaultFile?.kind === "raw_text" && pane.activeVaultFile.revision) {
        return pane.activeVaultFile.revision;
    }
    return null;
}

/**
 * Resolves the active entity ID or relative vault path tracked by `pane` for history queries.
 * @param {AppBasePaneRuntime} pane Active window runtime.
 * @returns {{ entityId: string | null, relativePath: string } | null}
 */
function resolveHistoryTarget(pane) {
    if (pane.activeDetail !== null) {
        return {
            entityId: pane.activeDetail.file.entity.id,
            relativePath: pane.activeDetail.relativePath,
        };
    }
    if (pane.activeInvalidNom !== null) {
        return {
            entityId: null,
            relativePath: pane.activeInvalidNom.relativePath,
        };
    }
    if (pane.activeVaultFile !== null) {
        return {
            entityId: null,
            relativePath: pane.activeVaultFile.relativePath,
        };
    }
    return null;
}
