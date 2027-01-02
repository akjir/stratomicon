// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Tile App Shell slot registrations (Diagnostics settings section, conditional Top Bar
 * error/crash alert status pill, single-window Diagnostic logs type with mobileLabel, and
 * session-state provider) for `app-log` (`0.10.0`).
 */

export const APP_LOG_WINDOW_TYPE_ID = "app-log:log-viewer";

/**
 * Registers the Diagnostics settings pane, conditional Top Bar alert pill, single-window
 * Diagnostic logs type, and filter state provider, returning a handle to sync the alert pill
 * and dispose all registrations and mounted views.
 * @param {{
 *   context: ShellPluginContext,
 *   documentObject: Document,
 *   getAlertCounts: () => { crashCount: number, errorCount: number, warningCount: number },
 *   isLoggingEnabled: () => boolean,
 *   onActivateSettings: () => void,
 *   onAlertsMounted?: () => void,
 *   onAlertsUnmounted?: () => void,
 *   onCopyDiagnosticReport?: () => Promise<void> | void,
 *   onInsertMarker?: () => Promise<boolean> | void,
 *   onOpenErrorAlerts: () => void,
 *   settingsController: { mount: (container: HTMLElement) => () => void },
 *   viewerController: {
 *     applyFilterState: (saved: { data: unknown, version: number }) => boolean,
 *     getFilterState: () => Record<string, unknown>,
 *     mount: (windowContext: Readonly<WindowMountContext>) => () => void,
 *     resetFilterState: () => void,
 *   },
 *   windowTypeId: string,
 * }} options Registration dependencies.
 * @returns {{ dispose: () => void, syncAlertPill: () => void }}
 */
