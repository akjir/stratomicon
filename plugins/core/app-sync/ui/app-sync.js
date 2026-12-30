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

/**
 * Activates the core `app-sync` plugin inside the Stratomicon Tile App Shell.
 * @param {ShellPluginContext} context Host-supplied plugin context.
 * @returns {Promise<{ dispose: () => void }>}
 */
export async function activate(context) {
    if (context.signal?.aborted) {
        return { dispose() {} };
    }

    const documentObject = context.documentObject ?? globalThis.document;
    const shell = context.shell;
    const transport = context.transport;
    const ui = context.ui;

    let disposed = false;
    let statusGeneration = 0;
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
                void context.log?.warn?.("sync.status_fetch_failed", {
                    reason: formatSyncError(error, "Sync status unavailable."),
                });
                currentStatus = null;
                syncAllIndicators();
            }
            return null;
        }
    };

    const refreshAll = async () => {
        await Promise.all([refreshStatus(), conflictController.refreshConflicts()]);
    };

    const triggerManualSync = async () => {
        if (disposed || typeof transport.triggerSync !== "function") {
            return null;
        }
        const capturedEpoch = getVaultEpoch();
        statusGeneration += 1;
        if (currentStatus) {
            currentStatus = { ...currentStatus, syncInProgress: true };
            syncAllIndicators();
        }
        try {
            const summary = await transport.triggerSync();
            if (disposed || getVaultEpoch() !== capturedEpoch) {
                return null;
            }
            const conflictCount = Array.isArray(summary?.conflicts) ? summary.conflicts.length : 0;
            if (conflictCount > 0) {
                void context.log?.warn?.("sync.conflicts_present", { conflictCount });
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
                void context.log?.error?.("sync.manual_trigger_failed", { reason });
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
        statusGeneration += 1;
        if (currentStatus) {
            currentStatus = { ...currentStatus, syncInProgress: true };
            syncAllIndicators();
        }
    });
    subscribeEvent("core:sync:completed", () => {
        void refreshAll();
    });
    subscribeEvent("core:sync:failed", () => {
        void refreshAll();
    });
    subscribeEvent("core:sync:conflicts_detected", () => {
        void refreshAll();
    });
    subscribeEvent("core:sync:conflicts_changed", () => {
        void refreshAll();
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
    subscribeEvent("vault:opened", () => {
        conflictController.resetForVaultChange();
        void refreshAll();
        void settingsController.refresh();
    });
    subscribeEvent("core:vault:opened", () => {
        conflictController.resetForVaultChange();
        void refreshAll();
        void settingsController.refresh();
    });
    subscribeEvent("core:vault:closed", () => {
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

    await refreshAll();
    return { dispose };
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
