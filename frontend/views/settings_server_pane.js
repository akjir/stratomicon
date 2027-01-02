// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Local API and MCP server controls pane controller for the Shell Settings modal.
 */

import { enhanceSwitchElement, syncSwitchDisabled } from "./switch_helpers.js";

/**
 * Creates the Local server settings pane controller with transport null checks, monotonic status
 * generation guards, per-control in-flight locks, and disposal guards.
 * @param {{ documentObject?: Document | null, elements: Record<string, any>, formatError: (error: unknown) => string, onNotify: (message: string, tone?: string) => void, state: Record<string, any> }} context Pane dependencies.
 * @returns {{ handleSaveServerBindAddress: () => Promise<void>, handleToggleEmbeddedServer: () => Promise<void>, handleToggleRemoteVaultSwitch: (enabled: boolean) => Promise<void>, handleToggleServerAutoStart: (enabled: boolean) => Promise<void>, refreshServerStatus: () => Promise<void>, renderServerControls: () => void }}
 */
export function createSettingsServerPaneController(context) {
    const { documentObject = null, elements, formatError, onNotify, state } = context;
    let activeMutations = 0;
    let savingAutoStart = false;
    let savingBindAddress = false;
    let savingRemoteVaultSwitch = false;
    let statusGeneration = 0;
    let togglingServer = false;

    enhanceSwitchElement(elements.serverAutoStartCheckbox);
    enhanceSwitchElement(elements.serverRemoteVaultSwitchCheckbox);

    const resolveActiveDocument = () =>
        documentObject ?? elements.serverBindInput?.ownerDocument ?? null;

    const resolveBindSubmitButton = () =>
        elements.serverBindForm?.querySelector?.('button[type="submit"]') ?? null;

    const renderServerControls = () => {
        if (state.disposed) {
            return;
        }
        const status = state.serverStatus;
        const available = Boolean(status && status.mode !== "unavailable");
        if (elements.serverUnavailableNote) {
            elements.serverUnavailableNote.hidden = available;
        }
        if (!elements.serverControlsSection) {
            return;
        }
        if (!available) {
            elements.serverControlsSection.hidden = true;
            return;
        }

        elements.serverControlsSection.hidden = false;
        const isRunning = status.state === "running";
        const isActiveBadge = isRunning || status.mode === "standalone";
        if (elements.serverStatusBadge) {
            elements.serverStatusBadge.textContent = formatServerStatusBadge(status, isRunning);
            elements.serverStatusBadge.className = isActiveBadge
                ? "skit-badge skit-badge-success pill"
                : "skit-badge pill";
            elements.serverStatusBadge.setAttribute(
                "data-status-tone",
                isActiveBadge ? "success" : "neutral"
            );
        }
        if (elements.serverToggleButton) {
            elements.serverToggleButton.hidden = status.mode !== "embedded";
            elements.serverToggleButton.disabled = togglingServer;
            elements.serverToggleButton.textContent = isRunning ? "Stop server" : "Start server";
            elements.serverToggleButton.className = isRunning
                ? "btn btn-danger btn-xs"
                : "btn btn-primary btn-xs";
        }
        if (elements.serverAutoStartCheckbox) {
            elements.serverAutoStartCheckbox.checked = Boolean(status.autoStart);
            syncSwitchDisabled(elements.serverAutoStartCheckbox, savingAutoStart);
        }
        if (elements.serverRemoteVaultSwitchRow) {
            elements.serverRemoteVaultSwitchRow.hidden = status.mode !== "embedded";
        }
        if (elements.serverRemoteVaultSwitchCheckbox) {
            elements.serverRemoteVaultSwitchCheckbox.checked = Boolean(
                status.allowRemoteVaultSwitch
            );
            syncSwitchDisabled(elements.serverRemoteVaultSwitchCheckbox, savingRemoteVaultSwitch);
        }
        const bindSubmitButton = resolveBindSubmitButton();
        if (bindSubmitButton) {
            bindSubmitButton.disabled = savingBindAddress;
        }
        if (
            elements.serverBindInput &&
            elements.serverBindInput.value.trim().length === 0 &&
            resolveActiveDocument()?.activeElement !== elements.serverBindInput
        ) {
            elements.serverBindInput.value = status.bindAddress || "127.0.0.1:3847";
        }
        if (elements.serverMcpUrlLabel) {
            if (isRunning && status.mcpUrl) {
                elements.serverMcpUrlLabel.textContent = `MCP endpoint: ${status.mcpUrl}`;
                elements.serverMcpUrlLabel.hidden = false;
            } else {
                elements.serverMcpUrlLabel.textContent = "";
                elements.serverMcpUrlLabel.hidden = true;
            }
        }
    };

    const refreshServerStatusInternal = async (allowDuringMutation) => {
        if (state.disposed) {
            return;
        }
        if (!allowDuringMutation && activeMutations > 0) {
            return;
        }
        if (typeof state.transport?.getServerStatus !== "function") {
            statusGeneration += 1;
            state.serverStatus = null;
            renderServerControls();
            return;
        }
        statusGeneration += 1;
        const requestGeneration = statusGeneration;
        try {
            const nextStatus = await state.transport.getServerStatus();
            if (
                state.disposed ||
                requestGeneration !== statusGeneration ||
                (!allowDuringMutation && activeMutations > 0)
            ) {
                return;
            }
            state.serverStatus = nextStatus;
            if (
                elements.serverBindInput &&
                state.serverStatus?.bindAddress &&
                resolveActiveDocument()?.activeElement !== elements.serverBindInput
            ) {
                elements.serverBindInput.value = state.serverStatus.bindAddress;
            }
        } catch {
            if (
                state.disposed ||
                requestGeneration !== statusGeneration ||
                (!allowDuringMutation && activeMutations > 0)
            ) {
                return;
            }
            state.serverStatus = null;
        }
        renderServerControls();
    };

    const refreshServerStatus = () => refreshServerStatusInternal(false);

    const handleToggleEmbeddedServer = async () => {
        if (
            state.disposed ||
            togglingServer ||
            !state.transport ||
            !state.serverStatus ||
            state.serverStatus.mode !== "embedded"
        ) {
            return;
        }
        const isRunning = state.serverStatus.state === "running";
        if (
            (isRunning && typeof state.transport.stopServer !== "function") ||
            (!isRunning && typeof state.transport.startServer !== "function")
        ) {
            return;
        }
        togglingServer = true;
        activeMutations += 1;
        statusGeneration += 1;
        if (elements.serverToggleButton) {
            elements.serverToggleButton.disabled = true;
        }
        try {
            const nextStatus = isRunning
                ? await state.transport.stopServer()
                : await state.transport.startServer();
            if (state.disposed) {
                return;
            }
            statusGeneration += 1;
            state.serverStatus = nextStatus;
            togglingServer = false;
            renderServerControls();
            onNotify(
                state.serverStatus.state === "running"
                    ? `Local API and MCP server started on ${state.serverStatus.listenAddress}.`
                    : "Local API and MCP server stopped.",
                "success"
            );
        } catch (error) {
            if (!state.disposed) {
                onNotify(formatError(error), "error");
            }
        } finally {
            togglingServer = false;
            activeMutations = Math.max(0, activeMutations - 1);
            if (!state.disposed) {
                renderServerControls();
            }
        }
    };

    const handleToggleServerAutoStart = async (enabled) => {
        if (
            state.disposed ||
            savingAutoStart ||
            typeof state.transport?.settingsSet !== "function"
        ) {
            return;
        }
        const targetEnabled = Boolean(enabled);
        const previousAutoStart = state.serverStatus ? Boolean(state.serverStatus.autoStart) : false;
        savingAutoStart = true;
        activeMutations += 1;
        statusGeneration += 1;
        if (state.serverStatus) {
            state.serverStatus = { ...state.serverStatus, autoStart: targetEnabled };
        }
        renderServerControls();
        try {
            await state.transport.settingsSet({
                bucket: "device",
                key: "auto_start",
                scope: { kind: "global", name: "server" },
                value: targetEnabled,
            });
            if (state.disposed) {
                return;
            }
            if (state.serverStatus) {
                state.serverStatus = { ...state.serverStatus, autoStart: targetEnabled };
            }
            savingAutoStart = false;
            activeMutations = Math.max(0, activeMutations - 1);
            if (activeMutations === 0) {
                await refreshServerStatusInternal(false);
            } else {
                renderServerControls();
            }
            if (state.disposed) {
                return;
            }
            onNotify(
                targetEnabled
                    ? "Enabled automatic server startup."
                    : "Disabled automatic server startup.",
                "success"
            );
        } catch (error) {
            if (state.disposed) {
                return;
            }
            if (state.serverStatus) {
                state.serverStatus = { ...state.serverStatus, autoStart: previousAutoStart };
            }
            savingAutoStart = false;
            activeMutations = Math.max(0, activeMutations - 1);
            onNotify(formatError(error), "error");
            if (activeMutations === 0) {
                await refreshServerStatusInternal(false);
            } else {
                renderServerControls();
            }
        } finally {
            if (savingAutoStart) {
                savingAutoStart = false;
                activeMutations = Math.max(0, activeMutations - 1);
                if (!state.disposed) {
                    renderServerControls();
                }
            }
        }
    };

    const handleToggleRemoteVaultSwitch = async (enabled) => {
        if (
            state.disposed ||
            savingRemoteVaultSwitch ||
            typeof state.transport?.settingsSet !== "function"
        ) {
            return;
        }
        const targetEnabled = Boolean(enabled);
        const previousAllowed = state.serverStatus
            ? Boolean(state.serverStatus.allowRemoteVaultSwitch)
            : false;
        savingRemoteVaultSwitch = true;
        activeMutations += 1;
        statusGeneration += 1;
        if (state.serverStatus) {
            state.serverStatus = {
                ...state.serverStatus,
                allowRemoteVaultSwitch: targetEnabled,
            };
        }
        renderServerControls();
        try {
            await state.transport.settingsSet({
                bucket: "device",
                key: "allow_remote_vault_switch",
                scope: { kind: "global", name: "server" },
                value: targetEnabled,
            });
            if (state.disposed) {
                return;
            }
            if (state.serverStatus) {
                state.serverStatus = {
                    ...state.serverStatus,
                    allowRemoteVaultSwitch: targetEnabled,
                };
            }
            savingRemoteVaultSwitch = false;
            activeMutations = Math.max(0, activeMutations - 1);
            if (activeMutations === 0) {
                await refreshServerStatusInternal(false);
            } else {
                renderServerControls();
            }
            if (state.disposed) {
                return;
            }
            onNotify(
                targetEnabled
                    ? "Enabled remote vault switching via HTTP and MCP."
                    : "Disabled remote vault switching via HTTP and MCP.",
                "success"
            );
        } catch (error) {
            if (state.disposed) {
                return;
            }
            if (state.serverStatus) {
                state.serverStatus = {
                    ...state.serverStatus,
                    allowRemoteVaultSwitch: previousAllowed,
                };
            }
            savingRemoteVaultSwitch = false;
            activeMutations = Math.max(0, activeMutations - 1);
            onNotify(formatError(error), "error");
            if (activeMutations === 0) {
                await refreshServerStatusInternal(false);
            } else {
                renderServerControls();
            }
        } finally {
            if (savingRemoteVaultSwitch) {
                savingRemoteVaultSwitch = false;
                activeMutations = Math.max(0, activeMutations - 1);
                if (!state.disposed) {
                    renderServerControls();
                }
            }
        }
    };

    const handleSaveServerBindAddress = async () => {
        if (
            state.disposed ||
            savingBindAddress ||
            !elements.serverBindInput ||
            typeof state.transport?.settingsSet !== "function"
        ) {
            return;
        }
        const candidate = elements.serverBindInput.value.trim();
        if (candidate.length === 0) {
            onNotify("Server bind address must not be empty.", "error");
            return;
        }
        savingBindAddress = true;
        activeMutations += 1;
        statusGeneration += 1;
        renderServerControls();
        try {
            await state.transport.settingsSet({
                bucket: "device",
                key: "bind_address",
                scope: { kind: "global", name: "server" },
                value: candidate,
            });
            if (state.disposed) {
                return;
            }
            if (state.serverStatus) {
                state.serverStatus = { ...state.serverStatus, bindAddress: candidate };
            }
            savingBindAddress = false;
            activeMutations = Math.max(0, activeMutations - 1);
            if (activeMutations === 0) {
                await refreshServerStatusInternal(false);
            } else {
                renderServerControls();
            }
            if (!state.disposed) {
                onNotify("Saved server bind address.", "success");
            }
        } catch (error) {
            savingBindAddress = false;
            activeMutations = Math.max(0, activeMutations - 1);
            if (!state.disposed) {
                renderServerControls();
                onNotify(formatError(error), "error");
            }
        } finally {
            if (savingBindAddress) {
                savingBindAddress = false;
                activeMutations = Math.max(0, activeMutations - 1);
                if (!state.disposed) {
                    renderServerControls();
                }
            }
        }
    };

    return {
        handleSaveServerBindAddress,
        handleToggleEmbeddedServer,
        handleToggleRemoteVaultSwitch,
        handleToggleServerAutoStart,
        refreshServerStatus,
        renderServerControls,
    };
}

/**
 * Formats the concise status badge text for embedded or standalone server modes.
 * @param {ServerStatus} status Current server lifecycle DTO.
 * @param {boolean} isRunning True when server state is `"running"`.
 * @returns {string}
 */
function formatServerStatusBadge(status, isRunning) {
    if (status.mode === "standalone") {
        return status.listenAddress ? `Standalone · ${status.listenAddress}` : "Standalone";
    }
    if (isRunning) {
        return status.listenAddress ? `Running · ${status.listenAddress}` : "Running";
    }
    return "Stopped";
}
