// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Core `app-sync` mandatory plugin entrypoint for Stratomicon (`0.1.0`).
 *
 * Owns vault-wide WebDAV synchronization settings (`Settings -> Sync`), live Top Bar
 * sync/conflict status pill (`sync-status`), manual sync trigger, and multi-device
 * Conflict Center modals (`shell.showDialog`).
 */

import { createSyncConflictController } from "./sync_conflict_controller.js";
import { formatSyncCycleSummary, formatSyncError } from "./sync_conflict_model.js";
import { createSyncSettingsViewController } from "./sync_settings_view.js";

const SAFE_ERROR_CODE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Activates the core `app-sync` plugin inside the Stratomicon Tile App Shell.
 * @param {ShellPluginContext} context Host-supplied plugin context.
 * @returns {Promise<{ dispose: () => void, trimMemory: () => void }>}
 */
export async function activate(context) {
    if (context.signal?.aborted) {
        return { dispose() {}, trimMemory() {} };
    }

    const documentObject = context.documentObject ?? globalThis.document;
    const shell = context.shell;
    const transport = context.transport;
    const ui = context.ui;

    let disposed = false;
    let statusGeneration = 0;
    let refreshScheduleGeneration = 0;
    let refreshScheduled = false;
    let pendingSettingsRefresh = false;
    /** @type {number | null} */
    let lastResetVaultEpoch = null;
    /** @type {SyncStatus | null} */
    let currentStatus = null;
    /** @type {HTMLButtonElement | null} */
    let statusPillButton = null;
    /** @type {Array<() => void>} */
    const disposers = [];

    const getVaultEpoch = () =>
        typeof shell.getVaultEpoch === "function" ? shell.getVaultEpoch() : 0;

    const syncTopBarPill = () => {
        if (!statusPillButton) {
            return;
        }
        const conflictCount = conflictController.getConflicts().length;
        const effectiveConflicts = Math.max(
            conflictCount,
            currentStatus?.unresolvedConflictCount ?? 0
        );
        const isSyncing = Boolean(currentStatus?.syncInProgress);
        const hasError = Boolean(currentStatus?.lastError);
        const isActiveSync = Boolean(currentStatus?.configured && currentStatus?.enabled);

        if (effectiveConflicts > 0) {
            const label = effectiveConflicts === 1 ? "1 conflict" : `${effectiveConflicts} conflicts`;
            statusPillButton.hidden = false;
            statusPillButton.dataset.syncTone = "conflict";
            statusPillButton.textContent = label;
            statusPillButton.title = `Review ${label}`;
            statusPillButton.setAttribute("aria-label", `Review ${label}`);
            statusPillButton.removeAttribute("aria-busy");
            return;
        }
        if (isSyncing) {
            statusPillButton.hidden = false;
            statusPillButton.dataset.syncTone = "syncing";
            statusPillButton.textContent = "Syncing...";
            statusPillButton.title = "Synchronization in progress";
            statusPillButton.setAttribute("aria-label", "Synchronization in progress");
            statusPillButton.setAttribute("aria-busy", "true");
            return;
        }
        if (hasError) {
            statusPillButton.hidden = false;
            statusPillButton.dataset.syncTone = "error";
            statusPillButton.textContent = "Sync error";
            statusPillButton.title = currentStatus?.lastError ?? "Open sync settings";
            statusPillButton.setAttribute("aria-label", "Sync error, open sync settings");
            statusPillButton.removeAttribute("aria-busy");
            return;
        }
        if (isActiveSync) {
            statusPillButton.hidden = false;
            statusPillButton.dataset.syncTone = "ready";
            statusPillButton.textContent = "Sync";
            statusPillButton.title = currentStatus?.lastSyncedAt
                ? `Sync now (last synced ${currentStatus.lastSyncedAt})`
                : "Sync now";
            statusPillButton.setAttribute("aria-label", "Trigger WebDAV sync");
            statusPillButton.removeAttribute("aria-busy");
            return;
        }
        statusPillButton.hidden = true;
        statusPillButton.dataset.syncTone = "idle";
        statusPillButton.textContent = "";
        statusPillButton.removeAttribute("aria-busy");
    };

    const syncAllIndicators = () => {
        const conflictCount = conflictController.getConflicts().length;
        syncTopBarPill();
        settingsController.syncStatusDisplay(currentStatus, conflictCount);
    };

    const conflictController = createSyncConflictController({
        documentObject,
        getVaultEpoch,
        isDisposed: () => disposed,
        log: context.log ?? null,
        onConflictsChanged: (nextConflicts) => {
            if (currentStatus) {
                currentStatus = {
                    ...currentStatus,
                    unresolvedConflictCount: nextConflicts.length,
                };
            }
            shell.emit("app-sync:conflicts-updated", { count: nextConflicts.length });
            syncAllIndicators();
        },
        shell,
        transport,
        ui,
    });

    const refreshStatus = async () => {
        statusGeneration += 1;
        const requestGeneration = statusGeneration;
        if (disposed || typeof transport.getSyncStatus !== "function") {
            currentStatus = null;
            syncAllIndicators();
            return null;
        }
        const capturedEpoch = getVaultEpoch();
        try {
            const nextStatus = await transport.getSyncStatus();
            if (
                disposed ||
                getVaultEpoch() !== capturedEpoch ||
                requestGeneration !== statusGeneration
            ) {
                return null;
            }
            currentStatus = nextStatus;
            syncAllIndicators();
            return nextStatus;
        } catch (error) {
            if (
                !disposed &&
                getVaultEpoch() === capturedEpoch &&
                requestGeneration === statusGeneration
            ) {
                emitSyncPluginLog(
                    context.log,
                    "warn",
                    "sync.status_fetch_failed",
                    { code: extractSafeSyncErrorCode(error) },
                    "Sync status unavailable."
                );
                currentStatus = null;
                syncAllIndicators();
            }
            return null;
        }
    };

    const refreshAll = async () => {
        await Promise.all([refreshStatus(), conflictController.refreshConflicts()]);
    };

    const cancelScheduledRefresh = () => {
        refreshScheduleGeneration += 1;
        refreshScheduled = false;
        pendingSettingsRefresh = false;
    };

    /**
     * Coalesces bursts of vault/sync events into one microtask refresh pass.
     * @param {{ includeSettings?: boolean }} [scheduleOptions]
     */
    const scheduleRefreshAll = (scheduleOptions = {}) => {
        if (disposed) {
            return;
        }
        if (scheduleOptions.includeSettings === true) {
            pendingSettingsRefresh = true;
        }
        if (refreshScheduled) {
            return;
        }
        refreshScheduled = true;
        const scheduledGeneration = refreshScheduleGeneration;
        queueMicrotask(() => {
            if (disposed || scheduledGeneration !== refreshScheduleGeneration) {
                return;
            }
            const shouldRefreshSettings = pendingSettingsRefresh;
            refreshScheduled = false;
            pendingSettingsRefresh = false;
            void refreshAll();
            if (shouldRefreshSettings) {
                void settingsController.refresh();
            }
        });
    };

    const markSyncInProgress = () => {
        statusGeneration += 1;
        currentStatus =
            currentStatus !== null
                ? { ...currentStatus, syncInProgress: true }
                : createPendingSyncingStatus(conflictController.getConflicts().length);
        syncAllIndicators();
    };

    const triggerManualSync = async () => {
        if (disposed || typeof transport.triggerSync !== "function") {
            return null;
        }
        const capturedEpoch = getVaultEpoch();
        const startedAtMs = readSyncMonotonicMs();
        markSyncInProgress();
        try {
            const summary = await transport.triggerSync();
            if (disposed || getVaultEpoch() !== capturedEpoch) {
                return null;
            }
            const conflictCount = Array.isArray(summary?.conflicts) ? summary.conflicts.length : 0;
            const pulledCount = Array.isArray(summary?.pulled) ? summary.pulled.length : 0;
            const pushedCount = Array.isArray(summary?.pushed) ? summary.pushed.length : 0;
            emitSyncPluginLog(context.log, "trace", "sync.run_manual", {
                conflict_count: conflictCount,
                duration_ms: Math.max(0, Math.round(readSyncMonotonicMs() - startedAtMs)),
                pulled_count: pulledCount,
                pushed_count: pushedCount,
            });
            if (conflictCount > 0) {
                emitSyncPluginLog(context.log, "warn", "sync.conflicts_present", {
                    conflictCount,
                });
            }
            shell.notify(
                formatSyncCycleSummary(summary),
                conflictCount > 0 ? "warn" : "success"
            );
            await refreshAll();
            return summary;
        } catch (error) {
            if (!disposed && getVaultEpoch() === capturedEpoch) {
                const reason = formatSyncError(error, "Sync failed.");
                emitSyncPluginLog(
                    context.log,
                    "error",
                    "sync.manual_trigger_failed",
                    { code: extractSafeSyncErrorCode(error) },
                    "Manual sync failed."
                );
                shell.notify(reason, "error");
                await refreshAll();
            }
            throw error;
        }
    };

    const settingsController = createSyncSettingsViewController({
        documentObject,
        getConflictsCount: () => conflictController.getConflicts().length,
        getStatus: () => currentStatus,
        getVaultEpoch,
        isDisposed: () => disposed,
        log: context.log ?? null,
        onOpenConflicts: () => {
            shell.closeSettings();
            void conflictController.openConflictOverview();
        },
        onRefreshAll: refreshAll,
        onTriggerSync: triggerManualSync,
        settings: context.settings ?? null,
        shell,
        transport,
        ui,
    });

    const handleTopBarPillClick = () => {
        if (disposed) {
            return;
        }
        const conflictCount = Math.max(
            conflictController.getConflicts().length,
            currentStatus?.unresolvedConflictCount ?? 0
        );
        if (conflictCount > 0) {
            void conflictController.openConflictOverview();
            return;
        }
        if (currentStatus?.lastError || !currentStatus?.configured || !currentStatus?.enabled) {
            shell.openSettings("sync");
            return;
        }
        if (!currentStatus.syncInProgress) {
            void triggerManualSync().catch(() => {});
        }
    };

    if (typeof shell.registerTopBarStatusItem === "function") {
        disposers.push(
            shell.registerTopBarStatusItem({
                id: "sync-status",
                mount(container) {
                    const button = documentObject.createElement("button");
                    button.type = "button";
                    button.id = "sync-conflicts-status-button";
                    button.className = "btn btn-xs sync-status-pill";
                    button.hidden = true;
                    button.addEventListener("click", handleTopBarPillClick);
                    container.replaceChildren(button);
                    statusPillButton = button;
                    syncTopBarPill();
                    return () => {
                        button.removeEventListener("click", handleTopBarPillClick);
                        if (statusPillButton === button) {
                            statusPillButton = null;
                        }
                        container.replaceChildren();
                    };
                },
                order: 10,
            })
        );
    }

    if (typeof shell.registerSettingsSection === "function") {
        disposers.push(
            shell.registerSettingsSection({
                description: "WebDAV synchronization and multi-device conflict resolution",
                icon: "refresh",
                id: "sync",
                mount(container) {
                    return settingsController.mount(container);
                },
                onActivate() {
                    void refreshAll();
                    void settingsController.refresh();
                },
                order: 15,
                title: "Sync",
            })
        );
    }

    const subscribeEvent = (topic, handler) => {
        if (typeof shell.on === "function") {
            disposers.push(shell.on(topic, handler));
        }
    };

    subscribeEvent("core:sync:started", () => {
        markSyncInProgress();
    });
    subscribeEvent("core:sync:completed", () => {
        scheduleRefreshAll();
    });
    subscribeEvent("core:sync:failed", () => {
        scheduleRefreshAll();
    });
    subscribeEvent("core:sync:conflicts_detected", () => {
        scheduleRefreshAll();
    });
    subscribeEvent("core:sync:conflicts_changed", () => {
        scheduleRefreshAll();
    });
    if (typeof context.settings?.watch === "function") {
        disposers.push(
            context.settings.watch(
                () => {
                    if (disposed) {
                        return;
                    }
                    void refreshStatus();
                    void settingsController.refresh({ background: true });
                },
                { global: "sync" }
            ),
            context.settings.watch(
                () => {
                    if (disposed) {
                        return;
                    }
                    void settingsController.refreshTombstoneRetention({ background: true });
                },
                { global: "sync", keys: ["tombstone_retention_days"] }
            )
        );
    } else {
        subscribeEvent("core:settings:changed", (envelope) => {
            if (!isRelevantSyncSettingsChangeEvent(envelope)) {
                return;
            }
            void refreshStatus();
            void settingsController.refresh({ background: true });
        });
    }
    const handleVaultOpened = () => {
        if (disposed) {
            return;
        }
        const vaultEpoch = getVaultEpoch();
        if (lastResetVaultEpoch !== vaultEpoch) {
            lastResetVaultEpoch = vaultEpoch;
            conflictController.resetForVaultChange();
        }
        scheduleRefreshAll({ includeSettings: true });
    };
    subscribeEvent("vault:opened", handleVaultOpened);
    subscribeEvent("core:vault:opened", handleVaultOpened);
    subscribeEvent("core:vault:closed", () => {
        cancelScheduledRefresh();
        lastResetVaultEpoch = null;
        statusGeneration += 1;
        currentStatus = null;
        conflictController.resetForVaultChange();
        syncAllIndicators();
        void settingsController.refreshTombstoneRetention();
    });
    subscribeEvent("app-sync:open-conflicts", (payload) => {
        if (disposed) {
            return;
        }
        const conflictId = typeof payload?.conflictId === "string" ? payload.conflictId : null;
        if (conflictId !== null && conflictId.length > 0) {
            void conflictController.openConflictById(conflictId, { fromOverview: false });
            return;
        }
        const relativePath =
            typeof payload?.relativePath === "string" ? payload.relativePath : null;
        if (relativePath !== null) {
            const matched = conflictController
                .getConflicts()
                .find((entry) => entry.relativePath === relativePath);
            if (matched) {
                void conflictController.openConflictById(matched.conflictId, {
                    fromOverview: false,
                });
                return;
            }
        }
        void conflictController.openConflictOverview();
    });

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        cancelScheduledRefresh();
        lastResetVaultEpoch = null;
        statusGeneration += 1;
        conflictController.dispose();
        settingsController.dispose();
        while (disposers.length > 0) {
            const cleanup = disposers.pop();
            try {
                cleanup?.();
            } catch {
                // Isolate teardown errors.
            }
        }
        statusPillButton = null;
    };

    if (context.signal && typeof context.signal.addEventListener === "function") {
        context.signal.addEventListener("abort", dispose, { once: true });
    }

    const trimMemory = () => {
        if (disposed) {
            return;
        }
        conflictController.trimMemory();
    };

    await refreshAll();
    return { dispose, trimMemory };
}

