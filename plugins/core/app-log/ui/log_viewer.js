// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Diagnostic log viewport controller, filter/toolbar event wiring, and clipboard export
 * coordination for the core `app-log` plugin.
 */

import {
    CORE_SUBSYSTEMS,
    buildFilterPillsSignature,
    captureLogFilterState,
    collectFilteredLines,
    createInitialFilterState,
    formatLogError,
    formatLogLinesForExport,
    formatLogStatsCounter,
    registerKnownPluginIds,
    toggleSetEntry,
    validateLogViewerFilterState,
} from "./log_filter_model.js";
import { buildLogViewerDom, renderTogglePillRow } from "./log_viewer_dom.js";
import {
    handleConsoleScroll,
    renderConsoleLines,
    scrollConsoleToBottom,
} from "./log_virtual_console.js";

/**
 * @typedef {ReturnType<typeof buildLogViewerDom>} LogViewerElements
 */

/**
 * @typedef {{
 *   autoFollow: boolean,
 *   filteredLines: Array<LogLineEntry>,
 *   hasCustomPluginSelection: boolean,
 *   knownPluginIds: Set<string>,
 *   lastPillsSignature: string,
 *   lastVirtualRange: { endIndex: number, startIndex: number, totalCount: number } | null,
 *   minimumLevel: string,
 *   searchText: string,
 *   selectedPlugins: Set<string>,
 *   selectedSubsystems: Set<string>,
 *   viewportElements: LogViewerElements | null,
 *   viewportMounted: boolean,
 * }} LogViewerState
 */

/**
 * Creates the mount, filter, render, and toolbar controller for the Diagnostic logs viewport.
 * @param {{ documentObject: Document, getSnapshot: () => LogSnapshot | null, globalObject: StratomiconGlobalObject, onClearLogs: () => Promise<void> | void, onMounted: () => void, onRefresh: () => void, onStateChanged?: () => void, onUnmounted: () => void, shell: ShellPluginApi }} options Controller dependencies.
 * @returns {{ applyFilterState: (saved: { data: unknown, version: number }) => boolean, getFilterState: () => Record<string, unknown>, isMounted: () => boolean, mount: (container: HTMLElement) => () => void, registerPluginIds: (pluginIds: Iterable<string>) => void, render: () => void, resetFilterState: () => void }}
 */
export function createLogViewerController(options) {
    /** @type {LogViewerState} */
    const viewerState = {
        ...createInitialFilterState(),
        viewportElements: null,
        viewportMounted: false,
    };

    const notifyStateChanged = () => {
        if (typeof options.onStateChanged === "function") {
            options.onStateChanged();
        }
    };

    const render = () => {
        const elements = viewerState.viewportElements;
        if (!elements) {
            return;
        }
        const snapshot = options.getSnapshot();
        elements.metadataSummary.textContent =
            snapshot?.headerSummary ?? "Diagnostic logging is initializing.";
        elements.metadataSummary.title = snapshot?.activeFilePath ?? snapshot?.activeFileName ?? "";
        elements.statsCounter.textContent = formatLogStatsCounter(snapshot);
        elements.levelSelect.value = viewerState.minimumLevel;
        if (elements.searchInput.value !== viewerState.searchText) {
            elements.searchInput.value = viewerState.searchText;
        }
        renderFilterPills(
            options.documentObject,
            elements,
            viewerState,
            render,
            notifyStateChanged
        );
        renderConsoleLines(
            options.documentObject,
            elements.consoleBody,
            viewerState,
            snapshot,
            collectFilteredLines(viewerState, snapshot)
        );
    };

    const resetFilterState = () => {
        viewerState.autoFollow = true;
        viewerState.hasCustomPluginSelection = false;
        viewerState.minimumLevel = "debug";
        viewerState.searchText = "";
        viewerState.selectedSubsystems = new Set(CORE_SUBSYSTEMS);
        viewerState.selectedPlugins = new Set(viewerState.knownPluginIds);
        viewerState.lastPillsSignature = "";
        if (viewerState.viewportMounted) {
            render();
        }
    };

    const applyFilterState = (saved) => {
        const parsed = validateLogViewerFilterState(saved);
        if (parsed === null) {
            return false;
        }
        viewerState.autoFollow = parsed.autoFollow;
        viewerState.minimumLevel = parsed.minimumLevel;
        viewerState.searchText = parsed.searchText;
        viewerState.selectedSubsystems = new Set(parsed.selectedSubsystems);
        if (parsed.selectedPlugins === null) {
            viewerState.hasCustomPluginSelection = false;
            viewerState.selectedPlugins = new Set(viewerState.knownPluginIds);
        } else {
            viewerState.hasCustomPluginSelection = true;
            viewerState.selectedPlugins = new Set(parsed.selectedPlugins);
        }
        viewerState.lastPillsSignature = "";
        if (viewerState.viewportMounted) {
            render();
        }
        return true;
    };

    const mount = (container) => {
        const disposers = [];
        const elements = buildLogViewerDom(options.documentObject, options.shell);
        container.replaceChildren(elements.root);
        viewerState.viewportElements = elements;
        viewerState.viewportMounted = true;
        viewerState.lastPillsSignature = "";
        viewerState.lastVirtualRange = null;

        bindViewerToolbarListeners(disposers, elements, viewerState, options, notifyStateChanged);
        bindViewerFilterListeners(
            disposers,
            options.documentObject,
            elements,
            viewerState,
            render,
            notifyStateChanged
        );

        render();
        options.onMounted();

        let unmounted = false;
        return () => {
            if (unmounted) {
                return;
            }
            unmounted = true;
            options.onUnmounted();
            viewerState.viewportMounted = false;
            viewerState.viewportElements = null;
            viewerState.filteredLines = [];
            viewerState.lastPillsSignature = "";
            viewerState.lastVirtualRange = null;
            disposeListenerList(disposers);
        };
    };

    return {
        applyFilterState,
        getFilterState: () => captureLogFilterState(viewerState),
        isMounted: () => viewerState.viewportMounted,
        mount,
        registerPluginIds: (pluginIds) => registerKnownPluginIds(viewerState, pluginIds),
        render,
        resetFilterState,
    };
}

