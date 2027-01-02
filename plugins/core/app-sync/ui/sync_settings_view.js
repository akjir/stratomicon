// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Settings -> Sync section controller for `app-sync`.
 * Provides vault-local WebDAV configuration, vault-synced tombstone retention policy,
 * write-only credential entry, connection testing, manual sync triggering, live sync status
 * summary, and Conflict Center launch using `context.ui.components` and safe DOM APIs.
 */

import { formatSyncCycleSummary, formatSyncError } from "./sync_conflict_model.js";

const DEFAULT_SYNC_INTERVAL_SECONDS = 300;
const DEFAULT_TOMBSTONE_RETENTION_DAYS = 30;
const INTEGER_DIGITS_PATTERN = /^\d+$/;
const MAX_SYNC_INTERVAL_SECONDS = 86_400;
const MAX_TOMBSTONE_RETENTION_DAYS = 3_650;
const MIN_SYNC_INTERVAL_SECONDS = 30;
const MIN_TOMBSTONE_RETENTION_DAYS = 1;
const SAFE_ERROR_CODE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const TOMBSTONE_RETENTION_SETTINGS_KEY = "tombstone_retention_days";

/**
 * Creates the Settings -> Sync section controller.
 * @param {{
 *   documentObject: Document,
 *   getConflictsCount: () => number,
 *   getStatus: () => SyncStatus | null,
 *   getVaultEpoch: () => number,
 *   isDisposed: () => boolean,
 *   log?: ShellPluginContext["log"] | null,
 *   onOpenConflicts: () => void,
 *   onRefreshAll: () => Promise<void>,
 *   onTriggerSync: () => Promise<SyncCycleSummary | null>,
 *   settings?: ShellPluginContext["settings"] | null,
 *   shell: Readonly<ShellPluginApi>,
 *   transport: Readonly<ScopedPluginTransport>,
 *   ui: Readonly<StratomiconUiApi>,
 * }} options Settings view dependencies.
 * @returns {{
 *   dispose: () => void,
 *   mount: (container: HTMLElement) => () => void,
 *   refresh: (refreshOptions?: { background?: boolean }) => Promise<void>,
 *   refreshTombstoneRetention: (refreshOptions?: { background?: boolean }) => Promise<void>,
 *   syncStatusDisplay: (status: SyncStatus | null, conflictCount: number) => void,
 * }}
 */