/**
 * Emits a secret-free structured plugin log entry safely when the host log bridge is available.
 * @param {ShellPluginContext["log"] | null | undefined} log Optional plugin log API.
 * @param {"error" | "info" | "trace" | "warn"} level Severity level.
 * @param {string} event Structured event name.
 * @param {Record<string, boolean | number | string | null>} fields Sanitized scalar metadata.
 * @param {string | null} [message] Optional human summary.
 */
function emitSyncPluginLog(log, level, event, fields, message = null) {
    const sink = log?.[level];
    if (typeof sink !== "function") {
        return;
    }
    try {
        void Promise.resolve(sink.call(log, event, fields, message)).catch(() => {});
    } catch {
        // Isolate diagnostic logging failures from sync runtime.
    }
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

function readSyncMonotonicMs() {
    if (typeof globalThis.performance?.now === "function") {
        return globalThis.performance.now();
    }
    return Date.now();
}

/**
 * Builds a minimal syncing `SyncStatus` record when synchronization starts before the initial
 * status snapshot completes.
 * @param {number} unresolvedConflictCount Currently cached unresolved conflict count.
 * @returns {SyncStatus}
 */
function createPendingSyncingStatus(unresolvedConflictCount) {
    return {
        baselineEntryCount: 0,
        configured: true,
        enabled: true,
        hasCredentials: true,
        lastError: null,
        lastSyncGeneration: 0,
        lastSyncedAt: null,
        syncInProgress: true,
        syncIntervalSeconds: 0,
        syncMode: "manual",
        unresolvedConflictCount,
    };
}

/**
 * Returns true when a `core:settings:changed` event may affect WebDAV sync configuration.
 * @param {any} envelope Raw `CoreEventEnvelope` or unwrapped settings-changed payload.
 * @returns {boolean}
 */
function isRelevantSyncSettingsChangeEvent(envelope) {
    const payload =
        envelope && typeof envelope === "object" && envelope.event ? envelope.event : envelope;
    if (!payload || typeof payload !== "object") {
        return true;
    }
    const scope = payload.scope;
    if (!scope || typeof scope !== "object") {
        return true;
    }
    if (scope.kind === "global" && scope.name === "sync") {
        return true;
    }
    return Array.isArray(payload.keys) && payload.keys.length === 0;
}
