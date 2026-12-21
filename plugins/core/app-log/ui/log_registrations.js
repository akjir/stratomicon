// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shell slot registrations (bottom ribbon button, Diagnostics settings section,
 * Diagnostic logs viewport, and session-state provider) for the core `app-log` plugin.
 */

export const APP_LOG_VIEWPORT_ID = "app-log:log-viewer";

/**
 * Creates a lifecycle controller managing the conditional bottom ribbon action for `app-log`.
 * @param {ShellPluginApi} shell Host shell API.
 * @param {string} viewportId Registered log viewer viewport ID.
 * @returns {{ ensureMounted: (shouldMount: boolean) => void, unmount: () => void }}
 */
export function createRibbonActionController(shell, viewportId) {
    /** @type {(() => void) | null} */
    let ribbonDisposer = null;

    const unmount = () => {
        if (typeof ribbonDisposer === "function") {
            ribbonDisposer();
            ribbonDisposer = null;
        }
    };

    const ensureMounted = (shouldMount) => {
        if (!shouldMount) {
            unmount();
            return;
        }
        if (ribbonDisposer !== null) {
            return;
        }
        if (typeof shell.registerRibbonAction === "function") {
            ribbonDisposer = shell.registerRibbonAction({
                elementId: "ribbon-log-button",
                icon: "logs",
                id: "app-log:logs",
                isActive: () => shell.getActiveViewportId() === viewportId,
                onClick: () => {
                    shell.activateViewport(viewportId);
                },
                order: 10,
                placement: "bottom",
                title: "Diagnostic logs",
                tooltip: "Diagnostic logs",
            });
        }
    };

    return { ensureMounted, unmount };
}

/**
 * Registers the Diagnostics settings pane, Diagnostic logs viewport, and filter state provider,
 * returning a single disposer that tears down both registrations and any mounted views.
 * @param {{ context: ShellPluginContext, isLoggingEnabled: () => boolean, onActivateSettings: () => void, settingsController: { mount: (container: HTMLElement) => () => void }, viewerController: { applyFilterState: (saved: { data: unknown, version: number }) => boolean, getFilterState: () => Record<string, unknown>, mount: (container: HTMLElement) => () => void, resetFilterState: () => void }, viewportId: string }} options Registration dependencies.
 * @returns {() => void}
 */
export function registerAppLogSlots(options) {
    const { context, settingsController, viewerController, viewportId } = options;
    const shell = context.shell;
    /** @type {Array<() => void>} */
    const slotDisposers = [];
    const trackedSettingsMount = createTrackedMountTracker((container) =>
        settingsController.mount(container)
    );
    const trackedViewportMount = createTrackedMountTracker((container) =>
        viewerController.mount(container)
    );

    if (typeof shell.registerSettingsSection === "function") {
        slotDisposers.push(
            shell.registerSettingsSection({
                id: "diagnostics",
                mount: trackedSettingsMount.mount,
                onActivate: options.onActivateSettings,
                order: 10,
                paneElementId: "settings-pane-diagnostics",
                tabElementId: "settings-tab-diagnostics",
                title: "Diagnostics",
            })
        );
    }

    slotDisposers.push(
        shell.registerViewport({
            canRestore: options.isLoggingEnabled,
            default: false,
            id: viewportId,
            mount: ({ container }) => trackedViewportMount.mount(container),
            order: 90,
            splittable: false,
            tabs: false,
            title: "Diagnostic logs",
        })
    );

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

    return () => {
        for (const dispose of slotDisposers) {
            if (typeof dispose === "function") {
                dispose();
            }
        }
        slotDisposers.length = 0;
        trackedViewportMount.unmountActive();
        trackedSettingsMount.unmountActive();
    };
}

/**
 * Wraps a container mount function so the latest mounted view is cleanly torn down on plugin unload.
 * @param {(container: HTMLElement) => (() => void)} mountView Raw controller mount callback.
 * @returns {{ mount: (container: HTMLElement) => () => void, unmountActive: () => void }}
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

    const mount = (container) => {
        unmountActive();
        const rawUnmount = mountView(container);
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
