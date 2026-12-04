// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Minimal external mock plugin for verifying vault discovery, warning gating, activation,
 * scoped config persistence, plugin-attributed logging, and clean teardown.
 */

const MAX_PING_COUNT = 1_000_000;
const OPTION_PING_COUNT = "ping_count";
const PLUGIN_ID = "mock-external";
const SETTINGS_SECTION_ID = "mock-external-settings";
const SETTINGS_SECTION_ORDER = 50;
const SETTINGS_SECTION_TITLE = "Mock external";

/**
 * Activates the minimal external mock plugin inside the Stratomicon App Shell.
 * @param {object} context Host-supplied plugin activation context.
 * @returns {Promise<{ dispose: () => void }>}
 */
export async function activate(context) {
    const documentObject = context.documentObject ?? globalThis.document;
    const shell = context.shell;
    const pluginId = typeof context.plugin?.id === "string" ? context.plugin.id : PLUGIN_ID;
    const lifecycleController = new AbortController();
    const disposers = [];

    const state = {
        pingCount: 0,
        sectionRefs: null,
    };

    const renderSection = () => {
        const refs = state.sectionRefs;
        if (!refs) {
            return;
        }
        refs.counterText.textContent = `Recorded test pings: ${state.pingCount}`;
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
            renderSection();
        } catch {
            // Keep default counter when plugin configuration cannot be read yet.
        }
    };

    const handleRecordTestPing = async () => {
        if (lifecycleController.signal.aborted) {
            return;
        }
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
            renderSection();
            if (typeof shell?.setStatus === "function") {
                shell.setStatus("Recorded mock external plugin test ping.", "info");
            }
        } catch (error) {
            if (!lifecycleController.signal.aborted && typeof shell?.setStatus === "function") {
                shell.setStatus(formatErrorMessage(error), "error");
            }
        }
    };

    const mountSettingsSection = (container) => {
        const sectionController = new AbortController();
        const refs = buildSettingsCardDom(documentObject);
        container.replaceChildren(refs.root);
        state.sectionRefs = refs;
        renderSection();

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
            for (const disposeRegistration of disposers) {
                if (typeof disposeRegistration === "function") {
                    disposeRegistration();
                }
            }
            disposers.length = 0;
        },
    };
}

/**
 * Registers a DOM listener and removes it automatically when `signal` aborts.
 * @param {EventTarget | null | undefined} target Target element.
 * @param {string} eventName DOM event name.
 * @param {EventListener} handler Callback invoked on event dispatch.
 * @param {AbortSignal} signal Cancellation signal bound to component lifetime.
 */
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

/**
 * Builds the safe-DOM settings card rendered under Plugin options -> Mock external.
 * @param {Document} documentObject DOM document factory.
 * @returns {{ counterText: HTMLElement, pingButton: HTMLButtonElement, root: HTMLElement }}
 */
function buildSettingsCardDom(documentObject) {
    const root = documentObject.createElement("div");
    root.className = "mock-external-card";
    root.setAttribute("data-mock-external-panel", "true");

    const statusHeading = documentObject.createElement("div");
    statusHeading.className = "mock-external-status";
    statusHeading.textContent = "Mock external plugin is active.";

    const description = documentObject.createElement("p");
    description.className = "muted-note mock-external-description";
    description.textContent =
        "Stores its test counter strictly in plugin \"mock-external\" config scope and emits PLUGIN:mock-external diagnostic events.";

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

    return {
        counterText,
        pingButton,
        root,
    };
}

/**
 * Converts an unknown failure into a concise Sentence-case status message.
 * @param {unknown} error Caught exception.
 * @returns {string}
 */
function formatErrorMessage(error) {
    if (error instanceof Error && error.message.length > 0) {
        return error.message;
    }
    return "Mock external plugin operation failed.";
}

/**
 * Validates and clamps a persisted ping counter value into `[0, MAX_PING_COUNT]`.
 * @param {unknown} rawValue Persisted config value.
 * @returns {number}
 */
function normalizePingCount(rawValue) {
    if (typeof rawValue !== "number" || !Number.isSafeInteger(rawValue) || rawValue < 0) {
        return 0;
    }
    return Math.min(MAX_PING_COUNT, rawValue);
}
