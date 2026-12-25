// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Single-window Diagnostic logs controller managing the central live console, Left Filter drawer,
 * Bottom Event detail drawer, Window Shell error/warning header badge, and clipboard export.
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
import {
    buildLogDetailDrawerDom,
    buildLogFilterDrawerDom,
    buildLogViewerSurfaceDom,
    renderTogglePillRow,
} from "./log_viewer_dom.js";
import {
    handleConsoleScroll,
    renderConsoleLines,
    scrollConsoleToBottom,
} from "./log_virtual_console.js";

/**
 * @typedef {ReturnType<typeof buildLogViewerSurfaceDom>} LogSurfaceElements
 * @typedef {ReturnType<typeof buildLogFilterDrawerDom>} LogFilterElements
 * @typedef {ReturnType<typeof buildLogDetailDrawerDom>} LogDetailElements
 */

/**
 * @typedef {{
 *   autoFollow: boolean,
 *   detailElements: LogDetailElements | null,
 *   filterElements: LogFilterElements | null,
 *   filteredLines: Array<LogLineEntry>,
 *   hasCustomPluginSelection: boolean,
 *   knownPluginIds: Set<string>,
 *   lastHeaderBadgeText: string | null,
 *   lastHeaderBadgeTone: "error" | "warn" | null,
 *   lastPillsSignature: string,
 *   lastVirtualRange: { endIndex: number, startIndex: number, totalCount: number } | null,
 *   minimumLevel: string,
 *   searchText: string,
 *   selectedLineText: string | null,
 *   selectedPlugins: Set<string>,
 *   selectedSubsystems: Set<string>,
 *   surfaceElements: LogSurfaceElements | null,
 *   viewportMounted: boolean,
 *   windowShell: Readonly<WindowShellApi> | null,
 * }} LogViewerState
 */

/**
 * Creates the mount, filter, detail drawer, render, and toolbar controller for `app-log`.
 * @param {{ documentObject: Document, getSnapshot: () => LogSnapshot | null, globalObject: StratomiconGlobalObject, onClearLogs: () => Promise<void> | void, onMounted: () => void, onRefresh: () => void, onStateChanged?: () => void, onUnmounted: () => void, shell: Readonly<ShellPluginApi> }} options Controller dependencies.
 * @returns {{ applyFilterState: (saved: { data: unknown, version: number }) => boolean, clearSelection: () => void, getFilterState: () => Record<string, unknown>, isMounted: () => boolean, mount: (windowContext: Readonly<WindowMountContext>) => () => void, registerPluginIds: (pluginIds: Iterable<string>) => void, render: () => void, resetFilterState: () => void }}
 */