/**
 * Binds filter input, select, bulk-pill, and console auto-follow / virtual scroll listeners.
 * @param {Array<() => void>} disposers Disposer collection.
 * @param {Document} documentObject DOM factory.
 * @param {LogViewerElements} elements Mounted log viewer elements.
 * @param {LogViewerState} viewerState Mutable viewer filter and scroll state.
 * @param {() => void} render Re-render callback.
 * @param {() => void} notifyStateChanged State mutation callback.
 */
function bindViewerFilterListeners(
    disposers,
    documentObject,
    elements,
    viewerState,
    render,
    notifyStateChanged
) {
    registerDomListener(disposers, elements.levelSelect, "change", () => {
        viewerState.minimumLevel = elements.levelSelect.value || "debug";
        render();
        notifyStateChanged();
    });
    registerDomListener(disposers, elements.searchInput, "input", () => {
        viewerState.searchText = elements.searchInput.value ?? "";
        render();
        notifyStateChanged();
    });
    registerDomListener(disposers, elements.subsystemsAllButton, "click", () => {
        viewerState.selectedSubsystems = new Set(CORE_SUBSYSTEMS);
        render();
        notifyStateChanged();
    });
    registerDomListener(disposers, elements.subsystemsNoneButton, "click", () => {
        viewerState.selectedSubsystems.clear();
        render();
        notifyStateChanged();
    });
    registerDomListener(disposers, elements.pluginsAllButton, "click", () => {
        viewerState.hasCustomPluginSelection = false;
        viewerState.selectedPlugins = new Set(viewerState.knownPluginIds);
        render();
        notifyStateChanged();
    });
    registerDomListener(disposers, elements.pluginsNoneButton, "click", () => {
        viewerState.hasCustomPluginSelection = true;
        viewerState.selectedPlugins.clear();
        render();
        notifyStateChanged();
    });
    registerDomListener(
        disposers,
        elements.consoleBody,
        "scroll",
        () => {
            handleConsoleScroll(documentObject, elements.consoleBody, viewerState, notifyStateChanged);
        },
        { passive: true }
    );
}

/**
 * Binds toolbar action buttons for refresh, clipboard copy, scroll-to-bottom, and log clear.
 * @param {Array<() => void>} disposers Disposer collection.
 * @param {LogViewerElements} elements Mounted log viewer elements.
 * @param {LogViewerState} viewerState Mutable viewer state.
 * @param {{ documentObject: Document, getSnapshot: () => LogSnapshot | null, globalObject: StratomiconGlobalObject, onClearLogs: () => Promise<void> | void, onRefresh: () => void, shell: ShellPluginApi }} options Toolbar dependencies.
 * @param {() => void} notifyStateChanged State mutation callback.
 */
function bindViewerToolbarListeners(disposers, elements, viewerState, options, notifyStateChanged) {
    registerDomListener(disposers, elements.refreshButton, "click", () => {
        options.onRefresh();
    });
    registerDomListener(disposers, elements.copyFilteredButton, "click", () => {
        const text = formatLogLinesForExport(collectFilteredLines(viewerState, options.getSnapshot()));
        void copyTextToClipboard(
            options.globalObject,
            options.shell,
            viewerState,
            text,
            "Copied filtered diagnostic logs to clipboard."
        );
    });
    registerDomListener(disposers, elements.copyAllButton, "click", () => {
        const text = formatLogLinesForExport(options.getSnapshot()?.lines ?? []);
        void copyTextToClipboard(
            options.globalObject,
            options.shell,
            viewerState,
            text,
            "Copied complete diagnostic logs to clipboard."
        );
    });
    registerDomListener(disposers, elements.scrollBottomButton, "click", () => {
        scrollConsoleToBottom(
            options.documentObject,
            elements.consoleBody,
            viewerState,
            notifyStateChanged
        );
    });
    registerDomListener(disposers, elements.clearButton, "click", () => {
        void options.onClearLogs();
    });
}

