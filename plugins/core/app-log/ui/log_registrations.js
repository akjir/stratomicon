// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Tile App Shell slot registrations (Diagnostics settings section, single-window Diagnostic logs
 * window type with conditional bottom Ribbon visibility, and session-state provider) for `app-log`.
 */

export const APP_LOG_WINDOW_TYPE_ID = "app-log:log-viewer";

/**
 * Registers the Diagnostics settings pane, single-window Diagnostic logs type, and filter state
 * provider, returning a single disposer that tears down all registrations and mounted views.
 * @param {{ context: ShellPluginContext, isLoggingEnabled: () => boolean, onActivateSettings: () => void, settingsController: { mount: (container: HTMLElement) => () => void }, viewerController: { applyFilterState: (saved: { data: unknown, version: number }) => boolean, getFilterState: () => Record<string, unknown>, mount: (windowContext: Readonly<WindowMountContext>) => () => void, resetFilterState: () => void }, windowTypeId: string }} options Registration dependencies.
 * @returns {() => void}
 */
export function registerAppLogSlots(options) {
    const { context, settingsController, viewerController, windowTypeId } = options;
    const shell = context.shell;
    /** @type {Array<() => void>} */
    const slotDisposers = [];
    const trackedSettingsMount = createTrackedMountTracker((container) =>
        settingsController.mount(container)
    );
    const trackedWindowMount = createTrackedMountTracker((windowContext) =>
        viewerController.mount(windowContext)
    );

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

    slotDisposers.push(
        shell.registerWindowType({
            canRestore: options.isLoggingEnabled,
            default: false,
            description: "Live diagnostic console for core subsystems and plugins.",
            icon: "logs",
            id: windowTypeId,
            minHeight: 240,
            minWidth: 360,
            mount: trackedWindowMount.mount,
            order: 90,
            placement: "bottom",
            ribbonVisible: options.isLoggingEnabled,
            title: "Diagnostic logs",
            windowMode: "single",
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
        trackedWindowMount.unmountActive();
        trackedSettingsMount.unmountActive();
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
