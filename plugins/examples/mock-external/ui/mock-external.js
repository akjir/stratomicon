// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Minimal external mock plugin demonstrating sandboxed iframe Tile Windows (`window_mode multi`),
 * in-iframe opt-in Window Shell drawers coordinated with the host window header, scoped config
 * persistence, plugin-attributed logging, and clean teardown.
 */

const MAX_PING_COUNT = 1_000_000;
const OPTION_PING_COUNT = "ping_count";
const PLUGIN_ID = "mock-external";
const SETTINGS_SECTION_ID = "mock-external-settings";
const SETTINGS_SECTION_ORDER = 50;
const SETTINGS_SECTION_TITLE = "Mock external";
const WINDOW_SLOT_ID = "mock-panel";

/**
 * Activates the minimal external mock plugin inside the Stratomicon Tile App Shell sandbox.
 * @param {any} context Host-supplied plugin activation context.
 * @returns {Promise<{ dispose: () => void }>}
 */
export async function activate(context) {
    const documentObject = context.documentObject ?? globalThis.document;
    const shell = context.shell;
    const pluginId = typeof context.plugin?.id === "string" ? context.plugin.id : PLUGIN_ID;
    const lifecycleController = new AbortController();
    /** @type {Array<() => void>} */
    const disposers = [];

    const state = {
        isRecordingPing: false,
        pingCount: 0,
        sectionRefs: null,
        windowRefs: new Set(),
    };

    const renderAllCounters = () => {
        const text = `Recorded test pings: ${state.pingCount}`;
        if (state.sectionRefs) {
            state.sectionRefs.counterText.textContent = text;
        }
        for (const windowRef of state.windowRefs) {
            windowRef.counterText.textContent = text;
        }
    };

    const setPingButtonsDisabled = (disabled) => {
        if (state.sectionRefs) {
            state.sectionRefs.pingButton.disabled = disabled;
        }
        for (const windowRef of state.windowRefs) {
            windowRef.pingButton.disabled = disabled;
        }
    };

    const loadPersistedPingCount = async () => {
        if (typeof context.config?.get !== "function") {
            return;
        }
        try {
            const storedValue = await context.config.get(
                { kind: "plugin", name: pluginId },
                OPTION_PING_COUNT
            );
            if (lifecycleController.signal.aborted) {
                return;
            }
            state.pingCount = normalizePingCount(storedValue);
            renderAllCounters();
        } catch {
            // Keep default counter when plugin configuration cannot be read yet.
        }
    };

    const handleRecordTestPing = async () => {
        if (lifecycleController.signal.aborted || state.isRecordingPing) {
            return;
        }
        state.isRecordingPing = true;
        setPingButtonsDisabled(true);
        const nextCount = Math.min(MAX_PING_COUNT, state.pingCount + 1);
        try {
            if (typeof context.config?.setOption === "function") {
                const updatedSection = await context.config.setOption(
                    OPTION_PING_COUNT,
                    nextCount
                );
                if (lifecycleController.signal.aborted) {
                    return;
                }
                const savedCount = updatedSection?.[OPTION_PING_COUNT];
                state.pingCount =
                    savedCount !== undefined ? normalizePingCount(savedCount) : nextCount;
            } else {
                state.pingCount = nextCount;
            }

            if (typeof context.log?.info === "function") {
                await context.log
                    .info(
                        "mock_external.ping",
                        { count: String(state.pingCount) },
                        "Recorded mock external plugin test ping."
                    )
                    .catch(() => {});
            }
            if (lifecycleController.signal.aborted) {
                return;
            }
            renderAllCounters();
            if (typeof shell?.notify === "function") {
                shell.notify("Recorded mock external plugin test ping.", "info");
            }
        } catch (error) {
            if (!lifecycleController.signal.aborted && typeof shell?.notify === "function") {
                shell.notify(formatErrorMessage(error), "error");
            }
        } finally {
            state.isRecordingPing = false;
            setPingButtonsDisabled(false);
        }
    };

    const mountSettingsSection = (container) => {
        const sectionController = new AbortController();
        const refs = buildCardDom(documentObject, {
            description:
                'Stores its test counter strictly in plugin "mock-external" config scope and emits PLUGIN:mock-external diagnostic events.',
            heading: "Mock external plugin is active.",
        });
        refs.pingButton.disabled = state.isRecordingPing;
        container.replaceChildren(refs.root);
        state.sectionRefs = refs;
        renderAllCounters();

        attachAbortableListener(
            refs.pingButton,
            "click",
            () => {
                void handleRecordTestPing();
            },
            sectionController.signal
        );

        return () => {
            sectionController.abort();
            state.sectionRefs = null;
            container.replaceChildren();
        };
    };

    const mountSandboxWindow = (windowContext) => {
        const { container, windowId, windowShell, workspaceId } = windowContext;
        const winController = new AbortController();
        const refs = buildCardDom(documentObject, {
            description:
                "Isolated external plugin running inside <iframe sandbox=\"allow-scripts\"> over authenticated plugin-bridge/1 RPC.",
            heading: `Mock sandbox (${windowId ?? "window"})`,
        });
        const badgeRow = documentObject.createElement("div");
        badgeRow.className = "mock-external-window-tools";

        const badgeButton = documentObject.createElement("button");
        badgeButton.type = "button";
        badgeButton.className = "btn btn-subtle btn-xs";
        badgeButton.textContent = "Toggle header badge";

        let badgeActive = false;
        attachAbortableListener(
            badgeButton,
            "click",
            () => {
                badgeActive = !badgeActive;
                windowShell?.setHeaderBadge?.(badgeActive ? "Sandboxed" : null, "info");
            },
            winController.signal
        );
        badgeRow.appendChild(badgeButton);
        refs.root.appendChild(badgeRow);

        const wrap = documentObject.createElement("div");
        wrap.className = "mock-external-window-surface";
        wrap.appendChild(refs.root);
        refs.pingButton.disabled = state.isRecordingPing;
        container.replaceChildren(wrap);
        state.windowRefs.add(refs);
        renderAllCounters();

        attachAbortableListener(
            refs.pingButton,
            "click",
            () => {
                void handleRecordTestPing();
            },
            winController.signal
        );

        let disposeDrawer = () => {};
        if (typeof windowShell?.registerDrawerView === "function") {
            disposeDrawer = windowShell.registerDrawerView("left", {
                icon: "plug",
                id: "sandbox-info",
                mount: (drawerContainer) => {
                    const info = documentObject.createElement("div");
                    info.className = "mock-external-drawer-info";

                    const heading = documentObject.createElement("strong");
                    heading.textContent = "Sandbox boundary";

                    const lines = [
                        `Plugin: ${pluginId}`,
                        `Window: ${windowId ?? "unknown"}`,
                        `Workspace: ${workspaceId ?? 1}`,
                        "Origin: opaque null",
                        "Transport: plugin-bridge/1",
                    ];
                    const list = documentObject.createElement("ul");
                    list.className = "mock-external-drawer-list";
                    for (const line of lines) {
                        const item = documentObject.createElement("li");
                        item.textContent = line;
                        list.appendChild(item);
                    }
                    info.append(heading, list);
                    drawerContainer.replaceChildren(info);
                    return () => drawerContainer.replaceChildren();
                },
                title: "Sandbox info",
            });
        }

        return () => {
            winController.abort();
            disposeDrawer();
            state.windowRefs.delete(refs);
            container.replaceChildren();
        };
    };

    if (typeof shell?.on === "function") {
        disposers.push(
            shell.on("core:config:changed", (envelope) => {
                const scope = envelope?.event?.scope ?? envelope?.scope ?? null;
                if (scope?.kind === "plugin" && scope?.name === pluginId) {
                    void loadPersistedPingCount();
                }
            })
        );
    }

    if (typeof shell?.registerWindowType === "function") {
        disposers.push(
            shell.registerWindowType({
                icon: "plug",
                id: WINDOW_SLOT_ID,
                mount: mountSandboxWindow,
                order: 60,
                title: "Mock sandbox",
                windowMode: "multi",
            })
        );
    }

    if (typeof shell?.registerSettingsSection === "function") {
        disposers.push(
            shell.registerSettingsSection({
                id: SETTINGS_SECTION_ID,
                mount: mountSettingsSection,
                onActivate: () => {
                    void loadPersistedPingCount();
                },
                order: SETTINGS_SECTION_ORDER,
                title: SETTINGS_SECTION_TITLE,
            })
        );
    }

    await loadPersistedPingCount();
    if (!lifecycleController.signal.aborted && typeof context.log?.info === "function") {
        await context.log
            .info("mock_external.activated", { plugin_id: pluginId }, "Mock external plugin activated.")
            .catch(() => {});
    }

    return {
        dispose() {
            lifecycleController.abort();
            state.sectionRefs = null;
            state.windowRefs.clear();
            for (const disposeRegistration of disposers) {
                if (typeof disposeRegistration === "function") {
                    disposeRegistration();
                }
            }
            disposers.length = 0;
        },
    };
}

