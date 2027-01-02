// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Single-window Diagnostic logs controller (`0.10.0`) managing the virtualized live/historical
 * console, Left Filter drawer, Bottom structured Event detail drawer, Right Diagnostics drawer,
 * error jump navigation, context menu, keyboard shortcuts, and clipboard/file export.
 */

import { renderBridgeInspectorView } from "./log_bridge_inspector_view.js";
import {
    buildLogDiagnosticsDrawerDom,
    renderLogDiagnosticsDrawer,
} from "./log_diagnostics_drawer.js";
import {
    CORE_SUBSYSTEMS,
    SLOW_DURATION_THRESHOLD_MS,
    buildDiagnosticReport,
    buildFilterPillsSignature,
    captureLogFilterState,
    collectFilteredLinesWithStats,
    createInitialFilterState,
    formatByteSize,
    formatDiagnosticReportMarkdown,
    formatDurationMs,
    formatLogError,
    formatLogLinesAsJson,
    formatLogLinesAsJsonl,
    formatLogLinesForExport,
    formatLogStatsCounter,
    parseLogEntry,
    parseSearchQuery,
    registerKnownPluginIds,
    resolveEffectiveCaptureFloorLevel,
    resolveLevelRank,
    toggleSetEntry,
    validateLogViewerFilterState,
} from "./log_filter_model.js";
import {
    buildLogDetailDrawerDom,
    buildLogFilterDrawerDom,
    buildLogViewerSurfaceDom,
    renderTogglePillRow,
    syncViewerLevelSelectOptions,
} from "./log_viewer_dom.js";
import {
    computeLogLineKey,
    handleConsoleScroll,
    invalidateConsoleVerticalPaddingCache,
    renderConsoleLines,
    scrollConsoleToBottom,
    scrollRowIndexIntoView,
    syncSelectedLogRowsInPlace,
} from "./log_virtual_console.js";

const BLOB_REVOKE_DELAY_MS = 1000;
const DANGER_DURATION_MS = 200;
const HIDDEN_TILE_TRIM_DELAY_MS = 15_000;
const SEARCH_DEBOUNCE_LINE_THRESHOLD = 200;
const SEARCH_DEBOUNCE_MS = 100;

/**
 * @typedef {ReturnType<typeof buildLogViewerSurfaceDom>} LogSurfaceElements
 * @typedef {ReturnType<typeof buildLogFilterDrawerDom>} LogFilterElements
 * @typedef {ReturnType<typeof buildLogDetailDrawerDom>} LogDetailElements
 * @typedef {ReturnType<typeof buildLogDiagnosticsDrawerDom>} LogDiagnosticsElements
 */

/**
 * @typedef {{
 *   activeViewMode: "bridge" | "logs",
 *   autoFollow: boolean,
 *   bridgeDiagnostics: Readonly<BridgeDiagnosticsSnapshot> | null,
 *   bridgeFilterMode: "all" | "denials" | "errors",
 *   bridgePluginFilter: string,
 *   bridgeProbeError: string | null,
 *   bridgeRequestGeneration: number,
 *   caseSensitive: boolean,
 *   cursorLineKey: string | null,
 *   detailElements: LogDetailElements | null,
 *   diagnosticsContainer: HTMLElement | null,
 *   diagnosticsElements: LogDiagnosticsElements | null,
 *   dirtyWhileHidden: boolean,
 *   errorIndices: Array<number>,
 *   filterElements: LogFilterElements | null,
 *   filteredLines: Array<LogLineEntry>,
 *   hasCustomPluginSelection: boolean,
 *   isTileHidden: boolean,
 *   knownPluginIds: Set<string>,
 *   lastCaptureFloorLevel: "debug" | "info" | "trace",
 *   lastDiagnosticsSignature: {
 *     bridgeDiagnostics: Readonly<BridgeDiagnosticsSnapshot> | null,
 *     indexHealth: IndexHealthSnapshot | null,
 *     lineCount: number,
 *     lockTelemetry: LockTelemetrySnapshot | null,
 *     probeErrorsKey: string,
 *     retainedFileCount: number,
 *     revealSupported: boolean,
 *     revision: number | null,
 *   } | null,
 *   lastFilesSignature: string,
 *   lastHeaderBadgeText: string | null,
 *   lastHeaderBadgeTone: "error" | "warn" | null,
 *   lastLiveSeq: number,
 *   lastLiveTotalEntries: number,
 *   lastPillsSignature: string,
 *   lastRenderedDetailKey: string | null,
 *   lastRuntimeWrapLines: boolean | null,
 *   lastSubtitleText: string | null,
 *   lastVirtualRange: { endIndex: number, startIndex: number, totalCount: number } | null,
 *   minimumLevel: string,
 *   pendingRevokeTimers: Map<unknown, () => void>,
 *   perfOnly: boolean,
 *   pillAbortController: AbortController | null,
 *   searchDebounceTimerId: ReturnType<typeof setTimeout> | null,
 *   searchText: string,
 *   selectedEntry: LogLineEntry | null,
 *   selectedLineKey: string | null,
 *   selectedLineKeys: Set<string>,
 *   selectedPlugins: Set<string>,
 *   selectedSubsystems: Set<string>,
 *   selectionState: UiSelectionState,
 *   surfaceElements: LogSurfaceElements | null,
 *   timeWindow: "15m" | "1m" | "5m" | "all" | "since_marker",
 *   timestampMode: "local" | "relative" | "utc",
 *   unseenWhilePausedCount: number,
 *   viewportMounted: boolean,
 *   visibleEntriesByKey: Map<string, LogLineEntry>,
 *   visibleLineKeys: Array<string>,
 *   windowShell: Readonly<WindowShellApi> | null,
 *   wrapLines: boolean,
 * }} LogViewerState
 */

/**
 * Creates the mount, filter, detail drawer, diagnostics drawer, render, and toolbar controller
 * for the core `app-log` plugin (`0.10.0`).
 * @param {{
 *   documentObject: Document,
 *   getBridgeDiagnostics?: () => Readonly<BridgeDiagnosticsSnapshot> | null,
 *   getDiagnosticsProbeErrors?: () => { bridge: string | null, index: string | null, lock: string | null } | null,
 *   getIndexHealth?: () => IndexHealthSnapshot | null,
 *   getKnownPlugins?: () => ReadonlyArray<PluginDescriptor>,
 *   getLockTelemetry?: () => LockTelemetrySnapshot | null,
 *   getLoggingConfiguration?: () => { enabled: boolean, includePlugins: boolean, level: string },
 *   getRetainedFiles?: () => ReadonlyArray<LogFileSummary>,
 *   getSelectedFileName?: () => string | null,
 *   getSnapshot: () => LogSnapshot | null,
 *   getViewerPreferences?: () => { confirmClear: boolean, timestampMode: "local" | "relative" | "utc", wrapLines: boolean },
 *   globalObject: StratomiconGlobalObject,
 *   isRevealSupported?: () => boolean,
 *   onClearLogs: () => Promise<void> | void,
 *   onHiddenTileTrim?: () => void,
 *   onInsertMarker?: (label?: string | null) => Promise<boolean> | void,
 *   onMounted: () => void,
 *   onRebuildIndex?: () => Promise<void> | void,
 *   onRefresh: () => void,
 *   onRefreshDiagnostics?: () => Promise<void> | void,
 *   onResetLockTelemetry?: () => Promise<void> | void,
 *   onRevealLogsDirectory?: () => Promise<void> | void,
 *   onSelectFile?: (fileName: string | null) => Promise<void> | void,
 *   onStateChanged?: () => void,
 *   onUnmounted: () => void,
 *   onUpdateCaptureLevel?: (level: string) => Promise<void> | void,
 *   onUpdateWrapLines?: (wrapLines: boolean) => Promise<void> | void,
 *   onVisibilityChanged?: (
 *     visible: boolean,
 *     visibilityOptions?: { managedTrim?: boolean }
 *   ) => void,
 *   shell: Readonly<ShellPluginApi>,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Controller dependencies.
 */