export function createSyncSettingsViewController(options) {
    const {
        documentObject,
        getConflictsCount,
        getStatus,
        getVaultEpoch,
        isDisposed,
        log = null,
        onOpenConflicts,
        onRefreshAll,
        onTriggerSync,
        settings = null,
        shell,
        transport,
        ui,
    } = options;

    /** @type {HTMLElement | null} */
    let mountedContainer = null;
    /** @type {AbortController | null} */
    let mountAbort = null;
    /** @type {WebDavSyncConfig | null} */
    let loadedConfig = null;
    /** @type {Record<string, any> | null} */
    let dom = null;
    let busy = false;
    let clearStoredCredentials = false;
    let configGeneration = 0;
    let formDirty = false;
    let retentionDirty = false;
    let retentionGeneration = 0;
    let retentionSaveGeneration = 0;
    let retentionSaveInFlight = false;
    let saveGeneration = 0;
    let saveInFlight = false;

    const hasFocusedFormInput = () => {
        if (!dom) {
            return false;
        }
        const active = documentObject?.activeElement ?? null;
        if (!active) {
            return false;
        }
        if (
            active === dom.urlInput ||
            active === dom.basePathInput ||
            active === dom.usernameInput ||
            active === dom.passwordInput ||
            active === dom.modeSelect ||
            active === dom.intervalInput
        ) {
            return true;
        }
        return Boolean(
            dom.enabledToggle?.root?.contains?.(active) ||
                dom.allowInsecureToggle?.root?.contains?.(active)
        );
    };

    const setBusy = (nextBusy) => {
        busy = Boolean(nextBusy);
        if (!dom) {
            return;
        }
        dom.saveButton.disabled = busy;
        dom.testButton.disabled = busy;
        dom.syncNowButton.disabled = busy || !canRunManualSync();
        dom.clearCredsButton.disabled = busy || !loadedConfig?.hasCredentials;
    };

    const canRunManualSync = () => {
        const status = getStatus();
        return Boolean(
            (status?.configured || loadedConfig?.configured) &&
                !status?.syncInProgress &&
                typeof transport.triggerSync === "function"
        );
    };

    const showFeedbackBanner = (message, tone) => {
        if (!dom) {
            return;
        }
        if (typeof message !== "string" || message.length === 0) {
            dom.feedbackHost.replaceChildren();
            return;
        }
        const banner = ui.components.createBanner(documentObject, {
            message,
            tone,
        });
        dom.feedbackHost.replaceChildren(banner);
    };

    const syncStatusDisplay = (status, conflictCount) => {
        if (!dom) {
            return;
        }
        const resolvedCount = Number.isFinite(conflictCount)
            ? conflictCount
            : (status?.unresolvedConflictCount ?? 0);
        const stateText = !status
            ? "No active vault"
            : status.syncInProgress
              ? "Synchronizing..."
              : status.lastError
                ? "Attention needed"
                : status.configured && status.enabled
                  ? "Ready"
                  : status.configured
                    ? "Configured (paused)"
                    : "Not configured";
        const badgeTone = !status
            ? "neutral"
            : status.lastError || resolvedCount > 0
              ? "warn"
              : status.configured && status.enabled
                ? "success"
                : "neutral";
        dom.statusBadge.replaceChildren(
            ui.components.createBadge(documentObject, {
                label: stateText,
                tone: badgeTone,
            })
        );

        const lastSyncedLabel = status?.lastSyncedAt
            ? `Last synced: ${status.lastSyncedAt}`
            : "Last synced: Never";
        const baselineLabel = `Tracked files: ${status?.baselineEntryCount ?? 0}`;
        const conflictsLabel =
            resolvedCount === 1 ? "1 unresolved conflict" : `${resolvedCount} unresolved conflicts`;
        dom.statusSummary.textContent = `${lastSyncedLabel} · ${baselineLabel} · ${conflictsLabel}`;

        dom.reviewConflictsButton.hidden = resolvedCount === 0;
        dom.reviewConflictsButton.textContent =
            resolvedCount === 1 ? "Review 1 conflict" : `Review ${resolvedCount} conflicts`;

        if (status?.lastError) {
            dom.lastErrorHost.replaceChildren(
                ui.components.createBanner(documentObject, {
                    message: status.lastError,
                    title: "Last sync error",
                    tone: "danger",
                })
            );
        } else {
            dom.lastErrorHost.replaceChildren();
        }
        dom.syncNowButton.disabled = busy || !canRunManualSync();
    };

    const renderCredentialStorageBanner = (config) => {
        if (!dom?.credentialWarningHost) {
            return;
        }
        const storage = config?.credentialStorage ?? null;
        if (storage?.fallbackActive === true) {
            const detail =
                typeof storage.fallbackReason === "string" && storage.fallbackReason.trim().length > 0
                    ? storage.fallbackReason.trim()
                    : "OS keyring is unavailable or locked. Credentials are kept in memory for this session only and will be cleared when Stratomicon closes.";
            const banner = ui.components.createBanner(documentObject, {
                message: detail,
                title: "Session-only credential fallback active",
                tone: "warn",
            });
            banner.dataset.syncBanner = "credential-fallback";
            dom.credentialWarningHost.replaceChildren(banner);
            return;
        }
        dom.credentialWarningHost.replaceChildren();
    };

    const formatCredentialsStatusText = (config) => {
        const storage = config?.credentialStorage ?? null;
        const hasCredentials = Boolean(config?.hasCredentials);
        if (storage?.fallbackActive === true) {
            return hasCredentials
                ? "Credentials are held in session memory only (OS keyring fallback). Re-enter after restart."
                : "OS keyring is unavailable or locked. New secrets will be kept in session memory only.";
        }
        if (storage?.backend === "os_keyring") {
            return hasCredentials
                ? "Credentials are stored in the OS keyring for this vault (outside the vault). Leave the secret field empty to keep them."
                : "No credentials stored yet. New secrets will be stored in the OS keyring (outside the vault).";
        }
        if (storage?.backend === "environment") {
            return "Credentials are supplied by process environment variables.";
        }
        return hasCredentials
            ? "Credentials are kept in memory for this session only and will be cleared on exit. Leave the secret field empty to keep them."
            : "No credentials stored yet. Secrets are kept in memory for this session only.";
    };

    const applyConfigToForm = (config, applyOptions = {}) => {
        loadedConfig = config;
        if (!dom) {
            return;
        }
        renderCredentialStorageBanner(config);
        if (applyOptions.background === true && (formDirty || hasFocusedFormInput())) {
            dom.clearCredsButton.hidden = !config?.hasCredentials;
            dom.clearCredsButton.disabled = busy || !config?.hasCredentials;
            dom.syncNowButton.disabled = busy || !canRunManualSync();
            return;
        }
        formDirty = false;
        clearStoredCredentials = false;
        dom.enabledToggle.setChecked(Boolean(config?.enabled));
        dom.urlInput.value = config?.url ?? "";
        dom.basePathInput.value = config?.basePath ?? "";
        dom.usernameInput.value = config?.username ?? "";
        // Credentials are strictly write-only and never prefilled from the backend.
        dom.passwordInput.value = "";
        dom.modeSelect.value = config?.syncMode === "interval" ? "interval" : "manual";
        dom.intervalInput.value = String(
            config?.syncIntervalSeconds ?? DEFAULT_SYNC_INTERVAL_SECONDS
        );
        dom.intervalField.root.hidden = dom.modeSelect.value !== "interval";
        dom.allowInsecureToggle.setChecked(Boolean(config?.allowInsecureLocalHttp));
        dom.credentialsStatus.textContent = formatCredentialsStatusText(config);
        dom.clearCredsButton.hidden = !config?.hasCredentials;
        dom.clearCredsButton.disabled = busy || !config?.hasCredentials;
        dom.syncNowButton.disabled = busy || !canRunManualSync();
    };

    const readNormalizedFormPayload = () => {
        const rawInterval = Number.parseInt(dom.intervalInput.value, 10);
        const syncIntervalSeconds = Number.isFinite(rawInterval)
            ? Math.min(MAX_SYNC_INTERVAL_SECONDS, Math.max(MIN_SYNC_INTERVAL_SECONDS, rawInterval))
            : DEFAULT_SYNC_INTERVAL_SECONDS;
        const secretValue = dom.passwordInput.value;
        /** @type {ConfigureWebDavSyncRequest} */
        const request = {
            allowInsecureLocalHttp: dom.allowInsecureToggle.isChecked(),
            basePath: dom.basePathInput.value.trim(),
            enabled: dom.enabledToggle.isChecked(),
            syncIntervalSeconds,
            syncMode: dom.modeSelect.value === "interval" ? "interval" : "manual",
            url: dom.urlInput.value.trim(),
            username: dom.usernameInput.value.trim(),
        };
        if (secretValue.length > 0) {
            request.password = secretValue;
        } else if (clearStoredCredentials) {
            request.clearCredentials = true;
        }
        return request;
    };

    const handleSaveConfig = async () => {
        if (isDisposed() || !dom || typeof transport.configureWebdavSync !== "function") {
            return;
        }
        saveGeneration += 1;
        const currentSaveGeneration = saveGeneration;
        const capturedEpoch = getVaultEpoch();
        const request = readNormalizedFormPayload();
        saveInFlight = true;
        setBusy(true);
        showFeedbackBanner("", "info");
        try {
            const updated = await transport.configureWebdavSync(request);
            if (
                isDisposed() ||
                getVaultEpoch() !== capturedEpoch ||
                currentSaveGeneration !== saveGeneration
            ) {
                return;
            }
            configGeneration += 1;
            applyConfigToForm(updated, { background: false });
            showFeedbackBanner("WebDAV sync settings saved.", "success");
            shell.notify("Saved WebDAV sync settings.", "success");
            await onRefreshAll();
        } catch (error) {
            if (
                !isDisposed() &&
                getVaultEpoch() === capturedEpoch &&
                currentSaveGeneration === saveGeneration
            ) {
                emitSyncLog(log, "warn", "sync.config_save_failed", {
                    code: extractSafeSyncErrorCode(error),
                    enabled: request.enabled,
                    syncMode: request.syncMode,
                });
                const message = formatSyncError(error, "Unable to save WebDAV sync settings.");
                showFeedbackBanner(message, "danger");
            }
        } finally {
            if (currentSaveGeneration === saveGeneration) {
                saveInFlight = false;
                if (!isDisposed()) {
                    setBusy(false);
                }
            }
        }
    };

    const handleTestConnection = async () => {
        if (isDisposed() || !dom || typeof transport.testWebdavConnection !== "function") {
            return;
        }
        const capturedEpoch = getVaultEpoch();
        const secretValue = dom.passwordInput.value;
        /** @type {TestWebDavConnectionRequest} */
        const request = {
            allowInsecureLocalHttp: dom.allowInsecureToggle.isChecked(),
            basePath: dom.basePathInput.value.trim() || null,
            url: dom.urlInput.value.trim() || null,
            username: dom.usernameInput.value.trim() || null,
        };
        if (secretValue.length > 0) {
            request.password = secretValue;
        }
        setBusy(true);
        showFeedbackBanner("Testing WebDAV connection...", "info");
        try {
            const outcome = await transport.testWebdavConnection(request);
            if (isDisposed() || getVaultEpoch() !== capturedEpoch) {
                return;
            }
            if (outcome.ok) {
                const statusPart = outcome.httpStatus !== null ? `HTTP ${outcome.httpStatus}` : "OK";
                const latencyPart = `${outcome.latencyMs} ms`;
                const collectionPart = outcome.baseCollectionExists
                    ? "Target collection exists."
                    : "Target collection will be created on first sync.";
                showFeedbackBanner(
                    `Connection succeeded (${statusPart}, ${latencyPart}). ${collectionPart}`,
                    "success"
                );
            } else {
                emitSyncLog(log, "warn", "sync.connection_test_failed", {
                    code: extractSafeSyncErrorCode({ code: outcome.errorCode }),
                    httpStatus: outcome.httpStatus ?? null,
                });
                showFeedbackBanner(
                    outcome.message || "WebDAV connection test failed.",
                    "danger"
                );
            }
        } catch (error) {
            if (!isDisposed() && getVaultEpoch() === capturedEpoch) {
                emitSyncLog(log, "warn", "sync.connection_test_failed", {
                    code: extractSafeSyncErrorCode(error),
                    httpStatus: null,
                });
                showFeedbackBanner(formatSyncError(error, "Connection test failed."), "danger");
            }
        } finally {
            if (!isDisposed()) {
                setBusy(false);
            }
        }
    };

    const handleTriggerSync = async () => {
        if (isDisposed() || !dom) {
            return;
        }
        const capturedEpoch = getVaultEpoch();
        setBusy(true);
        showFeedbackBanner("Running WebDAV synchronization...", "info");
        try {
            const summary = await onTriggerSync();
            if (isDisposed() || getVaultEpoch() !== capturedEpoch) {
                return;
            }
            if (summary !== null) {
                const conflictCount = Array.isArray(summary.conflicts) ? summary.conflicts.length : 0;
                showFeedbackBanner(
                    formatSyncCycleSummary(summary),
                    conflictCount > 0 ? "warn" : "success"
                );
            }
        } catch (error) {
            if (!isDisposed() && getVaultEpoch() === capturedEpoch) {
                showFeedbackBanner(formatSyncError(error, "Sync failed."), "danger");
            }
        } finally {
            if (!isDisposed()) {
                setBusy(false);
            }
        }
    };

    const applyRetentionToForm = (rawDays, applyOptions = {}) => {
        if (!dom?.tombstoneRetentionInput) {
            return;
        }
        const isFocused = documentObject?.activeElement === dom.tombstoneRetentionInput;
        if (applyOptions.background === true && (retentionDirty || isFocused)) {
            return;
        }
        retentionDirty = false;
        dom.tombstoneRetentionInput.value = String(normalizeRetentionDays(rawDays));
    };

    const handleSaveRetention = async () => {
        if (isDisposed() || !dom) {
            return;
        }
        const days = parseStrictRetentionDays(dom.tombstoneRetentionInput.value);
        if (days === null) {
            const invalidMessage =
                "Tombstone retention must be a whole number between 1 and 3650 days.";
            showFeedbackBanner(invalidMessage, "danger");
            shell.notify(invalidMessage, "warn");
            return;
        }
        if (typeof settings?.set !== "function") {
            return;
        }
        retentionSaveGeneration += 1;
        const currentSaveGeneration = retentionSaveGeneration;
        const capturedEpoch = getVaultEpoch();
        retentionSaveInFlight = true;
        dom.saveRetentionButton.disabled = true;
        showFeedbackBanner("", "info");
        try {
            await settings.set(TOMBSTONE_RETENTION_SETTINGS_KEY, days, {
                bucket: "vault_shared",
                global: "sync",
            });
            if (
                isDisposed() ||
                getVaultEpoch() !== capturedEpoch ||
                currentSaveGeneration !== retentionSaveGeneration
            ) {
                return;
            }
            retentionGeneration += 1;
            retentionDirty = false;
            dom.tombstoneRetentionInput.value = String(days);
            showFeedbackBanner("Vault tombstone retention saved.", "success");
            shell.notify("Saved vault tombstone retention.", "success");
        } catch (error) {
            if (
                !isDisposed() &&
                getVaultEpoch() === capturedEpoch &&
                currentSaveGeneration === retentionSaveGeneration
            ) {
                emitSyncLog(log, "warn", "sync.retention_save_failed", {
                    code: extractSafeSyncErrorCode(error),
                });
                const message = formatSyncError(error, "Unable to save tombstone retention.");
                showFeedbackBanner(message, "danger");
                shell.notify(message, "error");
            }
        } finally {
            if (currentSaveGeneration === retentionSaveGeneration) {
                retentionSaveInFlight = false;
                if (!isDisposed() && dom?.saveRetentionButton) {
                    dom.saveRetentionButton.disabled = false;
                }
            }
        }
    };

    const refreshTombstoneRetention = async (refreshOptions = {}) => {
        if (isDisposed() || !dom || typeof settings?.get !== "function") {
            return;
        }
        if (refreshOptions.background === true && retentionSaveInFlight) {
            return;
        }
        retentionGeneration += 1;
        const requestGeneration = retentionGeneration;
        const capturedEpoch = getVaultEpoch();
        try {
            const rawDays = await settings.get(TOMBSTONE_RETENTION_SETTINGS_KEY, {
                global: "sync",
            });
            if (
                !isDisposed() &&
                getVaultEpoch() === capturedEpoch &&
                requestGeneration === retentionGeneration
            ) {
                applyRetentionToForm(rawDays, refreshOptions);
            }
        } catch {
            // Keep default when sync policy settings are unavailable.
        }
    };

    const refreshWebdavConfig = async (refreshOptions = {}) => {
        configGeneration += 1;
        const requestGeneration = configGeneration;
        const capturedEpoch = getVaultEpoch();
        if (typeof transport.getWebdavSyncConfig === "function") {
            try {
                const config = await transport.getWebdavSyncConfig();
                if (
                    !isDisposed() &&
                    getVaultEpoch() === capturedEpoch &&
                    requestGeneration === configGeneration
                ) {
                    applyConfigToForm(config, refreshOptions);
                }
            } catch {
                // Keep defaults when no vault is currently open.
            }
        }
        if (
            !isDisposed() &&
            getVaultEpoch() === capturedEpoch &&
            requestGeneration === configGeneration
        ) {
            syncStatusDisplay(getStatus(), getConflictsCount());
        }
    };

    const refresh = async (refreshOptions = {}) => {
        if (isDisposed() || !dom) {
            return;
        }
        const webdavTask =
            refreshOptions.background === true && saveInFlight
                ? Promise.resolve()
                : refreshWebdavConfig(refreshOptions);
        const retentionTask = refreshTombstoneRetention(refreshOptions);
        await Promise.all([webdavTask, retentionTask]);
    };

    const mount = (container) => {
        disposeMount();
        mountedContainer = container;
        mountAbort = new AbortController();
        const signal = mountAbort.signal;

        const root = documentObject.createElement("div");
        root.className = "sync-settings-root";
        root.dataset.pluginId = "app-sync";

        // Status section
        const statusBadge = documentObject.createElement("span");
        statusBadge.className = "sync-settings-status-badge";
        const statusSummary = documentObject.createElement("p");
        statusSummary.className = "sync-settings-status-summary";
        const lastErrorHost = documentObject.createElement("div");
        lastErrorHost.className = "sync-settings-banner-host";
        const feedbackHost = documentObject.createElement("div");
        feedbackHost.className = "sync-settings-banner-host";

        const syncNowButton = ui.components.createButton(documentObject, {
            label: "Sync now",
            onClick: () => void handleTriggerSync(),
            signal,
            size: "md",
            variant: "default",
        });
        syncNowButton.dataset.syncAction = "trigger-sync";

        const reviewConflictsButton = ui.components.createButton(documentObject, {
            label: "Review conflicts",
            onClick: () => onOpenConflicts(),
            signal,
            size: "md",
            variant: "danger",
        });
        reviewConflictsButton.dataset.syncAction = "review-conflicts";
        reviewConflictsButton.hidden = true;

        const statusHeader = documentObject.createElement("div");
        statusHeader.className = "sync-settings-status-header";
        statusHeader.append(statusBadge, syncNowButton, reviewConflictsButton);

        const statusSection = ui.components.createSection(documentObject, {
            children: [statusHeader, statusSummary, lastErrorHost, feedbackHost],
            description: "Inspect synchronization status, trigger a manual sync, or review multi-device conflicts.",
            title: "Sync status",
        });

        // WebDAV configuration form section
        const markDirty = () => {
            formDirty = true;
        };

        const enabledToggle = ui.components.createToggle(documentObject, {
            checked: false,
            description: "Enable WebDAV synchronization for the active vault.",
            label: "Enable WebDAV sync",
            onChange: markDirty,
            signal,
        });

        const urlInput = ui.components.createInput(documentObject, {
            ariaLabel: "WebDAV server URL",
            placeholder: "https://cloud.example.com/remote.php/dav/files/user",
            signal,
            type: "url",
        });
        urlInput.dataset.syncField = "url";
        urlInput.dataset.nomPlainInput = "true";
        urlInput.addEventListener("input", markDirty, { signal });
        const urlField = ui.components.createField(documentObject, {
            control: urlInput,
            hint: "HTTPS is required for remote servers. Never embed credentials inside the URL.",
            label: "Server URL",
        });

        const basePathInput = ui.components.createInput(documentObject, {
            ariaLabel: "Remote base path",
            placeholder: "/stratomicon/vault",
            signal,
            type: "text",
        });
        basePathInput.dataset.syncField = "basePath";
        basePathInput.dataset.nomPlainInput = "true";
        basePathInput.addEventListener("input", markDirty, { signal });
        const basePathField = ui.components.createField(documentObject, {
            control: basePathInput,
            hint: "Subfolder path on the WebDAV server for this vault.",
            label: "Remote base path",
        });

        const usernameInput = ui.components.createInput(documentObject, {
            ariaLabel: "WebDAV username",
            placeholder: "username",
            signal,
            type: "text",
        });
        usernameInput.dataset.syncField = "username";
        usernameInput.dataset.nomPlainInput = "true";
        usernameInput.addEventListener("input", markDirty, { signal });
        const usernameField = ui.components.createField(documentObject, {
            control: usernameInput,
            label: "Username",
        });

        const passwordInput = ui.components.createInput(documentObject, {
            ariaLabel: "WebDAV password or app token",
            placeholder: "Enter new password or leave blank to keep stored secret",
            signal,
            type: "password",
        });
        passwordInput.dataset.syncField = "password";
        passwordInput.dataset.nomPlainInput = "true";
        const credentialsStatus = documentObject.createElement("p");
        credentialsStatus.className = "sync-settings-hint";
        credentialsStatus.dataset.syncRole = "credentials-status";
        const credentialWarningHost = documentObject.createElement("div");
        credentialWarningHost.className = "sync-settings-banner-host";
        credentialWarningHost.dataset.syncRole = "credential-warning-host";
        passwordInput.addEventListener(
            "input",
            () => {
                formDirty = true;
                if (passwordInput.value.length > 0 && clearStoredCredentials) {
                    clearStoredCredentials = false;
                    const targetLabel =
                        loadedConfig?.credentialStorage?.backend === "os_keyring" &&
                        loadedConfig?.credentialStorage?.fallbackActive !== true
                            ? "in the OS keyring"
                            : "in session memory";
                    credentialsStatus.textContent = loadedConfig?.hasCredentials
                        ? "A new secret will replace the stored credentials when you save settings."
                        : `New credentials will be stored ${targetLabel} when you save settings.`;
                }
            },
            { signal }
        );
        const clearCredsButton = ui.components.createButton(documentObject, {
            label: "Clear stored credentials",
            onClick: () => {
                formDirty = true;
                clearStoredCredentials = true;
                passwordInput.value = "";
                credentialsStatus.textContent =
                    "Stored credentials will be removed when you save settings.";
            },
            signal,
            size: "xs",
            variant: "danger",
        });
        clearCredsButton.dataset.syncAction = "clear-credentials";
        clearCredsButton.hidden = true;
        const passwordField = ui.components.createField(documentObject, {
            control: passwordInput,
            hint: "Write-only secret. Existing credentials are never read back into the UI.",
            label: "Password or app token",
        });

        const modeSelect = ui.components.createSelect(documentObject, {
            ariaLabel: "Sync trigger mode",
            onChange: (value) => {
                formDirty = true;
                intervalField.root.hidden = value !== "interval";
            },
            options: [
                { label: "Manual only", value: "manual" },
                { label: "Automatic interval", value: "interval" },
            ],
            signal,
            value: "manual",
        });
        modeSelect.dataset.syncField = "syncMode";
        const modeField = ui.components.createField(documentObject, {
            control: modeSelect,
            label: "Sync mode",
        });

        const intervalInput = ui.components.createInput(documentObject, {
            ariaLabel: "Sync interval in seconds",
            signal,
            type: "number",
            value: String(DEFAULT_SYNC_INTERVAL_SECONDS),
        });
        intervalInput.min = String(MIN_SYNC_INTERVAL_SECONDS);
        intervalInput.max = String(MAX_SYNC_INTERVAL_SECONDS);
        intervalInput.dataset.syncField = "syncIntervalSeconds";
        intervalInput.dataset.nomPlainInput = "true";
        intervalInput.addEventListener("input", markDirty, { signal });
        const intervalField = ui.components.createField(documentObject, {
            control: intervalInput,
            hint: `Interval in seconds (${MIN_SYNC_INTERVAL_SECONDS} to ${MAX_SYNC_INTERVAL_SECONDS}).`,
            label: "Sync interval (seconds)",
        });
        intervalField.root.hidden = true;

        const allowInsecureToggle = ui.components.createToggle(documentObject, {
            checked: false,
            description:
                "Permit plaintext HTTP strictly for local loopback or trusted private LAN endpoints.",
            label: "Allow insecure local HTTP",
            onChange: markDirty,
            signal,
        });

        const saveButton = ui.components.createButton(documentObject, {
            label: "Save configuration",
            onClick: () => void handleSaveConfig(),
            signal,
            size: "md",
            variant: "primary",
        });
        saveButton.dataset.syncAction = "save-config";

        const testButton = ui.components.createButton(documentObject, {
            label: "Test connection",
            onClick: () => void handleTestConnection(),
            signal,
            size: "md",
            variant: "default",
        });
        testButton.dataset.syncAction = "test-connection";

        const formActions = documentObject.createElement("div");
        formActions.className = "sync-settings-actions";
        formActions.append(saveButton, testButton, clearCredsButton);

        const cloudSyncWarningBanner = ui.components.createBanner(documentObject, {
            message:
                "Do not enable WebDAV sync on a vault folder already synced by OneDrive, Dropbox, iCloud, or Google Drive. Running two sync engines on the same folder causes duplicate conflict copies and data loss.",
            title: "Avoid parallel cloud folder sync",
            tone: "warn",
        });
        cloudSyncWarningBanner.dataset.syncWarning = "parallel-cloud-sync";

        const configSection = ui.components.createSection(documentObject, {
            actions: createSettingsScopeBadge(
                documentObject,
                ui,
                "vault_local",
                "This vault (local)"
            ),
            children: [
                cloudSyncWarningBanner,
                enabledToggle.root,
                urlField.root,
                basePathField.root,
                usernameField.root,
                passwordField.root,
                credentialsStatus,
                credentialWarningHost,
                modeField.root,
                intervalField.root,
                allowInsecureToggle.root,
                formActions,
            ],
            description: "Configure hardened WebDAV synchronization for the active vault.",
            title: "WebDAV server",
        });

        const tombstoneRetentionInput = ui.components.createInput(documentObject, {
            ariaLabel: "Tombstone retention (days)",
            signal,
            type: "number",
            value: String(DEFAULT_TOMBSTONE_RETENTION_DAYS),
        });
        tombstoneRetentionInput.min = String(MIN_TOMBSTONE_RETENTION_DAYS);
        tombstoneRetentionInput.max = String(MAX_TOMBSTONE_RETENTION_DAYS);
        tombstoneRetentionInput.step = "1";
        tombstoneRetentionInput.dataset.syncField = "tombstoneRetentionDays";
        tombstoneRetentionInput.dataset.nomPlainInput = "true";
        tombstoneRetentionInput.addEventListener(
            "input",
            () => {
                retentionDirty = true;
            },
            { signal }
        );
        const tombstoneRetentionField = ui.components.createField(documentObject, {
            control: tombstoneRetentionInput,
            hint: "Days deleted block tombstones are retained across synced devices (1 to 3650).",
            label: "Tombstone retention (days)",
        });

        const saveRetentionButton = ui.components.createButton(documentObject, {
            label: "Save retention",
            onClick: () => void handleSaveRetention(),
            signal,
            size: "md",
            variant: "default",
        });
        saveRetentionButton.dataset.syncAction = "save-tombstone-retention";

        const policyActions = documentObject.createElement("div");
        policyActions.className = "sync-settings-actions";
        policyActions.append(saveRetentionButton);

        const policySection = ui.components.createSection(documentObject, {
            actions: createSettingsScopeBadge(
                documentObject,
                ui,
                "vault_shared",
                "Synced with vault"
            ),
            children: [tombstoneRetentionField.root, policyActions],
            description: "Synchronization retention policy shared across synced devices for this vault.",
            title: "Vault sync policy",
        });

        root.append(statusSection.root, configSection.root, policySection.root);
        container.replaceChildren(root);

        dom = {
            allowInsecureToggle,
            basePathInput,
            clearCredsButton,
            credentialWarningHost,
            credentialsStatus,
            enabledToggle,
            feedbackHost,
            intervalField,
            intervalInput,
            lastErrorHost,
            modeSelect,
            passwordInput,
            reviewConflictsButton,
            saveButton,
            saveRetentionButton,
            statusBadge,
            statusSummary,
            syncNowButton,
            testButton,
            tombstoneRetentionInput,
            urlInput,
            usernameInput,
        };

        syncStatusDisplay(getStatus(), getConflictsCount());
        void refresh();

        return disposeMount;
    };

    const disposeMount = () => {
        configGeneration += 1;
        retentionGeneration += 1;
        retentionSaveGeneration += 1;
        retentionSaveInFlight = false;
        retentionDirty = false;
        saveGeneration += 1;
        saveInFlight = false;
        formDirty = false;
        clearStoredCredentials = false;
        if (mountAbort !== null) {
            mountAbort.abort();
            mountAbort = null;
        }
        if (dom?.passwordInput) {
            dom.passwordInput.value = "";
        }
        if (mountedContainer !== null) {
            mountedContainer.replaceChildren();
            mountedContainer = null;
        }
        dom = null;
    };

    return {
        dispose: disposeMount,
        mount,
        refresh,
        refreshTombstoneRetention,
        syncStatusDisplay,
    };
}