function attachAbortableListener(target, eventName, handler, signal) {
    if (!target || typeof target.addEventListener !== "function" || signal.aborted) {
        return;
    }
    target.addEventListener(eventName, handler);
    signal.addEventListener(
        "abort",
        () => {
            if (typeof target.removeEventListener === "function") {
                target.removeEventListener(eventName, handler);
            }
        },
        { once: true }
    );
}

function buildCardDom(documentObject, spec) {
    const root = documentObject.createElement("div");
    root.className = "mock-external-card";
    root.setAttribute("data-mock-external-panel", "true");

    const statusHeading = documentObject.createElement("div");
    statusHeading.className = "mock-external-status";
    statusHeading.textContent = spec.heading;

    const description = documentObject.createElement("p");
    description.className = "muted-note mock-external-description";
    description.textContent = spec.description;

    const footer = documentObject.createElement("div");
    footer.className = "mock-external-actions";

    const counterText = documentObject.createElement("span");
    counterText.className = "mock-external-counter";
    counterText.setAttribute("data-mock-external-counter", "true");
    counterText.textContent = "Recorded test pings: 0";

    const pingButton = documentObject.createElement("button");
    pingButton.type = "button";
    pingButton.className = "btn btn-primary btn-xs";
    pingButton.setAttribute("data-action", "mock-external-ping");
    pingButton.textContent = "Record test ping";

    footer.append(counterText, pingButton);
    root.append(statusHeading, description, footer);

    return { counterText, pingButton, root };
}

function formatErrorMessage(error) {
    if (error instanceof Error && error.message.length > 0) {
        return error.message;
    }
    return "Mock external plugin operation failed.";
}

function normalizePingCount(rawValue) {
    if (typeof rawValue !== "number" || !Number.isSafeInteger(rawValue) || rawValue < 0) {
        return 0;
    }
    return Math.min(MAX_PING_COUNT, rawValue);
}