export function createLogViewerController(options) {
    const selectionApi = resolveSelectionApi(options.ui);
    const initialSelectionState = selectionApi.createSelectionState();
    /** @type {LogViewerState} */
    const viewerState = {
        ...createInitialFilterState(),
        activeViewMode: "logs",
        bridgeDiagnostics: null,
        bridgeFilterMode: "all",
        bridgePluginFilter: "",
        bridgeProbeError: null,
        bridgeRequestGeneration: 0,
        cursorLineKey: null,
        detailElements: null,
        diagnosticsContainer: null,
        diagnosticsElements: null,
        dirtyWhileHidden: false,
        errorIndices: [],
        filterElements: null,
        isTileHidden: false,
        lastCaptureFloorLevel: "info",
        lastDiagnosticsSignature: null,
        lastFilesSignature: "",
        lastHeaderBadgeText: null,
        lastHeaderBadgeTone: null,
        lastLiveSeq: 0,
        lastLiveTotalEntries: 0,
        lastRenderedDetailKey: null,
        lastRuntimeWrapLines: null,
        lastSubtitleText: null,
        pendingRevokeTimers: new Map(),
        perfOnly: false,
        pillAbortController: null,
        searchDebounceTimerId: null,
        selectedEntry: null,
        selectedLineKey: null,
        selectedLineKeys: initialSelectionState.selectedIds,
        selectionState: initialSelectionState,
        surfaceElements: null,
        timestampMode: "utc",
        unseenWhilePausedCount: 0,
        viewportMounted: false,
        visibleEntriesByKey: new Map(),
        visibleLineKeys: [],
        windowShell: null,
        wrapLines: false,
    };

    const notifyStateChanged = () => {
        if (typeof options.onStateChanged === "function") {
            options.onStateChanged();
        }
    };

    const clearSearchDebounce = () => {
        if (viewerState.searchDebounceTimerId !== null) {
            const timerId = viewerState.searchDebounceTimerId;
            viewerState.searchDebounceTimerId = null;
            const host =
                typeof options.globalObject?.clearTimeout === "function"
                    ? options.globalObject
                    : globalThis;
            host.clearTimeout(timerId);
        }
    };

    const flushSearchDebounce = () => {
        if (viewerState.searchDebounceTimerId !== null) {
            clearSearchDebounce();
            if (viewerState.viewportMounted) {
                render();
                notifyStateChanged();
            }
        }
    };

    const syncPreferencesFromRuntime = () => {
        const preferences = options.getViewerPreferences?.();
        if (!preferences) {
            return;
        }
        viewerState.timestampMode = preferences.timestampMode ?? "utc";
        const runtimeWrap = Boolean(preferences.wrapLines);
        if (viewerState.lastRuntimeWrapLines === null || runtimeWrap !== viewerState.lastRuntimeWrapLines) {
            viewerState.lastRuntimeWrapLines = runtimeWrap;
            viewerState.wrapLines = runtimeWrap;
        }
    };

    const getSelectedLogLines = () => {
        const orderedIds = selectionApi.getSelectedIds(
            viewerState.selectionState,
            viewerState.visibleLineKeys
        );
        /** @type {Array<LogLineEntry>} */
        const selected = [];
        for (const key of orderedIds) {
            const entry = viewerState.visibleEntriesByKey.get(key);
            if (entry) {
                selected.push(entry);
            }
        }
        return selected;
    };

    const syncSelectionReferences = (explicitEntry = null) => {
        const cursorKey = viewerState.selectionState.cursorId;
        viewerState.selectedLineKeys = viewerState.selectionState.selectedIds;
        viewerState.cursorLineKey = cursorKey;
        viewerState.selectedLineKey = cursorKey;
        if (cursorKey !== null) {
            viewerState.selectedEntry =
                viewerState.visibleEntriesByKey.get(cursorKey) ??
                (explicitEntry && computeLogLineKey(explicitEntry) === cursorKey
                    ? explicitEntry
                    : null);
        } else {
            viewerState.selectedEntry = null;
        }
    };

    const syncSelectionChrome = () => {
        const surface = viewerState.surfaceElements;
        if (!surface) {
            return;
        }
        const selectedCount = viewerState.selectionState.selectedIds.size;
        const visibleCount = viewerState.filteredLines.length;
        const isBridgeMode = viewerState.activeViewMode === "bridge";
        surface.selectionBar.hidden = isBridgeMode || selectedCount === 0;
        surface.selectionCountLabel.textContent =
            selectedCount === 1 ? "1 line selected" : `${selectedCount} lines selected`;
        surface.copyButtonLabel.textContent =
            selectedCount > 0 ? `Copy selected (${selectedCount})` : `Copy visible (${visibleCount})`;
        surface.copyButton.disabled = selectedCount === 0 && visibleCount === 0;
        surface.wrapButton.setAttribute("aria-pressed", String(viewerState.wrapLines));
        surface.wrapButton.className = viewerState.wrapLines
            ? "btn btn-xs log-wrap-toggle log-wrap-toggle-active"
            : "btn btn-xs log-wrap-toggle";
    };

    const syncQuickFilterButtons = (captureFloorLevel = viewerState.lastCaptureFloorLevel) => {
        const surface = viewerState.surfaceElements;
        if (!surface) {
            return;
        }
        const hasSlowFilter = hasSlowMinMsQuery(viewerState.searchText);
        const floorRank = resolveLevelRank(captureFloorLevel);
        const minRank = resolveLevelRank(viewerState.minimumLevel);
        const activeId = hasSlowFilter
            ? "slow"
            : viewerState.perfOnly
              ? "perf"
              : viewerState.minimumLevel === "error" || viewerState.minimumLevel === "crash"
                ? "error"
                : viewerState.minimumLevel === "warn"
                  ? "warn"
                  : minRank <= floorRank
                    ? "all"
                    : null;
        for (const [id, button] of surface.quickFilterButtons.entries()) {
            const active = id === activeId;
            button.setAttribute("aria-pressed", String(active));
            button.className = active
                ? "btn btn-xs log-quick-filter-btn log-quick-filter-active"
                : "btn btn-xs log-quick-filter-btn";
        }
    };

    const applyQuickFilter = (mode) => {
        clearSearchDebounce();
        const captureFloorLevel = resolveActiveCaptureFloor(
            options.getSnapshot(),
            options.getSelectedFileName?.() ?? null
        );
        const strippedSearch = stripSlowMinMsToken(viewerState.searchText);
        if (mode === "all") {
            viewerState.perfOnly = false;
            viewerState.minimumLevel = captureFloorLevel;
            viewerState.searchText = strippedSearch;
        } else if (mode === "warn") {
            viewerState.perfOnly = false;
            viewerState.minimumLevel = "warn";
            viewerState.searchText = strippedSearch;
        } else if (mode === "error") {
            viewerState.perfOnly = false;
            viewerState.minimumLevel = "error";
            viewerState.searchText = strippedSearch;
        } else if (mode === "perf") {
            const nextPerfOnly = !viewerState.perfOnly;
            viewerState.perfOnly = nextPerfOnly;
            if (nextPerfOnly) {
                viewerState.minimumLevel = captureFloorLevel;
                viewerState.searchText = strippedSearch;
            }
        } else if (mode === "slow") {
            if (hasSlowMinMsQuery(viewerState.searchText)) {
                viewerState.searchText = strippedSearch;
            } else {
                viewerState.perfOnly = false;
                viewerState.minimumLevel = captureFloorLevel;
                viewerState.searchText =
                    strippedSearch.length > 0 ? `${strippedSearch} min_ms:50` : "min_ms:50";
            }
        }
        render();
        notifyStateChanged();
    };

    const copySelectedLinesAsText = () => {
        const selectedLines = getSelectedLogLines();
        if (selectedLines.length === 0) {
            return;
        }
        const label =
            selectedLines.length === 1
                ? "Copied 1 selected diagnostic log line to clipboard."
                : `Copied ${selectedLines.length} selected diagnostic log lines to clipboard.`;
        void copyTextToClipboard(
            options.globalObject,
            options.shell,
            viewerState,
            formatLogLinesForExport(selectedLines),
            label
        );
    };

    const copySelectedLinesAsJsonl = () => {
        const selectedLines = getSelectedLogLines();
        if (selectedLines.length === 0) {
            return;
        }
        const label =
            selectedLines.length === 1
                ? "Copied 1 selected diagnostic log line as JSONL."
                : `Copied ${selectedLines.length} selected diagnostic log lines as JSONL.`;
        void copyTextToClipboard(
            options.globalObject,
            options.shell,
            viewerState,
            formatLogLinesAsJsonl(selectedLines),
            label
        );
    };

    const copySelectedOrVisibleLines = () => {
        flushSearchDebounce();
        const selectedLines = getSelectedLogLines();
        if (selectedLines.length > 0) {
            copySelectedLinesAsText();
            return;
        }
        void copyTextToClipboard(
            options.globalObject,
            options.shell,
            viewerState,
            formatLogLinesForExport(viewerState.filteredLines),
            `Copied ${viewerState.filteredLines.length} visible diagnostic log lines to clipboard.`
        );
    };

    const selectAllVisibleLines = () => {
        if (viewerState.visibleLineKeys.length === 0) {
            return;
        }
        selectionApi.selectAll(viewerState.selectionState, viewerState.visibleLineKeys);
        syncSelectionReferences();
        if (viewerState.surfaceElements) {
            syncSelectedLogRowsInPlace(
                viewerState.surfaceElements.consoleBody,
                viewerState.selectionState.selectedIds,
                viewerState.selectionState.cursorId
            );
        }
        syncSelectionChrome();
        syncDetailDrawer();
    };

    const toggleWrapLines = () => {
        const nextWrap = !viewerState.wrapLines;
        viewerState.wrapLines = nextWrap;
        viewerState.lastVirtualRange = null;
        render();
        void options.onUpdateWrapLines?.(nextWrap);
    };

    const syncDetailDrawer = () => {
        const detail = viewerState.detailElements;
        if (!detail) {
            return;
        }
        const nextKey = viewerState.selectedEntry ? (viewerState.selectedLineKey ?? "__selected__") : "__empty__";
        if (viewerState.lastRenderedDetailKey === nextKey) {
            return;
        }
        viewerState.lastRenderedDetailKey = nextKey;
        if (!viewerState.selectedEntry) {
            detail.metaLabel.textContent = "Click any log line to inspect its full payload.";
            detail.chipsRow.hidden = true;
            detail.chipsRow.replaceChildren();
            detail.fieldsSection.hidden = true;
            detail.fieldsList.replaceChildren();
            detail.pre.textContent = "No event selected.";
            detail.copyButton.disabled = true;
            detail.copyJsonButton.disabled = true;
            detail.filterSourceButton.disabled = true;
            detail.filterEventButton.disabled = true;
            return;
        }

        const parsed = parseLogEntry(viewerState.selectedEntry);
        detail.metaLabel.textContent = parsed.event
            ? `Selected event: ${parsed.event}`
            : "Selected log event";
        detail.pre.textContent = viewerState.selectedEntry.text;
        detail.copyButton.disabled = false;
        detail.copyJsonButton.disabled = false;
        detail.filterSourceButton.disabled = !parsed.sourceLabel;
        detail.filterEventButton.disabled = !parsed.event;

        renderDetailChips(options.documentObject, detail.chipsRow, parsed);
        renderDetailFields(
            options.documentObject,
            detail,
            parsed,
            (fieldValue) => {
                void copyTextToClipboard(
                    options.globalObject,
                    options.shell,
                    viewerState,
                    fieldValue,
                    "Copied field value to clipboard."
                );
            },
            (fieldKey, fieldValue) => {
                applyFilterByField(fieldKey, fieldValue);
            }
        );
    };

    const clearSelection = () => {
        selectionApi.clearSelection(viewerState.selectionState);
        viewerState.selectedEntry = null;
        viewerState.cursorLineKey = null;
        viewerState.selectedLineKey = null;
        viewerState.lastRenderedDetailKey = null;
        if (viewerState.surfaceElements) {
            syncSelectedLogRowsInPlace(
                viewerState.surfaceElements.consoleBody,
                viewerState.selectionState.selectedIds,
                null
            );
        }
        syncSelectionChrome();
        syncDetailDrawer();
    };

    const selectLogEntry = (entry, openBottomDrawer, modifiers = null) => {
        const key = computeLogLineKey(entry);
        if (key !== null) {
            if (modifiers?.shiftKey) {
                selectionApi.selectRange(
                    viewerState.selectionState,
                    viewerState.visibleLineKeys,
                    key,
                    Boolean(modifiers?.ctrlKey || modifiers?.metaKey)
                );
            } else if (modifiers?.ctrlKey || modifiers?.metaKey) {
                selectionApi.toggleItem(viewerState.selectionState, key);
                if (viewerState.selectionState.selectedIds.size === 0) {
                    selectionApi.clearSelection(viewerState.selectionState);
                } else if (!viewerState.selectionState.selectedIds.has(key)) {
                    const remaining = viewerState.visibleLineKeys.find((id) =>
                        viewerState.selectionState.selectedIds.has(id)
                    );
                    viewerState.selectionState.cursorId = remaining ?? null;
                }
            } else {
                selectionApi.selectSingle(viewerState.selectionState, key);
            }
        }
        syncSelectionReferences(entry);
        if (viewerState.surfaceElements) {
            syncSelectedLogRowsInPlace(
                viewerState.surfaceElements.consoleBody,
                viewerState.selectionState.selectedIds,
                viewerState.selectionState.cursorId
            );
        }
        syncSelectionChrome();
        syncDetailDrawer();
        if (openBottomDrawer && viewerState.selectedEntry !== null) {
            viewerState.windowShell?.setDrawerOpen("bottom", true);
        }
    };

    const syncFollowPill = (selectedFileName) => {
        const surface = viewerState.surfaceElements;
        if (!surface) {
            return;
        }
        if (selectedFileName) {
            surface.followPillButton.dataset.followState = "history";
            surface.followPillButton.textContent = "History";
            surface.followPillButton.title = "Return to live log stream";
            return;
        }
        if (viewerState.autoFollow) {
            viewerState.unseenWhilePausedCount = 0;
            surface.followPillButton.dataset.followState = "live";
            surface.followPillButton.textContent = "Live";
            surface.followPillButton.title = "Live auto-follow active (click or press F to pause)";
            return;
        }
        surface.followPillButton.dataset.followState = "paused";
        surface.followPillButton.textContent =
            viewerState.unseenWhilePausedCount > 0
                ? `Paused (+${viewerState.unseenWhilePausedCount})`
                : "Paused";
        surface.followPillButton.title = "Auto-follow paused (click or press F to resume)";
    };

    const syncFileSelector = (selectedFileName) => {
        const surface = viewerState.surfaceElements;
        if (!surface) {
            return;
        }
        const files = options.getRetainedFiles?.() ?? [];
        const signature = `${selectedFileName ?? ""}|${files
            .map((file) => `${file.fileName}:${file.sizeBytes}:${file.isActive ? 1 : 0}`)
            .join(",")}`;
        if (signature !== viewerState.lastFilesSignature) {
            viewerState.lastFilesSignature = signature;
            const fragment = options.documentObject.createDocumentFragment();
            const liveOption = options.documentObject.createElement("option");
            liveOption.value = "";
            liveOption.textContent = "Live stream";
            fragment.appendChild(liveOption);
            for (const file of files) {
                const option = options.documentObject.createElement("option");
                option.value = file.fileName;
                const activeSuffix = file.isActive ? " (active)" : "";
                option.textContent = `${file.fileName} (${formatByteSize(file.sizeBytes)})${activeSuffix}`;
                fragment.appendChild(option);
            }
            surface.fileSelect.replaceChildren(fragment);
        }
        surface.fileSelect.value = selectedFileName ?? "";
    };

    const syncWindowHeaderChrome = (snapshot, selectedFileName) => {
        if (!viewerState.windowShell) {
            return;
        }
        const crashCount = Number(snapshot?.crashCount ?? 0);
        const errorCount = Number(snapshot?.errorCount ?? 0);
        const warningCount = Number(snapshot?.warningCount ?? 0);
        /** @type {string | null} */
        let nextText = null;
        /** @type {"error" | "warn" | null} */
        let nextTone = null;
        if (crashCount > 0) {
            nextText = crashCount === 1 ? "1 crash" : `${crashCount} crashes`;
            nextTone = "error";
        } else if (errorCount > 0) {
            nextText = errorCount === 1 ? "1 error" : `${errorCount} errors`;
            nextTone = "error";
        } else if (warningCount > 0) {
            nextText = warningCount === 1 ? "1 warn" : `${warningCount} warns`;
            nextTone = "warn";
        }
        if (
            viewerState.lastHeaderBadgeText !== nextText ||
            viewerState.lastHeaderBadgeTone !== nextTone
        ) {
            viewerState.lastHeaderBadgeText = nextText;
            viewerState.lastHeaderBadgeTone = nextTone;
            if (nextTone !== null) {
                viewerState.windowShell.setHeaderBadge(nextText, nextTone);
            } else {
                viewerState.windowShell.setHeaderBadge(null);
            }
        }

        const nextSubtitle = selectedFileName
            ? `Archive: ${selectedFileName}`
            : snapshot?.activeFileName || null;
        if (
            viewerState.lastSubtitleText !== nextSubtitle &&
            typeof viewerState.windowShell.setSubtitle === "function"
        ) {
            viewerState.lastSubtitleText = nextSubtitle;
            viewerState.windowShell.setSubtitle(nextSubtitle);
        }
    };

    const resolveBridgeDiagnostics = () =>
        viewerState.bridgeDiagnostics ?? options.getBridgeDiagnostics?.() ?? null;

    const syncBridgeInspectorView = () => {
        const surface = viewerState.surfaceElements;
        if (!surface) {
            return;
        }
        const isBridgeMode = viewerState.activeViewMode === "bridge";
        surface.viewModeTabs.setActiveId(isBridgeMode ? "bridge" : "logs");

        surface.metadataStrip.hidden = isBridgeMode;
        surface.consolePanel.hidden = isBridgeMode;
        surface.bridgeInspector.root.hidden = !isBridgeMode;

        const logOnlyControls = [
            surface.followPillButton,
            surface.captureLevelSelect,
            surface.fileSelect,
            surface.quickFilterGroup,
            surface.prevErrorButton,
            surface.nextErrorButton,
            surface.wrapButton,
            surface.copyButton,
            surface.markerButton,
            surface.exportButton,
            surface.scrollBottomButton,
            surface.clearButton,
        ];
        for (const control of logOnlyControls) {
            control.hidden = isBridgeMode;
        }
        surface.selectionBar.hidden =
            isBridgeMode || viewerState.selectionState.selectedIds.size === 0;
        if (isBridgeMode) {
            renderBridgeInspectorView(options.documentObject, surface.bridgeInspector, {
                filterMode: viewerState.bridgeFilterMode,
                pluginFilter: viewerState.bridgePluginFilter,
                probeError: viewerState.bridgeProbeError,
                snapshot: resolveBridgeDiagnostics(),
                ui: options.ui ?? null,
                unavailable:
                    typeof options.shell?.getBridgeDiagnosticsSnapshot !== "function" &&
                    typeof options.getBridgeDiagnostics !== "function",
            });
        }
    };

    const refreshBridgeDiagnostics = async () => {
        if (!viewerState.viewportMounted) {
            return;
        }
        if (typeof options.shell?.getBridgeDiagnosticsSnapshot !== "function") {
            viewerState.bridgeProbeError = null;
            syncBridgeInspectorView();
            syncDiagnosticsDrawer();
            return;
        }
        const requestGen = ++viewerState.bridgeRequestGeneration;
        try {
            const snapshot = await options.shell.getBridgeDiagnosticsSnapshot();
            if (!viewerState.viewportMounted || requestGen !== viewerState.bridgeRequestGeneration) {
                return;
            }
            viewerState.bridgeProbeError = null;
            viewerState.bridgeDiagnostics = snapshot ?? null;
            syncBridgeInspectorView();
            syncDiagnosticsDrawer();
        } catch (error) {
            if (!viewerState.viewportMounted || requestGen !== viewerState.bridgeRequestGeneration) {
                return;
            }
            // Surface transient bridge probe failure directly in UI without recursive logging.
            viewerState.bridgeProbeError = formatLogError(error);
            syncBridgeInspectorView();
            syncDiagnosticsDrawer();
        }
    };

    const clearBridgeDiagnostics = () => {
        if (typeof options.shell?.clearBridgeDiagnostics !== "function") {
            return;
        }
        if (options.shell.clearBridgeDiagnostics()) {
            options.shell.notify?.("Cleared plugin bridge diagnostics.", "info");
            void refreshBridgeDiagnostics();
        }
    };

    const setActiveViewMode = (nextMode) => {
        const normalized = nextMode === "bridge" ? "bridge" : "logs";
        if (viewerState.activeViewMode !== normalized) {
            viewerState.activeViewMode = normalized;
        }
        syncBridgeInspectorView();
        if (normalized === "bridge") {
            void refreshBridgeDiagnostics();
        } else {
            render();
        }
    };

    const syncDiagnosticsDrawer = () => {
        const diag = viewerState.diagnosticsElements;
        if (!diag || viewerState.diagnosticsContainer?.hidden === true) {
            return;
        }
        const snapshot = options.getSnapshot();
        const indexHealth = options.getIndexHealth?.() ?? null;
        const lockTelemetry = options.getLockTelemetry?.() ?? null;
        const bridgeDiagnostics = resolveBridgeDiagnostics();
        const runtimeProbeErrors = options.getDiagnosticsProbeErrors?.() ?? null;
        const probeErrors = {
            bridge: viewerState.bridgeProbeError ?? runtimeProbeErrors?.bridge ?? null,
            index: runtimeProbeErrors?.index ?? null,
            lock: runtimeProbeErrors?.lock ?? null,
        };
        const probeErrorsKey = `${probeErrors.lock ?? ""}|${probeErrors.index ?? ""}|${probeErrors.bridge ?? ""}`;
        const retainedFileCount = (options.getRetainedFiles?.() ?? []).length;
        const revealSupported = Boolean(options.isRevealSupported?.());
        const revision = snapshot?.revision ?? null;
        const lineCount = snapshot?.lines?.length ?? 0;
        const previous = viewerState.lastDiagnosticsSignature;
        if (
            previous !== null &&
            previous.revision === revision &&
            previous.lineCount === lineCount &&
            previous.indexHealth === indexHealth &&
            previous.lockTelemetry === lockTelemetry &&
            previous.bridgeDiagnostics === bridgeDiagnostics &&
            previous.probeErrorsKey === probeErrorsKey &&
            previous.retainedFileCount === retainedFileCount &&
            previous.revealSupported === revealSupported
        ) {
            return;
        }
        viewerState.lastDiagnosticsSignature = {
            bridgeDiagnostics,
            indexHealth,
            lineCount,
            lockTelemetry,
            probeErrorsKey,
            retainedFileCount,
            revealSupported,
            revision,
        };
        renderLogDiagnosticsDrawer(options.documentObject, diag, {
            bridgeDiagnostics,
            indexHealth,
            lockTelemetry,
            onFilterEvent: (eventName) => applyFilterByEvent(eventName),
            onFilterSource: (sourceLabel) => applyFilterBySource(sourceLabel, false),
            probeErrors,
            retainedFileCount,
            revealSupported,
            snapshot,
            ui: options.ui ?? null,
        });
    };

    const resolveActiveCaptureFloor = (snapshot, selectedFileName) =>
        resolveEffectiveCaptureFloorLevel(
            options.getLoggingConfiguration?.()?.level,
            snapshot,
            selectedFileName !== null
        );

    const syncFilterDrawer = (captureFloorLevel = viewerState.lastCaptureFloorLevel) => {
        const filters = viewerState.filterElements;
        if (!filters) {
            return;
        }
        syncViewerLevelSelectOptions(options.documentObject, filters.levelSelect, captureFloorLevel);
        filters.levelSelect.value = viewerState.minimumLevel;
        filters.timeWindowSelect.value = viewerState.timeWindow;
        if (filters.searchInput.value !== viewerState.searchText) {
            filters.searchInput.value = viewerState.searchText;
        }
        filters.caseSensitiveButton.setAttribute("aria-pressed", String(viewerState.caseSensitive));
        filters.caseSensitiveButton.className = viewerState.caseSensitive
            ? "btn btn-xs log-case-toggle log-case-toggle-active"
            : "btn btn-xs log-case-toggle";
        renderFilterPills(
            options.documentObject,
            filters,
            viewerState,
            render,
            notifyStateChanged
        );
    };

    const jumpToError = (direction) => {
        const surface = viewerState.surfaceElements;
        if (!surface) {
            return;
        }
        const errorIndices = viewerState.errorIndices;
        if (errorIndices.length === 0) {
            options.shell.notify("No error or crash entries in current view.", "info");
            return;
        }
        const currentSelectedIndex = viewerState.selectedLineKey
            ? viewerState.filteredLines.findIndex(
                  (entry) => computeLogLineKey(entry) === viewerState.selectedLineKey
              )
            : -1;
        let targetIndex = errorIndices[0];
        if (direction > 0) {
            const nextMatch = errorIndices.find((idx) => idx > currentSelectedIndex);
            targetIndex = nextMatch !== undefined ? nextMatch : errorIndices[0];
        } else {
            let prevMatch = -1;
            for (const idx of errorIndices) {
                if (idx < currentSelectedIndex) {
                    prevMatch = idx;
                }
            }
            targetIndex =
                prevMatch >= 0 ? prevMatch : errorIndices[errorIndices.length - 1];
        }
        const entry = viewerState.filteredLines[targetIndex];
        selectLogEntry(entry, false);
        scrollRowIndexIntoView(
            options.documentObject,
            surface.consoleBody,
            viewerState,
            targetIndex,
            notifyStateChanged,
            options.globalObject
        );
        syncFollowPill(options.getSelectedFileName?.() ?? null);
    };

    const applyFilterByLevel = (level) => {
        if (!level) {
            return;
        }
        clearSearchDebounce();
        viewerState.perfOnly = false;
        viewerState.minimumLevel = level;
        render();
        notifyStateChanged();
    };

    const applyFilterBySource = (sourceLabel, exclude) => {
        if (!sourceLabel) {
            return;
        }
        if (exclude) {
            if (sourceLabel.startsWith("PLUGIN:")) {
                const pluginId = sourceLabel.slice(7);
                viewerState.hasCustomPluginSelection = true;
                viewerState.selectedPlugins.delete(pluginId);
            } else {
                viewerState.selectedSubsystems.delete(sourceLabel);
            }
        } else if (sourceLabel.startsWith("PLUGIN:")) {
            const pluginId = sourceLabel.slice(7);
            viewerState.hasCustomPluginSelection = true;
            viewerState.selectedSubsystems.clear();
            viewerState.selectedPlugins = new Set([pluginId]);
        } else {
            viewerState.hasCustomPluginSelection = true;
            viewerState.selectedPlugins.clear();
            viewerState.selectedSubsystems = new Set([sourceLabel]);
        }
        viewerState.lastPillsSignature = "";
        render();
        notifyStateChanged();
    };

    const applyFilterByEvent = (eventName) => {
        if (!eventName) {
            return;
        }
        viewerState.searchText = `event:${eventName}`;
        render();
        notifyStateChanged();
    };

    const applyFilterByField = (fieldKey, fieldValue) => {
        if (!fieldKey || !fieldValue) {
            return;
        }
        const escapedValue = /[\s"\\]/.test(fieldValue)
            ? `"${fieldValue.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
            : fieldValue;
        viewerState.searchText = `${fieldKey}=${escapedValue}`;
        render();
        notifyStateChanged();
    };

    const copyDiagnosticReport = async () => {
        flushSearchDebounce();
        const snapshot = options.getSnapshot();
        const reportMarkdown = formatDiagnosticReportMarkdown({
            filteredLines: viewerState.viewportMounted ? viewerState.filteredLines : snapshot?.lines ?? [],
            indexHealth: options.getIndexHealth?.() ?? null,
            lockTelemetry: options.getLockTelemetry?.() ?? null,
            platformCapabilities: options.shell.getPlatformCapabilities?.() ?? null,
            plugins: options.getKnownPlugins?.() ?? [],
            retainedFileCount: (options.getRetainedFiles?.() ?? []).length,
            snapshot,
        });
        await copyTextToClipboardUnmountedSafe(
            options.globalObject,
            options.shell,
            reportMarkdown,
            "Copied sanitized diagnostic report summary to clipboard."
        );
    };

    const render = () => {
        const surface = viewerState.surfaceElements;
        if (!surface) {
            return;
        }
        if (viewerState.isTileHidden) {
            viewerState.dirtyWhileHidden = true;
            return;
        }
        viewerState.dirtyWhileHidden = false;
        syncPreferencesFromRuntime();
        const snapshot = options.getSnapshot();
        const selectedFileName = options.getSelectedFileName?.() ?? null;
        const loggingConfig = options.getLoggingConfiguration?.();

        if (!selectedFileName) {
            const latestSeq =
                typeof snapshot?.latestSeq === "number" && Number.isFinite(snapshot.latestSeq)
                    ? snapshot.latestSeq
                    : 0;
            const totalEntries = snapshot?.totalEntries ?? 0;
            if (latestSeq > 0) {
                if (
                    viewerState.autoFollow ||
                    totalEntries === 0 ||
                    latestSeq < viewerState.lastLiveSeq
                ) {
                    viewerState.unseenWhilePausedCount = 0;
                } else if (viewerState.lastLiveSeq > 0 && latestSeq > viewerState.lastLiveSeq) {
                    viewerState.unseenWhilePausedCount += Math.max(
                        0,
                        latestSeq - viewerState.lastLiveSeq
                    );
                }
                viewerState.lastLiveSeq = latestSeq;
            } else {
                if (!viewerState.autoFollow && totalEntries > viewerState.lastLiveTotalEntries) {
                    viewerState.unseenWhilePausedCount +=
                        totalEntries - viewerState.lastLiveTotalEntries;
                } else if (
                    totalEntries < viewerState.lastLiveTotalEntries ||
                    viewerState.autoFollow
                ) {
                    viewerState.unseenWhilePausedCount = 0;
                }
                viewerState.lastLiveSeq = 0;
            }
            viewerState.lastLiveTotalEntries = totalEntries;
        }

        const captureFloorLevel = resolveActiveCaptureFloor(snapshot, selectedFileName);
        const floorRank = resolveLevelRank(captureFloorLevel);
        const previousFloorLevel = viewerState.lastCaptureFloorLevel;
        const previousFloorRank = resolveLevelRank(previousFloorLevel);
        const currentMinRank = resolveLevelRank(viewerState.minimumLevel);
        if (captureFloorLevel !== previousFloorLevel) {
            if (floorRank < previousFloorRank && viewerState.minimumLevel === previousFloorLevel) {
                viewerState.minimumLevel = captureFloorLevel;
            } else if (currentMinRank < floorRank) {
                viewerState.minimumLevel = captureFloorLevel;
            }
            viewerState.lastCaptureFloorLevel = captureFloorLevel;
        } else if (currentMinRank < floorRank) {
            viewerState.minimumLevel = captureFloorLevel;
        }

        if (Array.isArray(snapshot?.pluginSources) && snapshot.pluginSources.length > 0) {
            registerKnownPluginIds(viewerState, snapshot.pluginSources);
        }

        const passResult = collectFilteredLinesWithStats(viewerState, snapshot, Date.now(), {
            captureFloorLevel,
        });
        const { errorIndices, filteredLines, maxDurationMs, perfCount, slowCount } = passResult;
        viewerState.filteredLines = filteredLines;
        viewerState.errorIndices = errorIndices;

        /** @type {Array<string>} */
        const visibleLineKeys = [];
        /** @type {Map<string, LogLineEntry>} */
        const visibleEntriesByKey = new Map();
        for (const entry of filteredLines) {
            const key = computeLogLineKey(entry);
            if (key !== null) {
                visibleLineKeys.push(key);
                visibleEntriesByKey.set(key, entry);
            }
        }
        viewerState.visibleLineKeys = visibleLineKeys;
        viewerState.visibleEntriesByKey = visibleEntriesByKey;

        selectionApi.reconcileSelection(viewerState.selectionState, visibleLineKeys);
        if (viewerState.selectionState.selectedIds.size === 0) {
            selectionApi.clearSelection(viewerState.selectionState);
        } else if (
            viewerState.selectionState.cursorId === null ||
            !viewerState.selectionState.selectedIds.has(viewerState.selectionState.cursorId)
        ) {
            const firstSelected = visibleLineKeys.find((id) =>
                viewerState.selectionState.selectedIds.has(id)
            );
            viewerState.selectionState.cursorId = firstSelected ?? null;
        }
        syncSelectionReferences();

        const baseSummary = snapshot?.headerSummary ?? "Diagnostic logging is initializing.";
        const isTruncatedArchive = Boolean(snapshot?.truncated);
        surface.metadataSummary.textContent = isTruncatedArchive
            ? `${baseSummary} · [Truncated: showing newest window]`
            : baseSummary;
        surface.metadataSummary.className = isTruncatedArchive
            ? "log-metadata-summary log-metadata-truncated"
            : "log-metadata-summary";
        surface.metadataSummary.title = snapshot?.activeFilePath ?? snapshot?.activeFileName ?? "";
        if (perfCount > 0 && maxDurationMs !== null) {
            surface.metadataPerfStats.hidden = false;
            surface.metadataPerfStats.textContent = `Slow >=${SLOW_DURATION_THRESHOLD_MS}ms: ${slowCount} | Max: ${formatDurationMs(maxDurationMs)}`;
            surface.metadataPerfStats.className =
                maxDurationMs >= DANGER_DURATION_MS
                    ? "log-metadata-perf log-metadata-perf-danger"
                    : slowCount > 0
                      ? "log-metadata-perf log-metadata-perf-warn"
                      : "log-metadata-perf";
        } else {
            surface.metadataPerfStats.hidden = true;
            surface.metadataPerfStats.textContent = "";
        }
        surface.statsCounter.textContent = formatLogStatsCounter(snapshot, filteredLines.length);
        surface.captureLevelSelect.value = resolveEffectiveCaptureFloorLevel(
            loggingConfig?.level,
            snapshot,
            false
        );
        surface.captureLevelSelect.disabled = selectedFileName !== null;
        surface.markerButton.disabled = selectedFileName !== null;
        surface.prevErrorButton.disabled = errorIndices.length === 0;
        surface.nextErrorButton.disabled = errorIndices.length === 0;
        syncFollowPill(selectedFileName);
        syncFileSelector(selectedFileName);
        syncQuickFilterButtons(captureFloorLevel);
        syncSelectionChrome();
        syncWindowHeaderChrome(snapshot, selectedFileName);
        syncFilterDrawer(captureFloorLevel);
        renderConsoleLines(
            options.documentObject,
            surface.consoleBody,
            viewerState,
            snapshot,
            filteredLines,
            options.globalObject
        );
        syncDetailDrawer();
        syncBridgeInspectorView();
        syncDiagnosticsDrawer();
    };

    const resetFilterState = () => {
        clearSearchDebounce();
        const captureFloorLevel = resolveActiveCaptureFloor(
            options.getSnapshot(),
            options.getSelectedFileName?.() ?? null
        );
        viewerState.autoFollow = true;
        viewerState.caseSensitive = false;
        viewerState.hasCustomPluginSelection = false;
        viewerState.lastCaptureFloorLevel = captureFloorLevel;
        viewerState.lastLiveSeq = 0;
        viewerState.minimumLevel = captureFloorLevel;
        viewerState.perfOnly = false;
        viewerState.searchText = "";
        selectionApi.clearSelection(viewerState.selectionState);
        viewerState.selectedEntry = null;
        viewerState.cursorLineKey = null;
        viewerState.selectedLineKey = null;
        viewerState.selectedSubsystems = new Set(CORE_SUBSYSTEMS);
        viewerState.selectedPlugins = new Set(viewerState.knownPluginIds);
        viewerState.timeWindow = "all";
        viewerState.lastPillsSignature = "";
        viewerState.unseenWhilePausedCount = 0;
        if (viewerState.viewportMounted) {
            render();
        }
    };

    const applyFilterState = (saved) => {
        const parsed = validateLogViewerFilterState(saved);
        if (parsed === null) {
            return false;
        }
        clearSearchDebounce();
        viewerState.autoFollow = parsed.autoFollow;
        viewerState.caseSensitive = parsed.caseSensitive;
        viewerState.minimumLevel = parsed.minimumLevel;
        viewerState.searchText = parsed.searchText;
        viewerState.selectedSubsystems = new Set(parsed.selectedSubsystems);
        viewerState.timeWindow = parsed.timeWindow;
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

    const setQuickErrorFilter = () => {
        clearSearchDebounce();
        viewerState.minimumLevel = "error";
        viewerState.selectedSubsystems = new Set(CORE_SUBSYSTEMS);
        viewerState.hasCustomPluginSelection = false;
        viewerState.selectedPlugins = new Set(viewerState.knownPluginIds);
        viewerState.lastPillsSignature = "";
        if (viewerState.viewportMounted) {
            render();
        }
        notifyStateChanged();
    };

    const mount = (windowContext) => {
        const { container, signal, windowShell } = windowContext;
        /** @type {Array<() => void>} */
        const disposers = [];
        const surface = buildLogViewerSurfaceDom(options.documentObject, options.shell, {
            onViewModeChange: (nextMode) => setActiveViewMode(nextMode),
            signal: signal ?? null,
            ui: options.ui ?? null,
        });
        disposers.push(() => {
            surface.viewModeTabs.dispose();
            surface.bridgeInspector.dispose();
        });
        container.replaceChildren(surface.root);
        viewerState.surfaceElements = surface;
        viewerState.windowShell = windowShell;
        viewerState.viewportMounted = true;
        viewerState.isTileHidden = false;
        viewerState.dirtyWhileHidden = false;
        viewerState.bridgeProbeError = null;
        viewerState.lastDiagnosticsSignature = null;
        viewerState.lastFilesSignature = "";
        viewerState.lastHeaderBadgeText = null;
        viewerState.lastHeaderBadgeTone = null;
        viewerState.lastSubtitleText = null;
        viewerState.lastPillsSignature = "";
        viewerState.lastVirtualRange = null;

        bindViewerToolbarListeners({
            applyQuickFilter,
            clearBridgeDiagnostics,
            clearSelection,
            copySelectedLinesAsJsonl,
            copySelectedLinesAsText,
            copySelectedOrVisibleLines,
            disposers,
            elements: surface,
            flushSearchDebounce,
            jumpToError,
            notifyStateChanged,
            options,
            refreshBridgeDiagnostics,
            selectAllVisibleLines,
            syncBridgeInspectorView,
            syncFollowPill,
            toggleWrapLines,
            viewerState,
        });

        /** @type {number | null} */
        let scrollRafId = null;
        /** @type {number | null} */
        let resizeRafId = null;
        const scheduleRaf =
            typeof options.globalObject?.requestAnimationFrame === "function"
                ? options.globalObject.requestAnimationFrame.bind(options.globalObject)
                : null;
        const cancelRaf =
            typeof options.globalObject?.cancelAnimationFrame === "function"
                ? options.globalObject.cancelAnimationFrame.bind(options.globalObject)
                : null;
        const cancelScheduledFrames = () => {
            if (scrollRafId !== null) {
                cancelRaf?.(scrollRafId);
                scrollRafId = null;
            }
            if (resizeRafId !== null) {
                cancelRaf?.(resizeRafId);
                resizeRafId = null;
            }
        };
        disposers.push(cancelScheduledFrames);

        if (typeof options.shell?.on === "function") {
            disposers.push(
                options.shell.on("theme:changed", () => {
                    invalidateConsoleVerticalPaddingCache(surface.consoleBody);
                })
            );
        }

        const flushConsoleScroll = () => {
            if (!viewerState.viewportMounted || viewerState.isTileHidden) {
                return;
            }
            handleConsoleScroll(
                options.documentObject,
                surface.consoleBody,
                viewerState,
                notifyStateChanged,
                options.globalObject
            );
            syncFollowPill(options.getSelectedFileName?.() ?? null);
        };

        registerDomListener(
            disposers,
            surface.consoleBody,
            "scroll",
            () => {
                if (scheduleRaf === null) {
                    flushConsoleScroll();
                    return;
                }
                if (scrollRafId !== null) {
                    return;
                }
                scrollRafId = scheduleRaf(() => {
                    scrollRafId = null;
                    flushConsoleScroll();
                });
            },
            { passive: true }
        );

        registerDomListener(disposers, surface.consoleBody, "click", (event) => {
            const getSelectionFn =
                typeof options.globalObject?.getSelection === "function"
                    ? /** @type {() => Selection | null} */ (options.globalObject.getSelection)
                    : null;
            const selectionText = getSelectionFn ? (getSelectionFn()?.toString?.() ?? "") : "";
            if (selectionText.length > 0) {
                return;
            }
            const resolved = resolveRowFromEvent(event, viewerState);
            if (!resolved) {
                return;
            }
            const mouseEvent = /** @type {MouseEvent} */ (event);
            const modifiers = {
                ctrlKey: Boolean(mouseEvent.ctrlKey),
                metaKey: Boolean(mouseEvent.metaKey),
                shiftKey: Boolean(mouseEvent.shiftKey),
            };
            const isMultiModifier = modifiers.ctrlKey || modifiers.metaKey || modifiers.shiftKey;
            selectLogEntry(resolved.entry, !isMultiModifier, modifiers);
        });

        registerDomListener(disposers, surface.consoleBody, "contextmenu", (event) => {
            if (
                typeof options.shell.openContextMenu !== "function" &&
                typeof options.shell.showContextMenu !== "function"
            ) {
                return;
            }
            const resolved = resolveRowFromEvent(event, viewerState);
            if (!resolved) {
                return;
            }
            const { entry } = resolved;
            event.preventDefault?.();
            const parsed = parseLogEntry(entry);
            const mouseEvent = /** @type {MouseEvent} */ (event);
            const selectedCount = viewerState.selectionState.selectedIds.size;
            const inspectEvent = () => {
                selectLogEntry(entry, true);
            };
            const copySelected = selectedCount > 1 ? () => copySelectedLinesAsText() : null;
            const copySelectedJsonl = selectedCount > 1 ? () => copySelectedLinesAsJsonl() : null;
            const copyLine = () => {
                void copyTextToClipboard(
                    options.globalObject,
                    options.shell,
                    viewerState,
                    entry.text,
                    "Copied selected diagnostic log line to clipboard."
                );
            };
            const copyJson = () => {
                void copyTextToClipboard(
                    options.globalObject,
                    options.shell,
                    viewerState,
                    formatLogLinesAsJson([entry], options.getSnapshot()),
                    "Copied selected diagnostic log event as JSON."
                );
            };
            const levelLabel = parsed.level ? capitalizeToken(parsed.level) : null;
            const filterLevel = parsed.level ? () => applyFilterByLevel(parsed.level) : null;
            const onlyShowSource = parsed.sourceLabel
                ? () => applyFilterBySource(parsed.sourceLabel, false)
                : null;
            const hideSource = parsed.sourceLabel
                ? () => applyFilterBySource(parsed.sourceLabel, true)
                : null;
            const filterEvent = parsed.event ? () => applyFilterByEvent(parsed.event) : null;
            /** @type {Array<ContextMenuItem>} */
            const menuItems = [];
            if (selectedCount > 1) {
                menuItems.push(
                    {
                        actionId: "app-log:copy-selected",
                        icon: "copy",
                        label: `Copy selected (${selectedCount} lines)`,
                        onSelect: () => copySelected?.(),
                        shortLabel: "Copy selected",
                    },
                    {
                        actionId: "app-log:copy-selected-jsonl",
                        icon: "copy",
                        label: "Copy selected as JSONL",
                        onSelect: () => copySelectedJsonl?.(),
                        shortLabel: "Copy JSONL",
                    },
                    { type: "separator" }
                );
            }
            menuItems.push(
                {
                    actionId: "app-log:inspect-event",
                    icon: "eye",
                    label: "Inspect event",
                    onSelect: inspectEvent,
                    shortLabel: "Inspect",
                },
                {
                    actionId: "app-log:copy-line",
                    icon: "copy",
                    label: "Copy line",
                    onSelect: copyLine,
                    shortLabel: "Copy line",
                },
                {
                    actionId: "app-log:copy-json",
                    icon: "copy",
                    label: "Copy JSON",
                    onSelect: copyJson,
                    shortLabel: "Copy JSON",
                }
            );
            if (parsed.level && levelLabel) {
                menuItems.push(
                    { type: "separator" },
                    {
                        actionId: "app-log:filter-level",
                        icon: "search",
                        label: `Show ${levelLabel}+ only`,
                        onSelect: () => filterLevel?.(),
                        shortLabel: `${levelLabel}+`,
                    }
                );
            }
            if (parsed.sourceLabel) {
                if (!parsed.level) {
                    menuItems.push({ type: "separator" });
                }
                menuItems.push(
                    {
                        actionId: "app-log:only-show-source",
                        icon: "search",
                        label: `Only show ${parsed.sourceLabel}`,
                        onSelect: () => onlyShowSource?.(),
                        shortLabel: "Only source",
                    },
                    {
                        actionId: "app-log:hide-source",
                        icon: "eye-off",
                        label: `Hide ${parsed.sourceLabel}`,
                        onSelect: () => hideSource?.(),
                        shortLabel: "Hide source",
                    }
                );
            }
            if (parsed.event) {
                menuItems.push({
                    actionId: "app-log:filter-event",
                    icon: "search",
                    label: `Filter event: ${parsed.event}`,
                    onSelect: () => filterEvent?.(),
                    shortLabel: "Filter event",
                });
            }
            const clientX = Number(mouseEvent.clientX) || 0;
            const clientY = Number(mouseEvent.clientY) || 0;
            if (typeof options.shell.openContextMenu === "function") {
                options.shell.openContextMenu({
                    clientX,
                    clientY,
                    context: {
                        data: {
                            event: parsed.event ?? null,
                            levelLabel,
                            selectedCount,
                            sourceLabel: parsed.sourceLabel ?? null,
                        },
                        kind: "log-entry",
                        ownerData: {
                            copyJson,
                            copyLine,
                            copySelected,
                            copySelectedJsonl,
                            filterEvent,
                            filterLevel,
                            hideSource,
                            inspectEvent,
                            onlyShowSource,
                        },
                    },
                    items: menuItems,
                    trigger: mouseEvent,
                });
                return;
            }
            options.shell.showContextMenu(clientX, clientY, menuItems);
        });

        registerDomListener(disposers, surface.root, "keydown", (event) => {
            handleViewerKeydown({
                clearSelection,
                copySelectedLinesAsJsonl,
                copySelectedLinesAsText,
                event: /** @type {KeyboardEvent} */ (event),
                notifyStateChanged,
                options,
                selectAllVisibleLines,
                selectionApi,
                surface,
                syncDetailDrawer,
                syncFollowPill,
                syncSelectionChrome,
                syncSelectionReferences,
                viewerState,
                windowShell,
            });
        });

        const applyTileVisibility = (visible, managedTrim) => {
            const nextHidden = !visible;
            if (nextHidden === viewerState.isTileHidden) {
                return;
            }
            viewerState.isTileHidden = nextHidden;
            options.onVisibilityChanged?.(visible, { managedTrim });
            if (visible && viewerState.dirtyWhileHidden) {
                viewerState.dirtyWhileHidden = false;
                render();
            }
        };

        if (typeof options.ui?.dom?.observeTileVisibility === "function") {
            const visibilityHandle = options.ui.dom.observeTileVisibility(container, {
                onTrim: () => {
                    options.onHiddenTileTrim?.();
                },
                onVisibilityChange: (visible) => applyTileVisibility(visible, true),
                signal: signal ?? null,
                trimDelayMs: HIDDEN_TILE_TRIM_DELAY_MS,
            });
            disposers.push(() => visibilityHandle.dispose());
        } else {
            registerDomListener(disposers, container, "stratomicon:tile-visibility", (event) => {
                const visible = /** @type {CustomEvent<{ visible?: boolean }>} */ (event)?.detail
                    ?.visible;
                if (typeof visible !== "boolean") {
                    return;
                }
                applyTileVisibility(visible, false);
            });
        }

        if (typeof options.globalObject?.ResizeObserver === "function") {
            const flushConsoleResize = () => {
                invalidateConsoleVerticalPaddingCache(surface.consoleBody);
                if (
                    viewerState.viewportMounted &&
                    !viewerState.isTileHidden &&
                    viewerState.filteredLines.length > 0
                ) {
                    renderConsoleLines(
                        options.documentObject,
                        surface.consoleBody,
                        viewerState,
                        options.getSnapshot(),
                        viewerState.filteredLines,
                        options.globalObject
                    );
                }
            };
            const resizeObserver = new options.globalObject.ResizeObserver(() => {
                if (scheduleRaf === null) {
                    flushConsoleResize();
                    return;
                }
                if (resizeRafId !== null) {
                    return;
                }
                resizeRafId = scheduleRaf(() => {
                    resizeRafId = null;
                    flushConsoleResize();
                });
            });
            resizeObserver.observe(surface.consoleBody);
            disposers.push(() => resizeObserver.disconnect());
        }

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
                    bindViewerFilterListeners({
                        clearSearchDebounce,
                        disposers: filterDisposers,
                        elements: filters,
                        flushSearchDebounce,
                        getSnapshot: options.getSnapshot,
                        globalObject: options.globalObject,
                        notifyStateChanged,
                        render,
                        resetFilterState,
                        viewerState,
                    });
                    syncFilterDrawer();
                    return () => {
                        clearSearchDebounce();
                        viewerState.pillAbortController?.abort();
                        viewerState.pillAbortController = null;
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
                    viewerState.lastRenderedDetailKey = null;
                    registerDomListener(detailDisposers, detail.copyButton, "click", () => {
                        if (viewerState.selectedEntry) {
                            void copyTextToClipboard(
                                options.globalObject,
                                options.shell,
                                viewerState,
                                viewerState.selectedEntry.text,
                                "Copied selected diagnostic log line to clipboard."
                            );
                        }
                    });
                    registerDomListener(detailDisposers, detail.copyJsonButton, "click", () => {
                        if (viewerState.selectedEntry) {
                            void copyTextToClipboard(
                                options.globalObject,
                                options.shell,
                                viewerState,
                                formatLogLinesAsJson(
                                    [viewerState.selectedEntry],
                                    options.getSnapshot()
                                ),
                                "Copied selected diagnostic log event as JSON."
                            );
                        }
                    });
                    registerDomListener(detailDisposers, detail.filterSourceButton, "click", () => {
                        if (viewerState.selectedEntry) {
                            const parsed = parseLogEntry(viewerState.selectedEntry);
                            applyFilterBySource(parsed.sourceLabel, false);
                        }
                    });
                    registerDomListener(detailDisposers, detail.filterEventButton, "click", () => {
                        if (viewerState.selectedEntry) {
                            const parsed = parseLogEntry(viewerState.selectedEntry);
                            applyFilterByEvent(parsed.event);
                        }
                    });
                    syncDetailDrawer();
                    return () => {
                        disposeListenerList(detailDisposers);
                        viewerState.detailElements = null;
                        viewerState.lastRenderedDetailKey = null;
                    };
                },
                order: 10,
                title: "Event detail",
            })
        );

        disposers.push(
            windowShell.registerDrawerView("right", {
                default: true,
                icon: "hard-drive",
                id: "diagnostics",
                mount: (drawerContainer) => {
                    const diagDisposers = [];
                    const diag = buildLogDiagnosticsDrawerDom(options.documentObject);
                    drawerContainer.replaceChildren(diag.root);
                    viewerState.diagnosticsContainer = drawerContainer;
                    viewerState.diagnosticsElements = diag;
                    viewerState.lastDiagnosticsSignature = null;
                    registerDomListener(diagDisposers, diag.revealFolderButton, "click", () => {
                        void options.onRevealLogsDirectory?.();
                    });
                    registerDomListener(diagDisposers, diag.bridgeRefreshButton, "click", () => {
                        void refreshBridgeDiagnostics();
                    });
                    registerDomListener(diagDisposers, diag.bridgeOpenButton, "click", () => {
                        setActiveViewMode("bridge");
                    });
                    registerDomListener(diagDisposers, diag.indexRefreshButton, "click", () => {
                        void options.onRefreshDiagnostics?.();
                    });
                    registerDomListener(diagDisposers, diag.indexRebuildButton, "click", () => {
                        void options.onRebuildIndex?.();
                    });
                    registerDomListener(diagDisposers, diag.lockRefreshButton, "click", () => {
                        void options.onRefreshDiagnostics?.();
                    });
                    registerDomListener(diagDisposers, diag.lockResetButton, "click", () => {
                        void options.onResetLockTelemetry?.();
                    });
                    syncDiagnosticsDrawer();
                    void options.onRefreshDiagnostics?.();
                    void refreshBridgeDiagnostics();
                    return () => {
                        disposeListenerList(diagDisposers);
                        viewerState.diagnosticsContainer = null;
                        viewerState.diagnosticsElements = null;
                        viewerState.lastDiagnosticsSignature = null;
                    };
                },
                onActivate: () => {
                    syncDiagnosticsDrawer();
                    void options.onRefreshDiagnostics?.();
                    void refreshBridgeDiagnostics();
                },
                order: 20,
                title: "Diagnostics",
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
            clearSearchDebounce();
            cancelScheduledFrames();
            flushPendingRevokeTimers(options.globalObject, viewerState);
            invalidateConsoleVerticalPaddingCache(surface.consoleBody);
            viewerState.pillAbortController?.abort();
            viewerState.pillAbortController = null;
            options.onUnmounted();
            viewerState.viewportMounted = false;
            viewerState.bridgeRequestGeneration += 1;
            viewerState.bridgeDiagnostics = null;
            viewerState.bridgeProbeError = null;
            viewerState.activeViewMode = "logs";
            viewerState.bridgeFilterMode = "all";
            viewerState.bridgePluginFilter = "";
            viewerState.isTileHidden = false;
            viewerState.dirtyWhileHidden = false;
            viewerState.surfaceElements = null;
            viewerState.filterElements = null;
            viewerState.detailElements = null;
            viewerState.diagnosticsContainer = null;
            viewerState.diagnosticsElements = null;
            viewerState.windowShell = null;
            viewerState.errorIndices = [];
            viewerState.filteredLines = [];
            viewerState.visibleEntriesByKey = new Map();
            viewerState.visibleLineKeys = [];
            selectionApi.clearSelection(viewerState.selectionState);
            viewerState.selectedEntry = null;
            viewerState.cursorLineKey = null;
            viewerState.selectedLineKey = null;
            viewerState.lastDiagnosticsSignature = null;
            viewerState.lastFilesSignature = "";
            viewerState.lastHeaderBadgeText = null;
            viewerState.lastHeaderBadgeTone = null;
            viewerState.lastLiveSeq = 0;
            viewerState.lastLiveTotalEntries = 0;
            viewerState.lastRenderedDetailKey = null;
            viewerState.lastRuntimeWrapLines = null;
            viewerState.lastSubtitleText = null;
            viewerState.lastPillsSignature = "";
            viewerState.lastVirtualRange = null;
            viewerState.unseenWhilePausedCount = 0;
            disposeListenerList(disposers);
        };
    };

    const trimHiddenSurface = () => {
        if (!viewerState.viewportMounted || !viewerState.isTileHidden) {
            return;
        }
        viewerState.filteredLines = [];
        viewerState.lastVirtualRange = null;
        viewerState.lastDiagnosticsSignature = null;
        viewerState.dirtyWhileHidden = true;
        viewerState.surfaceElements?.consoleBody?.replaceChildren();
    };

    return {
        applyFilterState,
        clearSelection,
        copyDiagnosticReport,
        getFilterState: () => captureLogFilterState(viewerState),
        isMounted: () => viewerState.viewportMounted,
        isVisible: () => viewerState.viewportMounted && !viewerState.isTileHidden,
        mount,
        registerPluginIds: (pluginIds) => registerKnownPluginIds(viewerState, pluginIds),
        render,
        resetFilterState,
        setQuickErrorFilter,
        syncDiagnostics: syncDiagnosticsDrawer,
        trimHiddenSurface,
    };
}

function bindViewerFilterListeners(params) {
    const {
        clearSearchDebounce,
        disposers,
        elements,
        flushSearchDebounce,
        getSnapshot,
        globalObject,
        notifyStateChanged,
        render,
        resetFilterState,
        viewerState,
    } = params;

    registerDomListener(disposers, elements.levelSelect, "change", () => {
        viewerState.minimumLevel = elements.levelSelect.value || "info";
        render();
        notifyStateChanged();
    });
    registerDomListener(disposers, elements.timeWindowSelect, "change", () => {
        viewerState.timeWindow =
            /** @type {"15m" | "1m" | "5m" | "all" | "since_marker"} */ (
                elements.timeWindowSelect.value || "all"
            );
        render();
        notifyStateChanged();
    });
    registerDomListener(disposers, elements.searchInput, "keydown", (event) => {
        const key = /** @type {KeyboardEvent} */ (event)?.key;
        if (key === "Enter") {
            flushSearchDebounce();
        }
    });
    registerDomListener(disposers, elements.searchInput, "input", () => {
        viewerState.searchText = elements.searchInput.value ?? "";
        clearSearchDebounce();
        const totalSnapshotLines = getSnapshot()?.lines?.length ?? 0;
        const shouldDebounce = totalSnapshotLines > SEARCH_DEBOUNCE_LINE_THRESHOLD;
        if (!shouldDebounce) {
            render();
            notifyStateChanged();
            return;
        }
        const timerHost =
            typeof globalObject?.setTimeout === "function" ? globalObject : globalThis;
        viewerState.searchDebounceTimerId = timerHost.setTimeout(() => {
            viewerState.searchDebounceTimerId = null;
            if (viewerState.viewportMounted) {
                render();
                notifyStateChanged();
            }
        }, SEARCH_DEBOUNCE_MS);
    });
    registerDomListener(disposers, elements.caseSensitiveButton, "click", () => {
        viewerState.caseSensitive = !viewerState.caseSensitive;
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
    registerDomListener(disposers, elements.resetFiltersButton, "click", () => {
        resetFilterState();
        notifyStateChanged();
    });
}

function bindViewerToolbarListeners(params) {
    const {
        applyQuickFilter,
        clearBridgeDiagnostics,
        clearSelection,
        copySelectedLinesAsJsonl,
        copySelectedLinesAsText,
        copySelectedOrVisibleLines,
        disposers,
        elements,
        flushSearchDebounce,
        jumpToError,
        notifyStateChanged,
        options,
        refreshBridgeDiagnostics,
        selectAllVisibleLines,
        syncBridgeInspectorView,
        syncFollowPill,
        toggleWrapLines,
        viewerState,
    } = params;

    for (const [mode, button] of elements.quickFilterButtons.entries()) {
        registerDomListener(disposers, button, "click", () => {
            applyQuickFilter(mode);
        });
    }
    registerDomListener(disposers, elements.wrapButton, "click", () => {
        toggleWrapLines();
    });
    registerDomListener(disposers, elements.copyButton, "click", () => {
        copySelectedOrVisibleLines();
    });
    registerDomListener(disposers, elements.selectionCopyTextButton, "click", () => {
        copySelectedLinesAsText();
    });
    registerDomListener(disposers, elements.selectionCopyJsonlButton, "click", () => {
        copySelectedLinesAsJsonl();
    });
    registerDomListener(disposers, elements.selectionSelectAllButton, "click", () => {
        selectAllVisibleLines();
    });
    registerDomListener(disposers, elements.selectionClearButton, "click", () => {
        clearSelection();
    });

    registerDomListener(disposers, elements.bridgeInspector.refreshButton, "click", () => {
        void refreshBridgeDiagnostics();
    });
    registerDomListener(disposers, elements.bridgeInspector.clearButton, "click", () => {
        clearBridgeDiagnostics();
    });
    registerDomListener(disposers, elements.bridgeInspector.pluginFilterSelect, "change", () => {
        viewerState.bridgePluginFilter = elements.bridgeInspector.pluginFilterSelect.value ?? "";
        syncBridgeInspectorView();
    });
    for (const [mode, button] of elements.bridgeInspector.filterButtons.entries()) {
        registerDomListener(disposers, button, "click", () => {
            viewerState.bridgeFilterMode = mode;
            syncBridgeInspectorView();
        });
    }

    registerDomListener(disposers, elements.followPillButton, "click", () => {
        if (options.getSelectedFileName?.()) {
            void options.onSelectFile?.(null);
            return;
        }
        if (viewerState.autoFollow) {
            viewerState.autoFollow = false;
            notifyStateChanged();
            syncFollowPill(null);
            return;
        }
        viewerState.unseenWhilePausedCount = 0;
        scrollConsoleToBottom(
            options.documentObject,
            elements.consoleBody,
            viewerState,
            notifyStateChanged,
            options.globalObject
        );
        syncFollowPill(null);
    });
    registerDomListener(disposers, elements.captureLevelSelect, "change", () => {
        const nextLevel = elements.captureLevelSelect.value || "info";
        void options.onUpdateCaptureLevel?.(nextLevel);
    });
    registerDomListener(disposers, elements.fileSelect, "change", () => {
        const selectedValue = elements.fileSelect.value || null;
        void options.onSelectFile?.(selectedValue);
    });
    registerDomListener(disposers, elements.markerButton, "click", () => {
        void options.onInsertMarker?.();
    });
    registerDomListener(disposers, elements.prevErrorButton, "click", () => {
        jumpToError(-1);
    });
    registerDomListener(disposers, elements.nextErrorButton, "click", () => {
        jumpToError(1);
    });
    registerDomListener(disposers, elements.refreshButton, "click", () => {
        if (viewerState.activeViewMode === "bridge") {
            void refreshBridgeDiagnostics();
            return;
        }
        options.onRefresh();
        if (viewerState.diagnosticsElements !== null) {
            void refreshBridgeDiagnostics();
        }
    });
    registerDomListener(disposers, elements.exportButton, "click", () => {
        flushSearchDebounce();
        triggerLogExportMenu(options, viewerState, elements.exportButton);
    });
    registerDomListener(disposers, elements.scrollBottomButton, "click", () => {
        viewerState.unseenWhilePausedCount = 0;
        scrollConsoleToBottom(
            options.documentObject,
            elements.consoleBody,
            viewerState,
            notifyStateChanged,
            options.globalObject
        );
        syncFollowPill(options.getSelectedFileName?.() ?? null);
    });
    registerDomListener(disposers, elements.clearButton, "click", () => {
        const confirmClear = Boolean(options.getViewerPreferences?.()?.confirmClear);
        if (!confirmClear || typeof options.shell.showConfirm !== "function") {
            void options.onClearLogs();
            return;
        }
        void options.shell
            .showConfirm({
                body: "Delete buffered diagnostic entries and all local daily log files?",
                cancelLabel: "Cancel",
                confirmDanger: true,
                confirmLabel: "Clear log",
                title: "Clear diagnostic logs",
            })
            .then((confirmed) => {
                if (confirmed && viewerState.viewportMounted) {
                    void options.onClearLogs();
                }
            });
    });
}

async function copyTextToClipboard(globalObject, shell, viewerState, text, successMessage) {
    if (!viewerState.viewportMounted) {
        return;
    }
    await copyTextToClipboardUnmountedSafe(globalObject, shell, text, successMessage);
}

async function copyTextToClipboardUnmountedSafe(globalObject, shell, text, successMessage) {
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
        shell.notify(successMessage, "success");
    } catch (error) {
        shell.notify(formatLogError(error), "error");
    }
}

function disposeListenerList(disposers) {
    for (const disposeListener of disposers) {
        disposeListener();
    }
    disposers.length = 0;
}

function downloadOrCopyExport(options, viewerState, content, fileName, mimeType, fallbackMessage) {
    if (!content) {
        options.shell.notify("No diagnostic log entries to export.", "info");
        return;
    }
    const urlApi = options.globalObject?.URL;
    const BlobCtor = options.globalObject?.Blob;
    if (
        typeof BlobCtor === "function" &&
        typeof urlApi?.createObjectURL === "function" &&
        typeof urlApi?.revokeObjectURL === "function"
    ) {
        try {
            const blob = new BlobCtor([content], { type: mimeType });
            const blobUrl = urlApi.createObjectURL(blob);
            const anchor = options.documentObject.createElement("a");
            anchor.href = blobUrl;
            anchor.download = fileName;
            const body = options.documentObject.body ?? null;
            if (body && typeof body.appendChild === "function") {
                body.appendChild(anchor);
            }
            try {
                anchor.click?.();
            } finally {
                if (typeof anchor.remove === "function") {
                    anchor.remove();
                } else if (body && typeof body.removeChild === "function") {
                    try {
                        body.removeChild(anchor);
                    } catch {
                        // Anchor was not attached to body.
                    }
                }
            }
            let revoked = false;
            const revokeBlobUrl = () => {
                if (revoked) {
                    return;
                }
                revoked = true;
                try {
                    urlApi.revokeObjectURL(blobUrl);
                } catch {
                    // Ignore already-revoked URLs or torn-down globals.
                }
            };
            const scheduleHost =
                typeof options.globalObject?.setTimeout === "function"
                    ? options.globalObject
                    : typeof setTimeout === "function"
                      ? globalThis
                      : null;
            if (scheduleHost !== null) {
                /** @type {unknown} */
                let timerId = null;
                timerId = scheduleHost.setTimeout(() => {
                    viewerState.pendingRevokeTimers.delete(timerId);
                    revokeBlobUrl();
                }, BLOB_REVOKE_DELAY_MS);
                if (
                    scheduleHost === globalThis &&
                    typeof timerId === "object" &&
                    timerId !== null &&
                    typeof (/** @type {{ unref?: () => void }} */ (timerId)).unref === "function"
                ) {
                    /** @type {{ unref: () => void }} */ (timerId).unref();
                }
                viewerState.pendingRevokeTimers.set(timerId, revokeBlobUrl);
            } else {
                revokeBlobUrl();
            }
            options.shell.notify(`Exported ${fileName}.`, "success");
            return;
        } catch {
            // Fall back to clipboard when browser download is unavailable.
        }
    }
    void copyTextToClipboard(
        options.globalObject,
        options.shell,
        viewerState,
        content,
        fallbackMessage
    );
}

function flushPendingRevokeTimers(globalObject, viewerState) {
    if (viewerState.pendingRevokeTimers.size === 0) {
        return;
    }
    const clearFn =
        typeof globalObject?.clearTimeout === "function"
            ? globalObject.clearTimeout.bind(globalObject)
            : typeof clearTimeout === "function"
              ? clearTimeout
              : null;
    const entries = [...viewerState.pendingRevokeTimers.entries()];
    viewerState.pendingRevokeTimers.clear();
    for (const [timerId, revokeFn] of entries) {
        try {
            clearFn?.(/** @type {any} */ (timerId));
        } catch {
            // Ignore timer host mismatch on teardown.
        }
        revokeFn();
    }
}

function handleViewerKeydown(params) {
    const {
        clearSelection,
        copySelectedLinesAsJsonl,
        copySelectedLinesAsText,
        event,
        notifyStateChanged,
        options,
        selectAllVisibleLines,
        selectionApi,
        surface,
        syncDetailDrawer,
        syncFollowPill,
        syncSelectionChrome,
        syncSelectionReferences,
        viewerState,
        windowShell,
    } = params;

    const key = event?.key ?? "";
    const lowerKey = key.toLowerCase();
    const isMod = Boolean(event?.ctrlKey || event?.metaKey);
    if (isMod && lowerKey === "f") {
        event.preventDefault?.();
        windowShell.setDrawerOpen("left", true);
        viewerState.filterElements?.searchInput?.focus?.();
        return;
    }

    const target = /** @type {HTMLElement | null} */ (event?.target);
    const targetTag = target?.tagName?.toUpperCase?.() ?? "";
    if (
        targetTag === "INPUT" ||
        targetTag === "SELECT" ||
        targetTag === "TEXTAREA" ||
        Boolean(target?.isContentEditable)
    ) {
        return;
    }

    if (isMod && lowerKey === "a" && !event.altKey) {
        if (viewerState.activeViewMode === "logs" && viewerState.visibleLineKeys.length > 0) {
            event.preventDefault?.();
            selectAllVisibleLines();
        }
        return;
    }
    if (isMod && lowerKey === "c" && !event.altKey) {
        if (viewerState.selectionState.selectedIds.size > 0) {
            const getSelectionFn =
                typeof options.globalObject?.getSelection === "function"
                    ? /** @type {() => Selection | null} */ (options.globalObject.getSelection)
                    : null;
            const nativeSelection = getSelectionFn ? (getSelectionFn()?.toString?.() ?? "") : "";
            if (event.shiftKey) {
                event.preventDefault?.();
                copySelectedLinesAsJsonl();
                return;
            }
            if (nativeSelection.length === 0) {
                event.preventDefault?.();
                copySelectedLinesAsText();
                return;
            }
        }
        return;
    }
    if (key === "Escape") {
        if (
            viewerState.selectionState.selectedIds.size > 0 ||
            viewerState.selectionState.cursorId !== null
        ) {
            event.preventDefault?.();
            clearSelection();
        }
        return;
    }
    if (key === "End") {
        event.preventDefault?.();
        viewerState.unseenWhilePausedCount = 0;
        scrollConsoleToBottom(
            options.documentObject,
            surface.consoleBody,
            viewerState,
            notifyStateChanged,
            options.globalObject
        );
        syncFollowPill(options.getSelectedFileName?.() ?? null);
        return;
    }
    if (lowerKey === "m" && !isMod && !event.altKey) {
        if (!options.getSelectedFileName?.()) {
            event.preventDefault?.();
            void options.onInsertMarker?.();
        }
        return;
    }
    const isConsoleTarget =
        target === surface.consoleBody ||
        Boolean(target && typeof surface.consoleBody.contains === "function" && surface.consoleBody.contains(target));
    const isPauseKey =
        !isMod &&
        !event.altKey &&
        (lowerKey === "f" || lowerKey === "p" || (key === " " && isConsoleTarget));
    if (isPauseKey) {
        if (!options.getSelectedFileName?.()) {
            event.preventDefault?.();
            if (viewerState.autoFollow) {
                viewerState.autoFollow = false;
                notifyStateChanged();
                syncFollowPill(null);
            } else {
                viewerState.unseenWhilePausedCount = 0;
                scrollConsoleToBottom(
                    options.documentObject,
                    surface.consoleBody,
                    viewerState,
                    notifyStateChanged,
                    options.globalObject
                );
                syncFollowPill(null);
            }
        }
        return;
    }
    if (key === "ArrowDown" || key === "ArrowUp") {
        const count = viewerState.visibleLineKeys.length;
        if (count === 0) {
            return;
        }
        event.preventDefault?.();
        const delta = key === "ArrowDown" ? 1 : -1;
        const targetKey = selectionApi.moveCursor(
            viewerState.selectionState,
            viewerState.visibleLineKeys,
            delta,
            { extend: Boolean(event.shiftKey) }
        );
        syncSelectionReferences();
        const targetIndex =
            targetKey !== null ? viewerState.visibleLineKeys.indexOf(targetKey) : -1;
        if (targetIndex >= 0) {
            scrollRowIndexIntoView(
                options.documentObject,
                surface.consoleBody,
                viewerState,
                targetIndex,
                notifyStateChanged,
                options.globalObject
            );
        }
        syncSelectedLogRowsInPlace(
            surface.consoleBody,
            viewerState.selectionState.selectedIds,
            viewerState.selectionState.cursorId
        );
        syncSelectionChrome();
        syncDetailDrawer();
        syncFollowPill(options.getSelectedFileName?.() ?? null);
    }
}

function capitalizeToken(token) {
    if (typeof token !== "string" || token.length === 0) {
        return "";
    }
    return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

function hasSlowMinMsQuery(searchText) {
    const parsed = parseSearchQuery(searchText, false);
    for (const token of parsed.tokens) {
        if (token.kind === "min_ms" && !token.negated && (token.minMs ?? 0) >= SLOW_DURATION_THRESHOLD_MS) {
            return true;
        }
    }
    return false;
}

function resolveSelectionApi(ui) {
    if (
        ui?.selection &&
        typeof ui.selection.createSelectionState === "function" &&
        typeof ui.selection.selectRange === "function"
    ) {
        return ui.selection;
    }
    const resolveCursorIdx = (state, visibleIds) => {
        if (state.cursorId !== null) {
            const idx = visibleIds.indexOf(state.cursorId);
            if (idx >= 0) {
                return idx;
            }
        }
        return state.selectedIds.size > 0
            ? visibleIds.findIndex((id) => state.selectedIds.has(id))
            : -1;
    };
    const fallbackSelectSingle = (state, id) => {
        state.selectedIds.clear();
        state.selectedIds.add(id);
        state.anchorId = id;
        state.cursorId = id;
    };
    const fallbackSelectRange = (state, visibleIds, targetId, additive) => {
        const targetIndex = visibleIds.indexOf(targetId);
        if (targetIndex < 0) {
            return;
        }
        const anchorIndex = state.anchorId !== null ? visibleIds.indexOf(state.anchorId) : -1;
        const startAnchor = anchorIndex >= 0 ? anchorIndex : targetIndex;
        const from = Math.min(startAnchor, targetIndex);
        const to = Math.max(startAnchor, targetIndex);
        if (!additive) {
            state.selectedIds.clear();
        }
        for (let index = from; index <= to; index += 1) {
            state.selectedIds.add(visibleIds[index]);
        }
        state.anchorId = visibleIds[startAnchor];
        state.cursorId = targetId;
    };
    return {
        clearSelection(state, clearOptions = {}) {
            state.selectedIds.clear();
            state.anchorId = null;
            if (!clearOptions?.keepCursor) {
                state.cursorId = null;
            }
        },
        createSelectionState() {
            return { anchorId: null, cursorId: null, selectedIds: new Set() };
        },
        getSelectedIds(state, visibleIds = null) {
            if (state.selectedIds.size === 0) {
                return [];
            }
            if (!Array.isArray(visibleIds)) {
                return Array.from(state.selectedIds);
            }
            const ordered = [];
            for (const id of visibleIds) {
                if (state.selectedIds.has(id)) {
                    ordered.push(id);
                }
            }
            return ordered;
        },
        moveCursor(state, visibleIds, delta, moveOptions = {}) {
            if (visibleIds.length === 0) {
                state.selectedIds.clear();
                state.anchorId = null;
                state.cursorId = null;
                return null;
            }
            const step = Math.trunc(delta);
            const currentIndex = resolveCursorIdx(state, visibleIds);
            const rawTarget =
                currentIndex < 0 ? (step >= 0 ? 0 : visibleIds.length - 1) : currentIndex + step;
            const targetIndex = Math.max(0, Math.min(visibleIds.length - 1, rawTarget));
            const targetId = visibleIds[targetIndex];
            if (moveOptions?.extend) {
                if (state.anchorId === null && currentIndex >= 0) {
                    state.anchorId = visibleIds[currentIndex];
                }
                fallbackSelectRange(state, visibleIds, targetId, false);
                return targetId;
            }
            fallbackSelectSingle(state, targetId);
            return targetId;
        },
        reconcileSelection(state, visibleIds) {
            if (state.selectedIds.size === 0 && state.cursorId === null && state.anchorId === null) {
                return;
            }
            const present = new Set(visibleIds);
            for (const id of state.selectedIds) {
                if (!present.has(id)) {
                    state.selectedIds.delete(id);
                }
            }
            if (state.cursorId !== null && !present.has(state.cursorId)) {
                const remaining = visibleIds.find((id) => state.selectedIds.has(id));
                state.cursorId = remaining ?? visibleIds[0] ?? null;
            }
            if (state.anchorId !== null && !present.has(state.anchorId)) {
                state.anchorId = state.cursorId;
            }
        },
        selectAll(state, visibleIds) {
            state.selectedIds.clear();
            for (const id of visibleIds) {
                state.selectedIds.add(id);
            }
            if (visibleIds.length === 0) {
                state.anchorId = null;
                state.cursorId = null;
                return;
            }
            if (state.anchorId === null || !state.selectedIds.has(state.anchorId)) {
                state.anchorId = visibleIds[0];
            }
            if (state.cursorId === null || !state.selectedIds.has(state.cursorId)) {
                state.cursorId = visibleIds[visibleIds.length - 1];
            }
        },
        selectRange: fallbackSelectRange,
        selectSingle: fallbackSelectSingle,
        toggleItem(state, id) {
            if (state.selectedIds.has(id)) {
                state.selectedIds.delete(id);
            } else {
                state.selectedIds.add(id);
            }
            state.cursorId = id;
            state.anchorId = id;
        },
    };
}

function stripSlowMinMsToken(searchText) {
    if (typeof searchText !== "string" || searchText.length === 0) {
        return "";
    }
    return searchText.replace(/(?:^|\s)(?:min_ms|slow_ms):50(?=\s|$)/gi, " ").replace(/\s+/g, " ").trim();
}

function registerDomListener(disposers, target, eventName, handler, listenerOptions) {
    if (target && typeof target.addEventListener === "function") {
        target.addEventListener(eventName, handler, listenerOptions);
        disposers.push(() => target.removeEventListener(eventName, handler, listenerOptions));
    }
}

function renderDetailChips(documentObject, container, parsed) {
    const fragment = documentObject.createDocumentFragment();
    const chips = [];
    if (parsed.level) {
        chips.push({ className: `log-detail-chip log-detail-chip-${parsed.level}`, text: parsed.level.toUpperCase() });
    }
    if (parsed.sourceLabel) {
        chips.push({ className: "log-detail-chip", text: parsed.sourceLabel });
    }
    if (parsed.timestampUtc) {
        const parsedMs = Date.parse(parsed.timestampUtc);
        const localSuffix = Number.isFinite(parsedMs)
            ? ` (local ${new Date(parsedMs).toLocaleTimeString()})`
            : "";
        chips.push({ className: "log-detail-chip", text: `${parsed.timestampUtc}${localSuffix}` });
    }
    if (parsed.seq > 0) {
        chips.push({ className: "log-detail-chip", text: `#${parsed.seq}` });
    }
    for (const chip of chips) {
        const span = documentObject.createElement("span");
        span.className = chip.className;
        span.textContent = chip.text;
        fragment.appendChild(span);
    }
    container.replaceChildren(fragment);
    container.hidden = chips.length === 0;
}

function renderDetailFields(documentObject, detail, parsed, onCopyFieldValue, onFilterField) {
    const entries = Object.entries(parsed.fields ?? {});
    if (entries.length === 0) {
        detail.fieldsSection.hidden = true;
        detail.fieldsList.replaceChildren();
        return;
    }
    const fragment = documentObject.createDocumentFragment();
    for (const [key, value] of entries) {
        const row = documentObject.createElement("div");
        row.className = "log-detail-field-row";

        const keySpan = documentObject.createElement("span");
        keySpan.className = "log-detail-field-key";
        keySpan.textContent = key;

        const valueButton = documentObject.createElement("button");
        valueButton.type = "button";
        valueButton.className = "log-detail-field-value";
        valueButton.title = "Copy field value";
        valueButton.textContent = value;
        valueButton.addEventListener("click", () => onCopyFieldValue(value));

        const filterButton = documentObject.createElement("button");
        filterButton.type = "button";
        filterButton.className = "btn btn-xs log-detail-field-filter";
        filterButton.title = `Filter logs by ${key}=${value}`;
        filterButton.textContent = "Filter";
        filterButton.addEventListener("click", () => onFilterField(key, value));

        row.append(keySpan, valueButton, filterButton);
        fragment.appendChild(row);
    }
    detail.fieldsList.replaceChildren(fragment);
    detail.fieldsSection.hidden = false;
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
    viewerState.pillAbortController?.abort();
    const pillAbortController =
        typeof AbortController === "function" ? new AbortController() : null;
    viewerState.pillAbortController = pillAbortController;
    const signal = pillAbortController?.signal ?? null;

    renderTogglePillRow(
        documentObject,
        elements.subsystemPills,
        CORE_SUBSYSTEMS,
        viewerState.selectedSubsystems,
        (subsystem) => {
            toggleSetEntry(viewerState.selectedSubsystems, subsystem);
            render();
            notifyStateChanged();
        },
        signal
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
        },
        signal
    );
}

