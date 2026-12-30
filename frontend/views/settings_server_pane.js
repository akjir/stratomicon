// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Local API and MCP server controls pane controller for the Shell Settings modal.
 */

/**
 * Creates the Local server settings pane controller with transport null checks and disposal guards.
 * @param {{ documentObject?: Document | null, elements: Record<string, any>, formatError: (error: unknown) => string, onNotify: (message: string, tone?: string) => void, state: Record<string, any> }} context Pane dependencies.
 * @returns {{ handleSaveServerBindAddress: () => Promise<void>, handleToggleEmbeddedServer: () => Promise<void>, handleToggleRemoteVaultSwitch: (enabled: boolean) => Promise<void>, handleToggleServerAutoStart: (enabled: boolean) => Promise<void>, refreshServerStatus: () => Promise<void>, renderServerControls: () => void }}
 */
export function createSettingsServerPaneController(context) {
    const { documentObject = null, elements, formatError, onNotify, state } = context;
    let togglingServer = false;

    const resolveActiveDocument = () =>
        documentObject ?? elements.serverBindInput?.ownerDocument ?? null;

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
        if (elements.serverStatusBadge) {
            elements.serverStatusBadge.textContent = formatServerStatusBadge(status, isRunning);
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
        }
        if (elements.serverRemoteVaultSwitchRow) {
            elements.serverRemoteVaultSwitchRow.hidden = status.mode !== "embedded";
        }
        if (elements.serverRemoteVaultSwitchCheckbox) {
            elements.serverRemoteVaultSwitchCheckbox.checked = Boolean(
                status.allowRemoteVaultSwitch
            );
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

    const refreshServerStatus = async () => {
        if (state.disposed) {
            return;
        }
        if (typeof state.transport?.getServerStatus !== "function") {
            state.serverStatus = null;
            renderServerControls();
            return;
        }
        try {
            const nextStatus = await state.transport.getServerStatus();
            if (state.disposed) {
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
            if (state.disposed) {
                return;
            }
            state.serverStatus = null;
        }
        renderServerControls();
    };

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
            if (!state.disposed && elements.serverToggleButton) {
                elements.serverToggleButton.disabled = false;
            }
        }
    };

    const handleToggleServerAutoStart = async (enabled) => {
        if (state.disposed || typeof state.transport?.settingsSet !== "function") {
            return;
        }
        try {
            await state.transport.settingsSet({
                bucket: "device",
                key: "auto_start",
                scope: { kind: "global", name: "server" },
                value: Boolean(enabled),
            });
            if (state.disposed) {
                return;
            }
            await refreshServerStatus();
            if (state.disposed) {
                return;
            }
            onNotify(
                enabled
                    ? "Enabled automatic server startup."
                    : "Disabled automatic server startup.",
                "success"
            );
        } catch (error) {
            if (state.disposed) {
                return;
            }
            onNotify(formatError(error), "error");
            await refreshServerStatus();
        }
    };

    const handleToggleRemoteVaultSwitch = async (enabled) => {
        if (state.disposed || typeof state.transport?.settingsSet !== "function") {
            return;
        }
        try {
            await state.transport.settingsSet({
                bucket: "device",
                key: "allow_remote_vault_switch",
                scope: { kind: "global", name: "server" },
                value: Boolean(enabled),
            });
            if (state.disposed) {
                return;
            }
            await refreshServerStatus();
            if (state.disposed) {
                return;
            }
            onNotify(
                enabled
                    ? "Enabled remote vault switching via HTTP and MCP."
                    : "Disabled remote vault switching via HTTP and MCP.",
                "success"
            );
        } catch (error) {
            if (state.disposed) {
                return;
            }
            onNotify(formatError(error), "error");
            await refreshServerStatus();
        }
    };

    const handleSaveServerBindAddress = async () => {
        if (
            state.disposed ||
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
            await refreshServerStatus();
            if (!state.disposed) {
                onNotify("Saved server bind address.", "success");
            }
        } catch (error) {
            if (!state.disposed) {
                onNotify(formatError(error), "error");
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