/**
 * Copies diagnostic log text to the system clipboard and updates shell status when still mounted.
 * @param {StratomiconGlobalObject} globalObject Host window/global scope.
 * @param {ShellPluginApi} shell Host shell API.
 * @param {LogViewerState} viewerState Active viewer lifecycle state.
 * @param {string} text Formatted log text to copy.
 * @param {string} successMessage Status message shown after copying.
 */
async function copyTextToClipboard(globalObject, shell, viewerState, text, successMessage) {
    if (!viewerState.viewportMounted) {
        return;
    }
    if (typeof text !== "string" || text.length === 0) {
        shell.setStatus("No diagnostic log entries to copy.", "info");
        return;
    }
    if (typeof shell?.copyText === "function") {
        let copied = false;
        try {
            copied = Boolean(await shell.copyText(text));
        } catch {
            copied = false;
        }
        if (!viewerState.viewportMounted) {
            return;
        }
        shell.setStatus(
            copied ? successMessage : "Could not copy diagnostic logs to clipboard.",
            copied ? "success" : "warn"
        );
        return;
    }
    const clipboard = globalObject?.navigator?.clipboard;
    if (!clipboard || typeof clipboard.writeText !== "function") {
        shell.setStatus("Could not copy diagnostic logs to clipboard.", "warn");
        return;
    }
    try {
        await clipboard.writeText(text);
        if (viewerState.viewportMounted) {
            shell.setStatus(successMessage, "success");
        }
    } catch (error) {
        if (viewerState.viewportMounted) {
            shell.setStatus(formatLogError(error), "error");
        }
    }
}

/**
 * Invokes and clears all listener disposers recorded during mount.
 * @param {Array<() => void>} disposers Recorded disposer callbacks.
 */
function disposeListenerList(disposers) {
    for (const disposeListener of disposers) {
        disposeListener();
    }
    disposers.length = 0;
}

/**
 * Registers a DOM event listener and records its removal callback in `disposers`.
 * @param {Array<() => void>} disposers Disposer collection.
 * @param {EventTarget | null | undefined} target Target element.
 * @param {string} eventName DOM event name.
 * @param {(event: Event) => void} handler Event callback.
 * @param {AddEventListenerOptions} [listenerOptions] Optional listener flags.
 */
function registerDomListener(disposers, target, eventName, handler, listenerOptions) {
    if (target && typeof target.addEventListener === "function") {
        target.addEventListener(eventName, handler, listenerOptions);
        disposers.push(() => target.removeEventListener(eventName, handler, listenerOptions));
    }
}

/**
 * Re-renders subsystem and plugin source filter pill rows only when known sources or selections change.
 * @param {Document} documentObject DOM factory.
 * @param {LogViewerElements} elements Mounted viewer elements.
 * @param {LogViewerState} viewerState Viewer source filter state.
 * @param {() => void} render Re-render callback.
 * @param {() => void} notifyStateChanged State mutation callback.
 */
function renderFilterPills(documentObject, elements, viewerState, render, notifyStateChanged) {
    const sortedPlugins = [...viewerState.knownPluginIds].sort((left, right) =>
        left.localeCompare(right)
    );
    const pillsSignature = buildFilterPillsSignature(viewerState, sortedPlugins);
    if (pillsSignature === viewerState.lastPillsSignature) {
        return;
    }
    viewerState.lastPillsSignature = pillsSignature;

    renderTogglePillRow(
        documentObject,
        elements.subsystemPills,
        CORE_SUBSYSTEMS,
        viewerState.selectedSubsystems,
        (subsystem) => {
            toggleSetEntry(viewerState.selectedSubsystems, subsystem);
            render();
            notifyStateChanged();
        }
    );

    if (sortedPlugins.length === 0) {
        const note = documentObject.createElement("span");
        note.className = "muted-note log-empty-plugin-note";
        note.textContent = "No plugins loaded.";
        elements.pluginPills.replaceChildren(note);
        return;
    }
    renderTogglePillRow(
        documentObject,
        elements.pluginPills,
        sortedPlugins,
        viewerState.selectedPlugins,
        (targetPluginId) => {
            viewerState.hasCustomPluginSelection = true;
            toggleSetEntry(viewerState.selectedPlugins, targetPluginId);
            render();
            notifyStateChanged();
        }
    );
}