function resolveRowFromEvent(event, viewerState) {
    const target = /** @type {HTMLElement | null} */ (event?.target);
    const row = /** @type {HTMLElement | null} */ (target?.closest?.(".log-line-row") ?? null);
    if (!row) {
        return null;
    }
    const rawIndex = row.dataset?.lineIndex;
    if (rawIndex !== undefined) {
        const parsedIndex = Number.parseInt(rawIndex, 10);
        if (
            Number.isFinite(parsedIndex) &&
            parsedIndex >= 0 &&
            parsedIndex < viewerState.filteredLines.length
        ) {
            return { entry: viewerState.filteredLines[parsedIndex], row };
        }
    }
    return {
        entry: {
            isHeader: false,
            level: null,
            sourceLabel: null,
            text: row.textContent ?? "",
        },
        row,
    };
}

function triggerLogExportMenu(options, viewerState, anchorButton) {
    const snapshot = options.getSnapshot();
    const baseName = (snapshot?.activeFileName || "stratomicon.log").replace(/\.log$/i, "");
    const buildReportInput = () => ({
        filteredLines: viewerState.filteredLines,
        indexHealth: options.getIndexHealth?.() ?? null,
        lockTelemetry: options.getLockTelemetry?.() ?? null,
        platformCapabilities: options.shell.getPlatformCapabilities?.() ?? null,
        plugins: options.getKnownPlugins?.() ?? [],
        retainedFileCount: (options.getRetainedFiles?.() ?? []).length,
        snapshot,
    });
    const exportDiagnosticReportJson = () => {
        const reportJson = JSON.stringify(buildDiagnosticReport(buildReportInput()), null, 2);
        downloadOrCopyExport(
            options,
            viewerState,
            reportJson,
            `${baseName}-diagnostic-report.json`,
            "application/json",
            "Copied sanitized diagnostic report JSON to clipboard."
        );
    };
    const copyDiagnosticSummaryMd = () => {
        const markdown = formatDiagnosticReportMarkdown(buildReportInput());
        void copyTextToClipboard(
            options.globalObject,
            options.shell,
            viewerState,
            markdown,
            "Copied sanitized diagnostic report summary to clipboard."
        );
    };
    const exportVisibleJsonl = () => {
        downloadOrCopyExport(
            options,
            viewerState,
            formatLogLinesAsJsonl(viewerState.filteredLines),
            `${baseName}-visible.jsonl`,
            "application/x-ndjson",
            "Copied visible diagnostic logs as JSONL."
        );
    };
    const exportFilteredJson = () => {
        downloadOrCopyExport(
            options,
            viewerState,
            formatLogLinesAsJson(viewerState.filteredLines, snapshot),
            `${baseName}-filtered.json`,
            "application/json",
            "Copied filtered diagnostic logs as JSON."
        );
    };
    const exportFilteredPlain = () => {
        downloadOrCopyExport(
            options,
            viewerState,
            formatLogLinesForExport(viewerState.filteredLines),
            `${baseName}-filtered.log`,
            "text/plain",
            "Copied filtered diagnostic logs to clipboard."
        );
    };
    const exportAllJson = () => {
        downloadOrCopyExport(
            options,
            viewerState,
            formatLogLinesAsJson(snapshot?.lines ?? [], snapshot),
            `${baseName}.json`,
            "application/json",
            "Copied complete diagnostic logs as JSON."
        );
    };
    const exportAllPlain = () => {
        downloadOrCopyExport(
            options,
            viewerState,
            formatLogLinesForExport(snapshot?.lines ?? []),
            `${baseName}.log`,
            "text/plain",
            "Copied complete diagnostic logs to clipboard."
        );
    };

    const copyFilteredPlain = () => {
        void copyTextToClipboard(
            options.globalObject,
            options.shell,
            viewerState,
            formatLogLinesForExport(viewerState.filteredLines),
            "Copied filtered diagnostic logs to clipboard."
        );
    };
    const copyAllPlain = () => {
        void copyTextToClipboard(
            options.globalObject,
            options.shell,
            viewerState,
            formatLogLinesForExport(snapshot?.lines ?? []),
            "Copied complete diagnostic logs to clipboard."
        );
    };

    if (typeof options.shell.showContextMenu !== "function") {
        exportDiagnosticReportJson();
        return;
    }
    const rect = anchorButton.getBoundingClientRect?.() ?? { bottom: 0, left: 0 };
    options.shell.showContextMenu(Number(rect.left) || 0, Number(rect.bottom) || 0, [
        {
            actionId: "app-log:copy-filtered",
            label: "Copy filtered",
            onSelect: copyFilteredPlain,
        },
        {
            actionId: "app-log:copy-all",
            label: "Copy all",
            onSelect: copyAllPlain,
        },
        { type: "separator" },
        {
            actionId: "app-log:export-report-json",
            label: "Export diagnostic report (.json)",
            onSelect: exportDiagnosticReportJson,
        },
        {
            actionId: "app-log:copy-summary-md",
            label: "Copy diagnostic summary (.md)",
            onSelect: copyDiagnosticSummaryMd,
        },
        { type: "separator" },
        {
            actionId: "app-log:export-filtered-log",
            label: "Export filtered (.log)",
            onSelect: exportFilteredPlain,
        },
        {
            actionId: "app-log:export-filtered-json",
            label: "Export filtered (.json)",
            onSelect: exportFilteredJson,
        },
        {
            actionId: "app-log:export-visible-jsonl",
            label: "Export visible as JSONL (.jsonl)",
            onSelect: exportVisibleJsonl,
        },
        { type: "separator" },
        {
            actionId: "app-log:export-all-log",
            label: "Export all (.log)",
            onSelect: exportAllPlain,
        },
        {
            actionId: "app-log:export-all-json",
            label: "Export all (.json)",
            onSelect: exportAllJson,
        },
    ]);
}
