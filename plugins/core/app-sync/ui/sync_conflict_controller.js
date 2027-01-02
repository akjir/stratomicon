// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Multi-device Sync Conflict Center controller owned by `app-sync`.
 * Fetches unresolved sync conflicts, renders resolution modals via `shell.showDialog`,
 * executes OCC-guarded `resolveSyncConflict` requests, and emits `app-sync:conflict-resolved`
 * so open document hosts reconcile cleanly without coupling to `app-sync`.
 */

import { buildSyncConflictList, formatSyncError } from "./sync_conflict_model.js";
import { renderSyncConflictDetail, renderSyncConflictOverview } from "./sync_conflict_view.js";

const SAFE_ERROR_CODE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Creates the Sync Conflict Center controller for one `app-sync` activation.
 * @param {{
 *   documentObject: Document,
 *   getVaultEpoch: () => number,
 *   isDisposed: () => boolean,
 *   log?: ShellPluginContext["log"] | null,
 *   onConflictsChanged?: (conflicts: Array<SyncConflictReport>) => void,
 *   shell: Readonly<ShellPluginApi>,
 *   transport: Readonly<ScopedPluginTransport>,
 *   ui: Readonly<StratomiconUiApi>,
 * }} options Controller dependencies.
 * @returns {{
 *   closeActiveDialog: () => void,
 *   dispose: () => void,
 *   getConflicts: () => Array<SyncConflictReport>,
 *   openConflictById: (conflictId: string, openOptions?: { fromOverview?: boolean }) => Promise<void>,
 *   openConflictOverview: () => Promise<void>,
 *   refreshConflicts: () => Promise<Array<SyncConflictReport>>,
 *   resetForVaultChange: () => void,
 *   trimMemory: () => void,
 * }}
 */
