// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Minimal external mock plugin demonstrating sandboxed iframe Tile Windows (`window_mode multi`),
 * in-iframe opt-in Window Shell drawers coordinated with the host window header, scoped settings
 * persistence, plugin-attributed logging, and clean teardown.
 */

const MAX_PING_COUNT = 1_000_000;
const OPTION_PING_COUNT = "ping_count";
const PLUGIN_ID = "mock-external";
const SETTINGS_SECTION_ID = "mock-external-settings";
const SETTINGS_SECTION_ORDER = 50;
const SETTINGS_SECTION_TITLE = "Mock external";
const STORAGE_BUCKET = "vault_shared";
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
    const scope = createScope(context.ui, context.signal ?? null);

    const state = {
        isRecordingPing: false,
        pingCount: 0,
        sectionRefs: null,
        windowRefs: new Set(),
    };
    scope.add(() => {
        state.sectionRefs = null;
        state.windowRefs.clear();
    });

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
        if (typeof context.settings?.get !== "function") {
            return;
        }
        try {
            const storedValue = await context.settings.get(OPTION_PING_COUNT);
            if (!scope.isAlive()) {
                return;
            }
            state.pingCount = normalizePingCount(storedValue);
            renderAllCounters();
        } catch {
            // Keep default counter when plugin settings cannot be read yet.
        }
    };

    const handleRecordTestPing = async () => {
        if (!scope.isAlive() || state.isRecordingPing) {
            return;
        }
        state.isRecordingPing = true;
        setPingButtonsDisabled(true);
        const nextCount = Math.min(MAX_PING_COUNT, state.pingCount + 1);
        try {
            if (typeof context.settings?.set === "function") {
                const snapshot = await context.settings.set(OPTION_PING_COUNT, nextCount, {
                    bucket: STORAGE_BUCKET,
                });
                if (!scope.isAlive()) {
                    return;
                }
                const savedCount =
                    snapshot?.effectiveEntries?.[OPTION_PING_COUNT] ??
                    snapshot?.bucketEntries?.[OPTION_PING_COUNT];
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
            if (!scope.isAlive()) {
                return;
            }
            renderAllCounters();
            if (typeof shell?.notify === "function") {
                shell.notify("Recorded mock external plugin test ping.", "info");
            }
        } catch (error) {
            if (scope.isAlive() && typeof shell?.notify === "function") {
                shell.notify(formatErrorMessage(error), "error");
            }
        } finally {
            state.isRecordingPing = false;
            setPingButtonsDisabled(false);
        }
    };

    const mountSettingsSection = (container) => {
        const sectionScope = createScope(context.ui, scope.signal);
        const refs = buildCardDom(documentObject, {
            description:
                'Stores its test counter strictly in plugin "mock-external" settings scope and emits PLUGIN:mock-external diagnostic events.',
            heading: "Mock external plugin is active.",
        });
        refs.pingButton.disabled = state.isRecordingPing;
        container.replaceChildren(refs.root);
        state.sectionRefs = refs;
        renderAllCounters();

        sectionScope.on(refs.pingButton, "click", () => {
            void handleRecordTestPing();
        });
        sectionScope.add(() => {
            if (state.sectionRefs === refs) {
                state.sectionRefs = null;
            }
            container.replaceChildren();
        });

        return () => sectionScope.dispose();
    };

    const mountSandboxWindow = (windowContext) => {
        const { container, signal, windowId, windowShell, workspaceId } = windowContext;
        const winScope = createScope(context.ui, signal ?? scope.signal);
        const refs = buildCardDom(documentObject, {
            description:
                'Isolated external plugin running inside <iframe sandbox="allow-scripts"> over authenticated plugin-bridge/1 RPC.',
            heading: `Mock sandbox (${windowId ?? "window"})`,
        });
        const badgeRow = documentObject.createElement("div");
        badgeRow.className = "mock-external-window-tools";

        const badgeButton = documentObject.createElement("button");
        badgeButton.type = "button";
        badgeButton.className = "btn btn-xs";
        badgeButton.textContent = "Toggle header badge";

        let badgeActive = false;
        winScope.on(badgeButton, "click", () => {
            badgeActive = !badgeActive;
            windowShell?.setHeaderBadge?.(badgeActive ? "Sandboxed" : null, "info");
        });
        badgeRow.appendChild(badgeButton);
        refs.root.appendChild(badgeRow);

        const wrap = documentObject.createElement("div");
        wrap.className = "mock-external-window-surface";
        wrap.appendChild(refs.root);
        refs.pingButton.disabled = state.isRecordingPing;
        container.replaceChildren(wrap);
        state.windowRefs.add(refs);
        renderAllCounters();

        winScope.on(refs.pingButton, "click", () => {
            void handleRecordTestPing();
        });

        if (typeof context.ui?.dom?.observeTileVisibility === "function") {
            const visibility = context.ui.dom.observeTileVisibility(container, {
                onRestore: () => {
                    wrap.setAttribute("data-tile-trimmed", "false");
                },
                onTrim: () => {
                    wrap.setAttribute("data-tile-trimmed", "true");
                },
                onVisibilityChange: (visible) => {
                    wrap.setAttribute("data-tile-visible", visible ? "true" : "false");
                },
                signal: winScope.signal,
            });
            winScope.add(() => visibility.dispose());
        }

        if (typeof windowShell?.registerDrawerView === "function") {
            winScope.add(
                windowShell.registerDrawerView("left", {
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
                })
            );
        }

        winScope.add(() => {
            state.windowRefs.delete(refs);
            container.replaceChildren();
        });

        return () => winScope.dispose();
    };

    if (typeof context.settings?.watch === "function") {
        scope.add(
            context.settings.watch(
                () => {
                    if (scope.isAlive()) {
                        void loadPersistedPingCount();
                    }
                },
                { keys: [OPTION_PING_COUNT] }
            )
        );
    } else if (typeof shell?.on === "function") {
        scope.add(
            shell.on("core:settings:changed", (envelope) => {
                const changedScope = envelope?.event?.scope ?? envelope?.scope ?? null;
                if (changedScope?.kind === "plugin" && changedScope?.name === pluginId) {
                    void loadPersistedPingCount();
                }
            })
        );
    }

    if (typeof shell?.mountWindowSlot === "function") {
        scope.add(shell.mountWindowSlot(WINDOW_SLOT_ID, mountSandboxWindow));
    }

    if (typeof shell?.registerSettingsSection === "function") {
        scope.add(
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
    if (scope.isAlive() && typeof context.log?.info === "function") {
        await context.log
            .info("mock_external.activated", { plugin_id: pluginId }, "Mock external plugin activated.")
            .catch(() => {});
    }

    return {
        dispose: () => scope.dispose(),
    };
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

function createScope(ui, parentSignal) {
    if (typeof ui?.dom?.createDisposableScope === "function") {
        return ui.dom.createDisposableScope(parentSignal ?? null);
    }
    const controller = new AbortController();
    /** @type {Set<() => void>} */
    const cleanups = new Set();
    let disposed = Boolean(parentSignal?.aborted);
    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        controller.abort();
        for (const cleanup of [...cleanups].reverse()) {
            cleanup();
        }
        cleanups.clear();
    };
    if (disposed) {
        controller.abort();
    } else if (typeof parentSignal?.addEventListener === "function") {
        parentSignal.addEventListener("abort", dispose, { once: true });
        cleanups.add(() => parentSignal.removeEventListener("abort", dispose));
    }
    return {
        add(cleanup) {
            if (typeof cleanup !== "function") {
                return () => {};
            }
            if (disposed) {
                cleanup();
                return () => {};
            }
            cleanups.add(cleanup);
            return () => {
                if (cleanups.delete(cleanup)) {
                    cleanup();
                }
            };
        },
        dispose,
        isAlive: () => !disposed && !controller.signal.aborted,
        on(target, eventName, handler) {
            if (disposed || typeof target?.addEventListener !== "function") {
                return () => {};
            }
            target.addEventListener(eventName, handler);
            return this.add(() => target.removeEventListener?.(eventName, handler));
        },
        signal: controller.signal,
    };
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