export function registerAppLogSlots(options) {
    const { context, documentObject, settingsController, viewerController, windowTypeId } = options;
    const shell = context.shell;
    /** @type {Array<() => void>} */
    const slotDisposers = [];
    /** @type {HTMLButtonElement | null} */
    let alertPillButton = null;

    const trackedSettingsMount = createTrackedMountTracker((container) =>
        settingsController.mount(container)
    );
    const trackedWindowMount = createTrackedMountTracker((windowContext) =>
        viewerController.mount(windowContext)
    );

    const syncAlertPill = () => {
        if (!alertPillButton) {
            return;
        }
        if (!options.isLoggingEnabled()) {
            alertPillButton.hidden = true;
            alertPillButton.textContent = "";
            alertPillButton.dataset.logTone = "idle";
            return;
        }
        const counts = options.getAlertCounts();
        const crashCount = Number(counts?.crashCount ?? 0);
        const errorCount = Number(counts?.errorCount ?? 0);
        if (crashCount > 0) {
            const label = crashCount === 1 ? "1 crash" : `${crashCount} crashes`;
            alertPillButton.hidden = false;
            alertPillButton.dataset.logTone = "crash";
            alertPillButton.textContent = label;
            alertPillButton.title = `Open diagnostic logs (${label})`;
            alertPillButton.setAttribute("aria-label", `Open diagnostic logs, ${label}`);
            return;
        }
        if (errorCount > 0) {
            const label = errorCount === 1 ? "1 error" : `${errorCount} errors`;
            alertPillButton.hidden = false;
            alertPillButton.dataset.logTone = "error";
            alertPillButton.textContent = label;
            alertPillButton.title = `Open diagnostic logs (${label})`;
            alertPillButton.setAttribute("aria-label", `Open diagnostic logs, ${label}`);
            return;
        }
        alertPillButton.hidden = true;
        alertPillButton.textContent = "";
        alertPillButton.dataset.logTone = "idle";
    };

    if (typeof shell.registerSettingsSection === "function") {
        slotDisposers.push(
            shell.registerSettingsSection({
                id: "diagnostics",
                mount: trackedSettingsMount.mount,
                onActivate: options.onActivateSettings,
                order: 10,
                title: "Diagnostics",
            })
        );
    }

    if (typeof shell.registerTopBarStatusItem === "function") {
        slotDisposers.push(
            shell.registerTopBarStatusItem({
                id: "log-alerts",
                mount(container) {
                    const button = documentObject.createElement("button");
                    button.type = "button";
                    button.id = "log-alerts-status-button";
                    button.className = "btn btn-xs log-alerts-pill";
                    button.hidden = true;
                    button.dataset.logTone = "idle";
                    const handleClick = () => options.onOpenErrorAlerts();
                    button.addEventListener("click", handleClick);
                    container.replaceChildren(button);
                    alertPillButton = button;
                    syncAlertPill();
                    options.onAlertsMounted?.();
                    return () => {
                        options.onAlertsUnmounted?.();
                        button.removeEventListener("click", handleClick);
                        if (alertPillButton === button) {
                            alertPillButton = null;
                        }
                        container.replaceChildren();
                    };
                },
                order: 20,
            })
        );
    }

    slotDisposers.push(
        shell.mountWindowSlot(windowTypeId, {
            canRestore: options.isLoggingEnabled,
            mobileLabel: "Logs",
            mount: trackedWindowMount.mount,
            ribbonVisible: options.isLoggingEnabled,
        })
    );

    if (typeof shell.registerCommand === "function") {
        slotDisposers.push(
            shell.registerCommand({
                category: "Diagnostics",
                id: "app-log:open",
                keywords: ["logs", "console", "diagnostics", "errors"],
                run: () => {
                    if (options.isLoggingEnabled()) {
                        shell.spawnWindow(windowTypeId);
                    } else {
                        shell.notify(
                            "Diagnostic logging is disabled. Enable it in Settings -> Diagnostics.",
                            "info"
                        );
                    }
                },
                title: "Open diagnostic logs",
            }),
            shell.registerCommand({
                category: "Diagnostics",
                id: "app-log:insert-marker",
                keywords: ["log", "marker", "reproduce", "divider"],
                run: () => {
                    void options.onInsertMarker?.();
                },
                title: "Insert diagnostic marker",
            }),
            shell.registerCommand({
                category: "Diagnostics",
                id: "app-log:copy-report",
                keywords: ["log", "report", "support", "bundle", "diagnostics"],
                run: () => {
                    if (options.isLoggingEnabled()) {
                        return options.onCopyDiagnosticReport?.();
                    }
                    shell.notify(
                        "Diagnostic logging is disabled. Enable it in Settings -> Diagnostics.",
                        "info"
                    );
                    return undefined;
                },
                title: "Copy diagnostic report",
            })
        );
    }

    if (typeof shell.registerAction === "function") {
        slotDisposers.push(
            shell.registerAction({
                category: "Diagnostics",
                contexts: ["log-entry"],
                icon: "copy",
                id: "app-log:copy-selected",
                menuGroup: "clipboard",
                menuOrder: 5,
                resolveLabel: (actionContext) => {
                    const count = Number(actionContext?.data?.selectedCount ?? 0);
                    return count > 1 ? `Copy selected (${count} lines)` : "Copy selected";
                },
                run: (actionContext) => {
                    actionContext?.ownerData?.copySelected?.();
                },
                shortLabel: "Copy selected",
                title: "Copy selected lines",
                when: (actionContext) =>
                    typeof actionContext?.ownerData?.copySelected === "function",
            }),
            shell.registerAction({
                category: "Diagnostics",
                contexts: ["log-entry"],
                icon: "copy",
                id: "app-log:copy-selected-jsonl",
                menuGroup: "clipboard",
                menuOrder: 6,
                run: (actionContext) => {
                    actionContext?.ownerData?.copySelectedJsonl?.();
                },
                shortLabel: "Copy JSONL",
                title: "Copy selected as JSONL",
                when: (actionContext) =>
                    typeof actionContext?.ownerData?.copySelectedJsonl === "function",
            }),
            shell.registerAction({
                category: "Diagnostics",
                contexts: ["log-entry"],
                icon: "eye",
                id: "app-log:inspect-event",
                menuGroup: "open",
                menuOrder: 10,
                run: (actionContext) => {
                    actionContext?.ownerData?.inspectEvent?.();
                },
                shortLabel: "Inspect",
                title: "Inspect event",
                when: (actionContext) =>
                    typeof actionContext?.ownerData?.inspectEvent === "function",
            }),
            shell.registerAction({
                category: "Diagnostics",
                contexts: ["log-entry"],
                icon: "copy",
                id: "app-log:copy-line",
                menuGroup: "clipboard",
                menuOrder: 10,
                run: (actionContext) => {
                    actionContext?.ownerData?.copyLine?.();
                },
                shortLabel: "Copy line",
                title: "Copy line",
                when: (actionContext) =>
                    typeof actionContext?.ownerData?.copyLine === "function",
            }),
            shell.registerAction({
                category: "Diagnostics",
                contexts: ["log-entry"],
                icon: "copy",
                id: "app-log:copy-json",
                menuGroup: "clipboard",
                menuOrder: 20,
                run: (actionContext) => {
                    actionContext?.ownerData?.copyJson?.();
                },
                shortLabel: "Copy JSON",
                title: "Copy JSON",
                when: (actionContext) =>
                    typeof actionContext?.ownerData?.copyJson === "function",
            }),
            shell.registerAction({
                category: "Diagnostics",
                contexts: ["log-entry"],
                icon: "search",
                id: "app-log:only-show-source",
                menuGroup: "view",
                menuOrder: 10,
                resolveLabel: (actionContext) =>
                    typeof actionContext?.data?.sourceLabel === "string" &&
                    actionContext.data.sourceLabel.length > 0
                        ? `Only show ${actionContext.data.sourceLabel}`
                        : "Only show source",
                run: (actionContext) => {
                    actionContext?.ownerData?.onlyShowSource?.();
                },
                shortLabel: "Only source",
                title: "Only show source",
                when: (actionContext) =>
                    typeof actionContext?.ownerData?.onlyShowSource === "function",
            }),
            shell.registerAction({
                category: "Diagnostics",
                contexts: ["log-entry"],
                icon: "eye-off",
                id: "app-log:hide-source",
                menuGroup: "view",
                menuOrder: 20,
                resolveLabel: (actionContext) =>
                    typeof actionContext?.data?.sourceLabel === "string" &&
                    actionContext.data.sourceLabel.length > 0
                        ? `Hide ${actionContext.data.sourceLabel}`
                        : "Hide source",
                run: (actionContext) => {
                    actionContext?.ownerData?.hideSource?.();
                },
                shortLabel: "Hide source",
                title: "Hide source",
                when: (actionContext) =>
                    typeof actionContext?.ownerData?.hideSource === "function",
            }),
            shell.registerAction({
                category: "Diagnostics",
                contexts: ["log-entry"],
                icon: "search",
                id: "app-log:filter-level",
                menuGroup: "view",
                menuOrder: 5,
                resolveLabel: (actionContext) =>
                    typeof actionContext?.data?.levelLabel === "string" &&
                    actionContext.data.levelLabel.length > 0
                        ? `Show ${actionContext.data.levelLabel}+ only`
                        : "Show level+ only",
                run: (actionContext) => {
                    actionContext?.ownerData?.filterLevel?.();
                },
                shortLabel: "Level+",
                title: "Filter by minimum level",
                when: (actionContext) =>
                    typeof actionContext?.ownerData?.filterLevel === "function",
            }),
            shell.registerAction({
                category: "Diagnostics",
                contexts: ["log-entry"],
                icon: "search",
                id: "app-log:filter-event",
                menuGroup: "view",
                menuOrder: 30,
                resolveLabel: (actionContext) =>
                    typeof actionContext?.data?.event === "string" &&
                    actionContext.data.event.length > 0
                        ? `Filter event: ${actionContext.data.event}`
                        : "Filter event",
                run: (actionContext) => {
                    actionContext?.ownerData?.filterEvent?.();
                },
                shortLabel: "Filter event",
                title: "Filter event",
                when: (actionContext) =>
                    typeof actionContext?.ownerData?.filterEvent === "function",
            })
        );
    }

    if (typeof context.state?.registerProvider === "function") {
        slotDisposers.push(
            context.state.registerProvider({
                capture: () => viewerController.getFilterState(),
                resetToDefault: () => viewerController.resetFilterState(),
                restore: (saved) => viewerController.applyFilterState(saved),
                version: 1,
            })
        );
    }

    return {
        dispose() {
            for (const dispose of slotDisposers) {
                if (typeof dispose === "function") {
                    dispose();
                }
            }
            slotDisposers.length = 0;
            alertPillButton = null;
            trackedWindowMount.unmountActive();
            trackedSettingsMount.unmountActive();
        },
        syncAlertPill,
    };
}

/**
 * Wraps a mount callback so the latest mounted view is cleanly torn down on plugin unload.
 * @template T
 * @param {(mountArg: T) => (() => void)} mountView Raw controller mount callback.
 * @returns {{ mount: (mountArg: T) => () => void, unmountActive: () => void }}
 */
function createTrackedMountTracker(mountView) {
    /** @type {(() => void) | null} */
    let activeUnmount = null;

    const unmountActive = () => {
        if (typeof activeUnmount === "function") {
            const cleanup = activeUnmount;
            activeUnmount = null;
            cleanup();
        }
    };

    const mount = (mountArg) => {
        unmountActive();
        const rawUnmount = mountView(mountArg);
        let disposed = false;
        const cleanup = () => {
            if (disposed) {
                return;
            }
            disposed = true;
            if (activeUnmount === cleanup) {
                activeUnmount = null;
            }
            if (typeof rawUnmount === "function") {
                rawUnmount();
            }
        };
        activeUnmount = cleanup;
        return cleanup;
    };

    return { mount, unmountActive };
}