function createSettingsScopeBadge(documentObject, ui, bucket, label) {
    if (typeof ui?.components?.createBadge === "function") {
        return ui.components.createBadge(documentObject, {
            attrs: { "data-settings-scope-badge": bucket },
            className: "settings-scope-badge",
            label,
            tone: bucket === "vault_shared" ? "accent" : "neutral",
        });
    }
    const badge = documentObject.createElement("span");
    badge.className = "settings-scope-badge";
    badge.setAttribute("data-settings-scope-badge", bucket);
    badge.textContent = label;
    return badge;
}

/**
 * Emits a secret-free structured plugin log entry when the host log bridge is available.
 * @param {ShellPluginContext["log"] | null | undefined} log Optional plugin log API.
 * @param {"error" | "info" | "warn"} level Severity level.
 * @param {string} event Structured event name.
 * @param {Record<string, boolean | number | string | null>} fields Sanitized scalar metadata.
 */
function emitSyncLog(log, level, event, fields) {
    const sink = log?.[level];
    if (typeof sink === "function") {
        void Promise.resolve(sink.call(log, event, fields)).catch(() => {});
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

function normalizeRetentionDays(rawValue) {
    const numeric = typeof rawValue === "number" ? rawValue : Number(rawValue);
    if (!Number.isFinite(numeric)) {
        return DEFAULT_TOMBSTONE_RETENTION_DAYS;
    }
    const rounded = Math.trunc(numeric);
    return Math.max(MIN_TOMBSTONE_RETENTION_DAYS, Math.min(MAX_TOMBSTONE_RETENTION_DAYS, rounded));
}

function parseStrictRetentionDays(rawValue) {
    const trimmed = String(rawValue ?? "").trim();
    if (!INTEGER_DIGITS_PATTERN.test(trimmed)) {
        return null;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (
        !Number.isSafeInteger(parsed) ||
        parsed < MIN_TOMBSTONE_RETENTION_DAYS ||
        parsed > MAX_TOMBSTONE_RETENTION_DAYS
    ) {
        return null;
    }
    return parsed;
}