export function createSyncConflictController(options) {
    const {
        documentObject,
        getVaultEpoch,
        isDisposed,
        log = null,
        onConflictsChanged,
        shell,
        transport,
        ui,
    } = options;

    /** @type {Array<SyncConflictReport>} */
    let cachedConflicts = [];
    /** @type {{ close: () => void } | null} */
    let activeDialogHandle = null;
    /** @type {HTMLElement | null} */
    let previouslyFocusedElement = null;
    let conflictsGeneration = 0;
    let dialogGeneration = 0;
    let isReplacingDialog = false;

    const restoreSavedFocus = () => {
        if (
            previouslyFocusedElement !== null &&
            typeof previouslyFocusedElement.focus === "function"
        ) {
            const target = previouslyFocusedElement;
            previouslyFocusedElement = null;
            target.focus();
        }
    };

    const closeActiveDialog = () => {
        dialogGeneration += 1;
        if (activeDialogHandle !== null) {
            const handle = activeDialogHandle;
            activeDialogHandle = null;
            handle.close();
        }
        if (!isReplacingDialog) {
            restoreSavedFocus();
        }
    };

    const openManagedDialog = (title, mountBody) => {
        if (typeof shell.showDialog !== "function") {
            return;
        }
        if (activeDialogHandle !== null) {
            isReplacingDialog = true;
            const previous = activeDialogHandle;
            activeDialogHandle = null;
            previous.close();
            isReplacingDialog = false;
        } else {
            previouslyFocusedElement =
                /** @type {HTMLElement | null} */ (documentObject?.activeElement ?? null);
        }

        const handleDismiss = () => {
            if (isReplacingDialog) {
                return;
            }
            dialogGeneration += 1;
            activeDialogHandle = null;
            restoreSavedFocus();
        };

        /** @type {HTMLElement | null} */
        let focusTarget = null;
        activeDialogHandle = shell.showDialog({
            body(bodyHost) {
                const mounted = mountBody(bodyHost);
                focusTarget = mounted?.firstFocusable ?? null;
                return handleDismiss;
            },
            title,
            width: "lg",
        });
        if (focusTarget !== null && typeof focusTarget.focus === "function") {
            focusTarget.focus();
        }
    };

    const notifyConflictsChanged = () => {
        onConflictsChanged?.([...cachedConflicts]);
    };

    const refreshConflicts = async () => {
        conflictsGeneration += 1;
        const requestGeneration = conflictsGeneration;
        if (isDisposed() || typeof transport.listSyncConflicts !== "function") {
            cachedConflicts = [];
            notifyConflictsChanged();
            return [];
        }
        const capturedEpoch = getVaultEpoch();
        try {
            const reports = await transport.listSyncConflicts();
            if (
                isDisposed() ||
                getVaultEpoch() !== capturedEpoch ||
                requestGeneration !== conflictsGeneration
            ) {
                return [...cachedConflicts];
            }
            cachedConflicts = Array.isArray(reports) ? reports : [];
            notifyConflictsChanged();
            return [...cachedConflicts];
        } catch (error) {
            if (
                !isDisposed() &&
                getVaultEpoch() === capturedEpoch &&
                requestGeneration === conflictsGeneration
            ) {
                emitSyncLog(log, "warn", "sync.conflicts_list_failed", {
                    code: extractSafeSyncErrorCode(error),
                });
                notifyConflictsChanged();
            }
            return [...cachedConflicts];
        }
    };

    const openConflictOverview = async () => {
        dialogGeneration += 1;
        const capturedDialogGeneration = dialogGeneration;
        const capturedEpoch = getVaultEpoch();
        await refreshConflicts();
        if (
            isDisposed() ||
            getVaultEpoch() !== capturedEpoch ||
            capturedDialogGeneration !== dialogGeneration
        ) {
            return;
        }
        const items = buildSyncConflictList(cachedConflicts);
        openManagedDialog("Sync conflict resolution", (bodyHost) =>
            renderSyncConflictOverview(documentObject, ui, bodyHost, items, {
                onClose: () => closeActiveDialog(),
                onInspectItem: (item) => {
                    void openConflictById(item.conflictId, { fromOverview: true });
                },
                onRefresh: () => void openConflictOverview(),
            })
        );
    };

    const openConflictById = async (conflictId, openOptions = {}) => {
        if (
            isDisposed() ||
            typeof conflictId !== "string" ||
            conflictId.length === 0 ||
            typeof transport.getSyncConflict !== "function"
        ) {
            return;
        }
        dialogGeneration += 1;
        const capturedDialogGeneration = dialogGeneration;
        const capturedEpoch = getVaultEpoch();
        let detail = null;
        try {
            detail = await transport.getSyncConflict(conflictId);
        } catch (error) {
            if (
                !isDisposed() &&
                getVaultEpoch() === capturedEpoch &&
                capturedDialogGeneration === dialogGeneration
            ) {
                emitSyncLog(log, "warn", "sync.conflict_detail_failed", {
                    code: extractSafeSyncErrorCode(error),
                });
                shell.notify(formatSyncError(error, "Unable to load sync conflict."), "error");
            }
            return;
        }
        if (
            isDisposed() ||
            getVaultEpoch() !== capturedEpoch ||
            capturedDialogGeneration !== dialogGeneration ||
            detail === null
        ) {
            return;
        }

        let resolving = false;
        openManagedDialog(`Resolve sync conflict: ${detail.report.relativePath}`, (bodyHost) =>
            renderSyncConflictDetail(documentObject, ui, bodyHost, detail, {
                fromOverview: Boolean(openOptions.fromOverview),
                onBack: () => void openConflictOverview(),
                onClose: () => closeActiveDialog(),
                onRefreshDetail: async () => {
                    await openConflictById(conflictId, openOptions);
                },
                onResolve: async (choice) => {
                    if (
                        resolving ||
                        isDisposed() ||
                        getVaultEpoch() !== capturedEpoch ||
                        capturedDialogGeneration !== dialogGeneration
                    ) {
                        return;
                    }
                    if (typeof transport.resolveSyncConflict !== "function") {
                        throw new Error("Sync conflict resolution is unavailable.");
                    }
                    resolving = true;
                    try {
                        /** @type {ResolveSyncConflictRequest} */
                        const request = {
                            conflictId: detail.report.conflictId,
                            expectedRevision: detail.currentLocalRevision,
                            strategy: choice.strategy,
                        };
                        if (choice.mergedContent !== undefined && choice.mergedContent !== null) {
                            request.mergedContent = choice.mergedContent;
                        }
                        if (
                            choice.blockResolutions !== undefined &&
                            choice.blockResolutions !== null
                        ) {
                            request.blockResolutions = choice.blockResolutions;
                        }
                        const resolveStartedAtMs = readConflictMonotonicMs();
                        let result;
                        try {
                            result = await transport.resolveSyncConflict(request);
                        } catch (error) {
                            if (!isDisposed() && getVaultEpoch() === capturedEpoch) {
                                emitSyncLog(log, "error", "sync.conflict_resolve_failed", {
                                    code: extractSafeSyncErrorCode(error),
                                    strategy: choice.strategy,
                                });
                            }
                            throw error;
                        }
                        if (isDisposed() || getVaultEpoch() !== capturedEpoch) {
                            return;
                        }
                        emitSyncLog(log, "trace", "sync.conflict_resolve", {
                            duration_ms: Math.max(
                                0,
                                Math.round(readConflictMonotonicMs() - resolveStartedAtMs)
                            ),
                            remaining_conflict_count: result.remainingConflictCount,
                            strategy: result.strategy,
                        });
                        emitSyncLog(log, "info", "sync.conflict_resolved", {
                            remainingConflictCount: result.remainingConflictCount,
                            strategy: result.strategy,
                        });
                        conflictsGeneration += 1;
                        cachedConflicts = cachedConflicts.filter(
                            (entry) => entry.conflictId !== conflictId
                        );
                        notifyConflictsChanged();
                        shell.emit("app-sync:conflict-resolved", {
                            conflictId,
                            entityId: result.entityId ?? detail.report.entityId ?? null,
                            localPath: detail.report.localPath ?? null,
                            relativePath: result.relativePath,
                            remainingConflictCount: result.remainingConflictCount,
                            remotePath: detail.report.remotePath ?? null,
                            revision: result.revision ?? null,
                            sourcePath: detail.report.relativePath,
                            strategy: result.strategy,
                        });
                        shell.notify(`Resolved sync conflict for ${result.relativePath}.`, "success");
                        if (capturedDialogGeneration === dialogGeneration) {
                            if (openOptions.fromOverview && result.remainingConflictCount > 0) {
                                await openConflictOverview();
                            } else {
                                closeActiveDialog();
                            }
                        }
                        void refreshConflicts();
                    } finally {
                        resolving = false;
                    }
                },
            })
        );
    };

    const resetForVaultChange = () => {
        conflictsGeneration += 1;
        closeActiveDialog();
        cachedConflicts = [];
        notifyConflictsChanged();
    };

    const trimMemory = () => {
        if (activeDialogHandle === null && cachedConflicts.length > 0) {
            cachedConflicts = [];
        }
    };

    return {
        closeActiveDialog,
        dispose: closeActiveDialog,
        getConflicts: () => [...cachedConflicts],
        openConflictById,
        openConflictOverview,
        refreshConflicts,
        resetForVaultChange,
        trimMemory,
    };
}