export function createLogViewerController(options) {
    /** @type {LogViewerState} */
    const viewerState = {
        ...createInitialFilterState(),
        detailElements: null,
        filterElements: null,
        lastHeaderBadgeText: null,
        lastHeaderBadgeTone: null,
        selectedLineText: null,
        surfaceElements: null,
        viewportMounted: false,
        windowShell: null,
    };

    const notifyStateChanged = () => {
        if (typeof options.onStateChanged === "function") {
            options.onStateChanged();
        }
    };

    const syncDetailDrawer = () => {
        const detail = viewerState.detailElements;
        if (!detail) {
            return;
        }
        if (!viewerState.selectedLineText) {
            detail.metaLabel.textContent = "Click any log line to inspect its full payload.";
            detail.pre.textContent = "No event selected.";
            detail.copyButton.disabled = true;
            return;
        }
        detail.metaLabel.textContent = "Selected log event";
        detail.pre.textContent = viewerState.selectedLineText;
        detail.copyButton.disabled = false;
    };

    const clearSelection = () => {
        viewerState.selectedLineText = null;
        syncDetailDrawer();
    };

    const syncWindowHeaderBadge = (snapshot) => {
        if (!viewerState.windowShell) {
            return;
        }
        const errorCount = Number(snapshot?.errorCount ?? 0);
        const warningCount = Number(snapshot?.warningCount ?? 0);
        /** @type {string | null} */
        let nextText = null;
        /** @type {"error" | "warn" | null} */
        let nextTone = null;
        if (errorCount > 0) {
            nextText = errorCount === 1 ? "1 error" : `${errorCount} errors`;
            nextTone = "error";
        } else if (warningCount > 0) {
            nextText = warningCount === 1 ? "1 warn" : `${warningCount} warns`;
            nextTone = "warn";
        }
        if (
            viewerState.lastHeaderBadgeText === nextText &&
            viewerState.lastHeaderBadgeTone === nextTone
        ) {
            return;
        }
        viewerState.lastHeaderBadgeText = nextText;
        viewerState.lastHeaderBadgeTone = nextTone;
        if (nextTone !== null) {
            viewerState.windowShell.setHeaderBadge(nextText, nextTone);
        } else {
            viewerState.windowShell.setHeaderBadge(null);
        }
    };

    const syncFilterDrawer = () => {
        const filters = viewerState.filterElements;
        if (!filters) {
            return;
        }
        filters.levelSelect.value = viewerState.minimumLevel;
        if (filters.searchInput.value !== viewerState.searchText) {
            filters.searchInput.value = viewerState.searchText;
        }
        renderFilterPills(
            options.documentObject,
            filters,
            viewerState,
            render,
            notifyStateChanged
        );
    };

    const render = () => {
        const surface = viewerState.surfaceElements;
        if (!surface) {
            return;
        }
        const snapshot = options.getSnapshot();
        surface.metadataSummary.textContent =
            snapshot?.headerSummary ?? "Diagnostic logging is initializing.";
        surface.metadataSummary.title = snapshot?.activeFilePath ?? snapshot?.activeFileName ?? "";
        surface.statsCounter.textContent = formatLogStatsCounter(snapshot);
        syncWindowHeaderBadge(snapshot);
        syncFilterDrawer();
        renderConsoleLines(
            options.documentObject,
            surface.consoleBody,
            viewerState,
            snapshot,
            collectFilteredLines(viewerState, snapshot)
        );
        syncDetailDrawer();
    };

    const resetFilterState = () => {
        viewerState.autoFollow = true;
        viewerState.hasCustomPluginSelection = false;
        viewerState.minimumLevel = "debug";
        viewerState.searchText = "";
        viewerState.selectedLineText = null;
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

    const mount = (windowContext) => {
        const { container, windowShell } = windowContext;
        /** @type {Array<() => void>} */
        const disposers = [];
        const surface = buildLogViewerSurfaceDom(options.documentObject, options.shell);
        container.replaceChildren(surface.root);
        viewerState.surfaceElements = surface;
        viewerState.windowShell = windowShell;
        viewerState.viewportMounted = true;
        viewerState.lastHeaderBadgeText = null;
        viewerState.lastHeaderBadgeTone = null;
        viewerState.lastPillsSignature = "";
        viewerState.lastVirtualRange = null;

        bindViewerToolbarListeners(disposers, surface, viewerState, options, notifyStateChanged);
        registerDomListener(
            disposers,
            surface.consoleBody,
            "scroll",
            () => {
                handleConsoleScroll(
                    options.documentObject,
                    surface.consoleBody,
                    viewerState,
                    notifyStateChanged
                );
            },
            { passive: true }
        );
        registerDomListener(disposers, surface.consoleBody, "click", (event) => {
            const target = /** @type {HTMLElement | null} */ (event.target);
            const row = target?.closest?.(".log-line-row") ?? null;
            if (!row) {
                return;
            }
            viewerState.selectedLineText = row.textContent ?? "";
            syncDetailDrawer();
            windowShell.setDrawerOpen("bottom", true);
        });

        disposers.push(
            windowShell.registerDrawerView("left", {
                default: true,
                icon: "search",
                id: "filter",
                mount: (drawerContainer) => {
                    const filterDisposers = [];
                    const filters = buildLogFilterDrawerDom(options.documentObject);
                    drawerContainer.replaceChildren(filters.root);
                    viewerState.filterElements = filters;
                    viewerState.lastPillsSignature = "";
                    bindViewerFilterListeners(
                        filterDisposers,
                        filters,
                        viewerState,
                        render,
                        notifyStateChanged
                    );
                    syncFilterDrawer();
                    return () => {
                        disposeListenerList(filterDisposers);
                        viewerState.filterElements = null;
                        viewerState.lastPillsSignature = "";
                    };
                },
                order: 10,
                title: "Filter",
            })
        );

        disposers.push(
            windowShell.registerDrawerView("bottom", {
                default: true,
                icon: "logs",
                id: "event-detail",
                mount: (drawerContainer) => {
                    const detailDisposers = [];
                    const detail = buildLogDetailDrawerDom(options.documentObject);
                    drawerContainer.replaceChildren(detail.root);
                    viewerState.detailElements = detail;
                    registerDomListener(detailDisposers, detail.copyButton, "click", () => {
                        if (viewerState.selectedLineText) {
                            void copyTextToClipboard(
                                options.globalObject,
                                options.shell,
                                viewerState,
                                viewerState.selectedLineText,
                                "Copied selected diagnostic log line to clipboard."
                            );
                        }
                    });
                    syncDetailDrawer();
                    return () => {
                        disposeListenerList(detailDisposers);
                        viewerState.detailElements = null;
                    };
                },
                order: 10,
                title: "Event detail",
            })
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
            viewerState.surfaceElements = null;
            viewerState.filterElements = null;
            viewerState.detailElements = null;
            viewerState.windowShell = null;
            viewerState.filteredLines = [];
            viewerState.selectedLineText = null;
            viewerState.lastHeaderBadgeText = null;
            viewerState.lastHeaderBadgeTone = null;
            viewerState.lastPillsSignature = "";
            viewerState.lastVirtualRange = null;
            disposeListenerList(disposers);
        };
    };

    return {
        applyFilterState,
        clearSelection,
        getFilterState: () => captureLogFilterState(viewerState),
        isMounted: () => viewerState.viewportMounted,
        mount,
        registerPluginIds: (pluginIds) => registerKnownPluginIds(viewerState, pluginIds),
        render,
        resetFilterState,
    };
}

function bindViewerFilterListeners(disposers, elements, viewerState, render, notifyStateChanged) {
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
}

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

async function copyTextToClipboard(globalObject, shell, viewerState, text, successMessage) {
    if (!viewerState.viewportMounted) {
        return;
    }
    if (typeof text !== "string" || text.length === 0) {
        shell.notify("No diagnostic log entries to copy.", "info");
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
        shell.notify(
            copied ? successMessage : "Could not copy diagnostic logs to clipboard.",
            copied ? "success" : "warn"
        );
        return;
    }
    const clipboard = globalObject?.navigator?.clipboard;
    if (!clipboard || typeof clipboard.writeText !== "function") {
        shell.notify("Could not copy diagnostic logs to clipboard.", "warn");
        return;
    }
    try {
        await clipboard.writeText(text);
        if (viewerState.viewportMounted) {
            shell.notify(successMessage, "success");
        }
    } catch (error) {
        if (viewerState.viewportMounted) {
            shell.notify(formatLogError(error), "error");
        }
    }
}

function disposeListenerList(disposers) {
    for (const disposeListener of disposers) {
        disposeListener();
    }
    disposers.length = 0;
}

function registerDomListener(disposers, target, eventName, handler, listenerOptions) {
    if (target && typeof target.addEventListener === "function") {
        target.addEventListener(eventName, handler, listenerOptions);
        disposers.push(() => target.removeEventListener(eventName, handler, listenerOptions));
    }
}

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