/**
 * Emits a secret-free structured plugin log entry when the host log bridge is available.
 * @param {ShellPluginContext["log"] | null | undefined} log Optional plugin log API.
 * @param {"error" | "info" | "trace" | "warn"} level Severity level.
 * @param {string} event Structured event name.
 * @param {Record<string, boolean | number | string | null>} fields Sanitized scalar metadata.
 */
function emitSyncLog(log, level, event, fields) {
    const sink = log?.[level];
    if (typeof sink === "function") {
        void Promise.resolve(sink.call(log, event, fields)).catch(() => {});
    }
}

function readConflictMonotonicMs() {
    if (typeof globalThis.performance?.now === "function") {
        return globalThis.performance.now();
    }
    return Date.now();
}

/**
 * Extracts a sanitized machine-readable error code without leaking credentials or raw messages.
 * @param {unknown} error Caught error object.
 * @returns {string}
 */
function extractSafeSyncErrorCode(error) {
    if (error && typeof error === "object") {
        const rawCode = /** @type {{ code?: unknown }} */ (error).code;
        if (typeof rawCode === "string") {
            const trimmed = rawCode.trim();
            if (SAFE_ERROR_CODE_PATTERN.test(trimmed)) {
                return trimmed;
            }
        }
    }
    return "unknown_error";
}
